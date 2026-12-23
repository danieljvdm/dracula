"""Measure build time, artifact size, startup, and RSS for the matched drivers on macOS."""

import argparse
import ctypes
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import select
import shutil
import signal
import subprocess
import tempfile
import time

from compare import HERE, output


@dataclass(frozen=True)
class Target:
    name: str
    source: Path
    blood: Path | None = None

    def command(self, profile, dest):
        if self.blood:
            flags = ["--dev"] if profile == "dev" else ["--release", "--opt", "3"]
            return [self.blood, "build", "examples.matched.main", *flags, "-o", dest / "matched"]
        flags = [] if profile == "dev" else ["--release"]
        return ["cargo", "build", "--locked", "--offline", "--no-default-features",
                "--features", "sqlite,tokio/rt-multi-thread", "--bin", "matched",
                "--target-dir", dest, *flags]

    def binary(self, profile, dest):
        if self.blood:
            return dest / "matched"
        return dest / ("debug" if profile == "dev" else "release") / "matched"


class BuildMemory:
    """Sample the combined resident sizes of the compiler and its descendants."""

    def __init__(self):
        lib = ctypes.CDLL("libproc.dylib")
        self.children = lib.proc_listchildpids
        self.children.argtypes = (ctypes.c_int, ctypes.c_void_p, ctypes.c_int)
        self.task_info = lib.proc_pidinfo
        self.task_info.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_uint64,
                                   ctypes.c_void_p, ctypes.c_int)
        self.child_ids = (ctypes.c_int * 256)()
        self.info = (ctypes.c_uint64 * 12)()  # Darwin struct proc_taskinfo, 96 bytes.

    def resident_bytes(self, pid):
        remaining = [pid]
        visited = set()
        total = 0
        while remaining:
            child = remaining.pop()
            if child in visited:
                continue
            visited.add(child)
            info_size = ctypes.sizeof(self.info)
            if self.task_info(child, 4, 0, self.info, info_size) == info_size:  # PROC_PIDTASKINFO
                total += self.info[1]  # pti_resident_size
            count = self.children(child, self.child_ids, ctypes.sizeof(self.child_ids))
            if count == len(self.child_ids):
                raise RuntimeError("Build has too many child processes for the RSS sampler")
            remaining.extend(self.child_ids[:max(count, 0)])
        return total

    def wait(self, process, deadline):
        peak = 0
        while time.monotonic() < deadline:
            waited, status, usage = os.wait4(process.pid, os.WNOHANG)
            if waited:
                process.returncode = os.waitstatus_to_exitcode(status)
                if process.returncode:
                    raise subprocess.CalledProcessError(process.returncode, process.args)
                if not peak:
                    raise RuntimeError("No build RSS samples collected")
                return peak, usage.ru_maxrss
            peak = max(peak, self.resident_bytes(process.pid))
            time.sleep(0.025)
        raise subprocess.TimeoutExpired(process.args, 180)


def snapshot(repo, ref, dest, driver, driver_path):
    revision = output(["git", "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], repo)
    dest.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", revision], cwd=repo, stdout=archive,
                       check=True, timeout=60)
        archive.seek(0)
        subprocess.run(["tar", "-xf", "-"], cwd=dest, stdin=archive, check=True, timeout=60)
    path = dest / driver_path
    path.parent.mkdir(exist_ok=True)
    shutil.copyfile(driver, path)
    return revision, path


def disk_bytes(path):
    return int(output(["du", "-sk", path], path.parent).split()[0]) * 1024


def build(target, profile, dest, log, memory=None):
    command = target.command(profile, dest)
    with log.open("w") as stream:
        start = time.monotonic_ns()
        if memory:
            with subprocess.Popen(command, cwd=target.source, stdout=stream,
                                  stderr=subprocess.STDOUT, start_new_session=True) as process:
                try:
                    peak, largest = memory.wait(process, time.monotonic() + 180)
                finally:
                    if process.returncode is None:
                        os.killpg(process.pid, signal.SIGKILL)
            values = dict(sampled_tree_rss_bytes=peak, max_single_rss_bytes=largest)
        else:
            subprocess.run(command, cwd=target.source, stdout=stream, stderr=subprocess.STDOUT,
                           check=True, timeout=180)
            values = {}
        wall_ns = time.monotonic_ns() - start
    if not target.binary(profile, dest).is_file():
        raise RuntimeError(f"Expected executable after build. See {log}")
    return dict(wall_ns=wall_ns, **values)


def run_driver(binary, mode, rounds, width, warm, count, db):
    env = dict(os.environ, BLOOD_THREADS="4")
    args = [binary, mode, str(rounds), str(width), "0", str(warm), str(count), db, "0"]
    start = time.monotonic_ns()
    with subprocess.Popen(args, stdout=subprocess.PIPE, env=env) as process:
        data = bytearray()
        first_output_ns = None
        deadline = time.monotonic() + 60
        try:
            while True:
                if not select.select([process.stdout], [], [], max(0, deadline - time.monotonic()))[0]:
                    raise subprocess.TimeoutExpired(args, 60)
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk:
                    break
                if first_output_ns is None:
                    first_output_ns = time.monotonic_ns() - start
                data.extend(chunk)
            _, status, usage = os.wait4(process.pid, 0)
            process.returncode = os.waitstatus_to_exitcode(status)
            if process.returncode:
                raise subprocess.CalledProcessError(process.returncode, args)
        finally:
            if process.returncode is None:
                process.kill()
    samples = json.loads(data)
    if len(samples) != count or not all(type(ns) is int and ns > 0 for ns in samples):
        raise RuntimeError(f"Unexpected driver output from {binary}")
    return dict(first_output_ns=first_output_ns, rss_bytes=usage.ru_maxrss, workload_ns=samples)


def binary_sizes(target, bins, out):
    for profile, binary in bins.items():
        yield dict(profile=profile, bytes=binary.stat().st_size)
    release = bins["release"]
    stripped = out / f"stripped-{target.name}"
    subprocess.run(["strip", "-o", stripped, release], check=True, timeout=30)
    subprocess.run(["codesign", "--force", "--sign", "-", stripped], check=True, timeout=30)
    with tempfile.TemporaryDirectory() as db:
        run_driver(stripped, "ram", 0, 0, 0, 1, db)
    yield dict(profile="stripped_release", bytes=stripped.stat().st_size)
    sections = output(["size", "-m", release], release.parent)
    match = re.search(r"^\s*Section __text:\s+(\d+)", sections, re.MULTILINE)
    if match is None:
        raise RuntimeError(f"Could not find the Mach-O __text section in {release}")
    yield dict(profile="release_text_section", bytes=int(match[1]))
    stripped.unlink()


def compare(targets, driver_paths, scratch, out, record):
    originals = {name: path.read_text() for name, path in driver_paths.items()}
    description = "Return an integer"
    if any(text.count(description) != 1 for text in originals.values()):
        raise RuntimeError("Expected a single tool description to edit in each matched driver")
    bins = {target.name: {} for target in targets}
    for monitor in (None, BuildMemory()):
        for profile in ("dev", "release"):
            for sample in range(1, 4):
                for target in targets[::(1 if sample % 2 else -1)]:
                    group = "rss" if monitor else "time"
                    dest = scratch / f"{group}-{profile}-{sample}-{target.name}"
                    dest.mkdir()
                    cache = target.source / ".blood"
                    if target.blood and cache.exists():
                        shutil.rmtree(cache)
                    values = build(target, profile, dest, out / f"{dest.name}.log", monitor)
                    record("build_rss" if monitor else "compile_time", target.name,
                           profile=profile, phase="clean", sample=sample, **values)
                    if monitor:
                        shutil.rmtree(dest)
                        continue
                    if sample == 1:
                        size = disk_bytes(dest) + (disk_bytes(cache) if target.blood else 0)
                        record("build_artifacts", target.name, profile=profile, bytes=size)
                    if sample < 3:
                        shutil.rmtree(dest)
                    else:
                        bins[target.name][profile] = target.binary(profile, dest)
            if profile == "dev" and monitor is None:
                measure_edits(targets, driver_paths, originals, description, bins, out, record)
        if monitor is None:
            for target in targets:
                for sizes in binary_sizes(target, bins[target.name], out):
                    record("binary", target.name, **sizes)
            measure_runtime(targets, bins, record)


def measure_edits(targets, paths, originals, description, bins, out, record):
    for sample in range(1, 6):
        for phase in ("noop", "edit"):
            forward = (sample % 2 == 1) == (phase == "noop")
            for target in targets[::(1 if forward else -1)]:
                name = target.name
                binary = bins[name]["dev"]
                edited = f"Return integer {sample}"
                if phase == "edit":
                    paths[name].write_text(originals[name].replace(description, edited))
                dest = binary.parent if target.blood else binary.parent.parent
                values = build(target, "dev", dest, out / f"dev-{phase}-{sample}-{name}.log")
                if phase == "edit" and edited.encode() not in binary.read_bytes():
                    raise RuntimeError(f"Edited tool description missing from {binary}")
                record("compile_time", name, profile="dev", phase=phase, sample=sample, **values)
    for name, path in paths.items():
        path.write_text(originals[name])


def measure_runtime(targets, bins, record):
    cases = [
        ("first_ram", "ram", 0, 0, 0, 1, 30),
        ("first_sqlite", "sqlite", 0, 0, 0, 1, 30),
        ("steady_ram", "ram", 4, 1, 80, 1000, 7),
        ("steady_sqlite", "sqlite", 4, 1, 4, 50, 7),
    ]
    for case, mode, rounds, width, warm, count, repeats in cases:
        for sample in range(-1, repeats + 1):
            for target in targets[::(1 if sample % 2 == 0 else -1)]:
                binary = bins[target.name]["release"]
                with tempfile.TemporaryDirectory() as db:
                    values = run_driver(binary, mode, rounds, width, warm, count, db)
                if sample > 0:
                    record("runtime", target.name, case=case, sample=sample, **values)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust", type=Path, default=HERE.parent.parent / "agent-rs")
    parser.add_argument("--blood-ref", default="HEAD", help="Dracula engine revision")
    parser.add_argument("--rust-ref", default="HEAD", help="agent-rs engine revision")
    parser.add_argument("--out", type=Path, required=True, help="new directory for samples and logs")
    args = parser.parse_args()
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        parser.error("the RSS sampler and Mach-O measurements require Apple Silicon macOS")
    args.out.mkdir(parents=True)
    with tempfile.TemporaryDirectory(prefix="dracula-compile-") as tmp:
        scratch = Path(tmp)
        repo = HERE.parent
        targets = (
            Target("Dracula", scratch / "blood", repo / "bloodw"),
            Target("agent-rs", scratch / "rust"),
        )
        specs = (
            (repo, args.blood_ref, HERE / "matched.blood", Path("examples/matched.blood")),
            (args.rust.resolve(), args.rust_ref, HERE / "matched.rs", Path("src/bin/matched.rs")),
        )
        revisions = {}
        driver_paths = {}
        for target, (root, ref, driver, path) in zip(targets, specs):
            revisions[target.name], driver_paths[target.name] = snapshot(
                root, ref, target.source, driver, path)
        metadata = dict(
            revisions=revisions, platform=platform.platform(), logical_cpus=os.cpu_count(),
            start=datetime.now(timezone.utc).isoformat(),
            blood=output([repo / "bloodw", "--version"], targets[0].source),
            cargo=output(["cargo", "--version"], targets[1].source),
            rustc=output(["rustc", "-Vv"], targets[1].source),
            driver_sha256={path.name: hashlib.sha256(path.read_bytes()).hexdigest()
                           for path in driver_paths.values()},
        )
        (args.out / "run.json").write_text(json.dumps(metadata, indent=2) + "\n")
        with (args.out / "samples.jsonl").open("w") as stream:
            def record(metric, engine, **values):
                row = dict(metric=metric, engine=engine, **values)
                print(json.dumps(row, separators=(",", ":")), file=stream, flush=True)
                print(metric, engine, values.get("profile", values.get("case")),
                      values.get("phase", ""), values.get("sample", ""), flush=True)

            compare(targets, driver_paths, scratch, args.out, record)


if __name__ == "__main__":
    main()
