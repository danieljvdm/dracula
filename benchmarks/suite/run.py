"""Compare Dracula and agent-rs on latency, concurrency, memory, startup and builds.

Needs Apple silicon macOS, Rust 1.99.1 through rustup, and pkg-config. See README.md.
"""

import argparse
import ctypes
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple

import report

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
CARGO = Path.home() / ".cargo/bin/cargo"  # rustup's shim, so rust-toolchain.toml applies.
WORKERS = 4
MIMALLOC = "=0.1.48"
FEATURES = "sqlite,tokio/rt-multi-thread"


class Case(NamedTuple):
    name: str
    group: str
    mode: str
    work: str
    rounds: int
    width: int
    seed: int  # RAM history entries, or bytes in each earlier SQLite input.
    count: int  # Earlier SQLite runs, or concurrent agents.
    warm: int
    samples: int


CASES = [
    Case("direct", "instant", "ram", "instant", 0, 0, 0, 0, 200, 800),
    Case("one-tool", "instant", "ram", "instant", 1, 1, 0, 0, 200, 600),
    Case("four-rounds", "instant", "ram", "instant", 4, 1, 0, 0, 100, 400),
    Case("eight-tools", "instant", "ram", "instant", 1, 8, 0, 0, 100, 400),
    Case("direct-1024", "instant", "ram", "instant", 0, 0, 1024, 0, 20, 100),
    Case("four-rounds-1024", "instant", "ram", "instant", 4, 1, 1024, 0, 20, 100),
    Case("handoff-one-tool", "handoff", "ram", "handoff", 1, 1, 0, 0, 200, 600),
    Case("handoff-four-rounds", "handoff", "ram", "handoff", 4, 1, 0, 0, 100, 400),
    Case("handoff-eight-tools", "handoff", "ram", "handoff", 1, 8, 0, 0, 100, 400),
    Case("handoff-four-rounds-1024", "handoff", "ram", "handoff", 4, 1, 1024, 0, 20, 100),
    Case("sqlite-direct", "sqlite", "sqlite", "instant", 0, 0, 0, 0, 4, 25),
    Case("sqlite-four-rounds", "sqlite", "sqlite", "instant", 4, 1, 0, 0, 4, 25),
    Case("sqlite-four-rounds-64KiB", "sqlite", "sqlite", "instant", 4, 1, 65536, 1, 4, 25),
    Case("sqlite-four-rounds-128KiB", "sqlite", "sqlite", "instant", 4, 1, 131072, 1, 4, 25),
    Case("sqlite-four-rounds-32-runs", "sqlite", "sqlite", "instant", 4, 1, 128, 32, 2, 15),
    Case("sqlite-approval", "sqlite", "resume", "instant", 1, 1, 0, 0, 4, 25),
    Case("busy-1024-agents", "load", "load", "instant", 4, 1, 0, 1024, 3, 10),
    Case("waiting-64-agents", "load", "load", "sleep", 4, 1, 0, 64, 1, 3),
    Case("waiting-256-agents", "load", "load", "sleep", 4, 1, 0, 256, 1, 3),
    Case("waiting-1024-agents", "load", "load", "sleep", 4, 1, 0, 1024, 1, 3),
]
GROUPS = ("instant", "handoff", "sqlite", "load")


class Lane(NamedTuple):
    name: str
    build: str
    groups: tuple = GROUPS
    work: str | None = None


LANES = [
    Lane("dracula", "dracula-release"),
    Lane("agent-rs", "agent-rs-release"),
    # The same executable again. Any difference from agent-rs is noise.
    Lane("control", "agent-rs-release"),
    # mimalloc, thin LTO and one codegen unit. Blood's runtime ships an allocation cache of its own,
    # and neither --lto thin nor --lto full beats Dracula's stock flags across these cases.
    Lane("agent-rs-tuned", "agent-rs-tuned"),
    # Tools and models that never opted in to skipping the deadline task.
    Lane("dracula-undeclared", "dracula-release", ("instant",), "undeclared"),
    # What Cargo users get by default: SQLite compiled from the crate's own source.
    Lane("agent-rs-bundled", "agent-rs-bundled", ("sqlite",)),
]


def output(cmd, cwd, env=None):
    return subprocess.check_output(cmd, cwd=cwd, env=env, text=True, timeout=120).strip()


class Memory:
    """Read Darwin's physical footprint: memory charged to a process, without shared pages."""

    def __init__(self):
        self.lib = ctypes.CDLL("libproc.dylib")
        self.children = (ctypes.c_int * 1024)()

    def usage(self, pid):
        info = (ctypes.c_uint64 * 64)()  # rusage_info_v4: a 16-byte UUID, then 64-bit counters.
        if self.lib.proc_pid_rusage(pid, 4, ctypes.byref(info)):
            return None
        return dict(footprint=info[2 + 7], peak=info[2 + 28])

    def tree(self, root):
        remaining, total = [root], 0
        while remaining:
            pid = remaining.pop()
            usage = self.usage(pid)
            total += usage["footprint"] if usage else 0
            n = self.lib.proc_listchildpids(pid, self.children, ctypes.sizeof(self.children))
            if n >= len(self.children):
                raise RuntimeError("too many child processes for the memory sampler")
            remaining.extend(self.children[:max(n, 0)])
        return total


MEMORY = Memory()


def finish(process):
    """Reap a process and return its rusage and peak footprint."""
    os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT)
    usage = MEMORY.usage(process.pid)
    _, status, ru = os.wait4(process.pid, 0)
    process.returncode = os.waitstatus_to_exitcode(status)
    return ru, usage and usage["peak"]


def run_driver(binary, args, db, timeout=120):
    env = {"PATH": os.environ["PATH"], "BLOOD_THREADS": str(WORKERS)}
    command = [binary, *map(str, (WORKERS, *args)), db]
    start = time.monotonic_ns()
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env) as p:
        timer = signal.signal(signal.SIGALRM, lambda *_: p.kill())
        signal.alarm(timeout)
        try:
            first = os.read(p.stdout.fileno(), 1 << 16)
            first_ns = time.monotonic_ns() - start
            data = first + p.stdout.read()
            errors = p.stderr.read()
            ru, peak = finish(p)
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, timer)
    if p.returncode:
        raise RuntimeError(f"{command} exited {p.returncode}: {errors.decode()[-2000:]}")
    if not peak:
        raise RuntimeError("could not read the peak footprint")
    return json.loads(data), dict(first_output_ns=first_ns, peak_rss=ru.ru_maxrss,
                                  peak_footprint=peak, cpu_s=ru.ru_utime + ru.ru_stime)


# Builds

class Source(NamedTuple):
    root: Path
    driver: Path
    core: Path
    driver_line: str
    core_line: str


def snapshot(repo, revision, dest):
    dest.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", revision], cwd=repo, stdout=archive, check=True, timeout=60)
        archive.seek(0)
        subprocess.run(["tar", "-xf", "-"], cwd=dest, stdin=archive, check=True, timeout=60)


def replace_once(path, old, new):
    text = path.read_text()
    if text.count(old) != 1:
        raise RuntimeError(f"expected one {old!r} in {path}, found {text.count(old)}")
    path.write_text(text.replace(old, new))


def prepare(tmp, rust, revisions):
    blood, plain, tuned = tmp / "dracula", tmp / "agent-rs", tmp / "agent-rs-mimalloc"
    snapshot(REPO, revisions["dracula"], blood)
    snapshot(rust, revisions["agent-rs"], plain)
    shutil.copyfile(HERE / "driver.blood", blood / "examples/suite.blood")
    shutil.copyfile(HERE / "driver.rs", plain / "src/bin/suite.rs")
    # Declared in both copies so that rustc knows the name. Only the tuned one defines it.
    snapshot(rust, revisions["agent-rs"], tuned)
    shutil.copyfile(HERE / "driver.rs", tuned / "src/bin/suite.rs")
    replace_once(tuned / "Cargo.toml", "allocation-metrics = []",
                 'allocation-metrics = []\nsuite-mimalloc = ["dep:mimalloc"]')
    replace_once(tuned / "Cargo.toml", "\n[dependencies]\n",
                 f'\n[dependencies]\nmimalloc = {{ version = "{MIMALLOC}", '
                 'default-features = false, optional = true }\n')
    subprocess.run([CARGO, "fetch"], cwd=tuned, check=True, timeout=300)
    return {
        "dracula": Source(blood, blood / "examples/suite.blood", blood / "agent/engine.blood",
                          "Return an integer", "run stopped"),
        "agent-rs": Source(plain, plain / "src/bin/suite.rs", plain / "src/engine.rs",
                           "Return an integer", "persisted state or immutable agent definition differs"),
        "agent-rs-tuned": Source(tuned, tuned / "src/bin/suite.rs", tuned / "src/engine.rs",
                                 "Return an integer", ""),
    }


class Build(NamedTuple):
    name: str
    engine: str
    profile: str
    sources: str

    def command(self, dest):
        if self.engine == "dracula":
            flags = ["--dev"] if self.profile == "dev" else ["--release", "--opt", "3"]
            return [REPO / "bloodw", "build", "examples.suite.main", *flags, "-o", dest / "suite"]
        features = FEATURES + (",suite-mimalloc" if self.profile == "tuned" else "")
        flags = [] if self.profile == "dev" else ["--release"]
        return [CARGO, "build", "--locked", "--offline", "--no-default-features", "--features",
                features, "--bin", "suite", "--target-dir", dest, *flags]

    def check(self, dest):
        if self.engine == "dracula":
            return [REPO / "bloodw", "check"]
        return [CARGO, "check", "--locked", "--offline", "--no-default-features", "--features",
                FEATURES, "--bin", "suite", "--target-dir", dest]

    def env(self, home):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("BLOOD_", "CARGO_", "RUST")) or k == "CARGO_HOME"}
        if self.engine == "dracula":
            # Blood keeps compiled objects in ~/.cache/blood. A fresh home makes a clean build clean.
            return dict(env, HOME=str(home))
        if "bundled" not in self.name:
            env["LIBSQLITE3_SYS_USE_PKG_CONFIG"] = "1"  # Link the SQLite that Dracula links.
        if self.profile == "tuned":
            env.update(CARGO_PROFILE_RELEASE_LTO="thin", CARGO_PROFILE_RELEASE_CODEGEN_UNITS="1")
        return env

    def binary(self, dest):
        if self.engine == "dracula":
            return dest / "suite"
        return dest / ("debug" if self.profile == "dev" else "release") / "suite"


BUILDS = [
    Build("dracula-dev", "dracula", "dev", "dracula"),
    Build("agent-rs-dev", "agent-rs", "dev", "agent-rs"),
    Build("agent-rs-bundled-dev", "agent-rs", "dev", "agent-rs"),
    Build("dracula-release", "dracula", "release", "dracula"),
    Build("agent-rs-release", "agent-rs", "release", "agent-rs"),
    Build("agent-rs-bundled", "agent-rs", "release", "agent-rs"),
    Build("agent-rs-tuned", "agent-rs", "tuned", "agent-rs-tuned"),
]


def timed(command, cwd, env, log):
    """Run a build. Sample the footprint of its process tree every 20 ms."""
    peak = 0
    with log.open("w") as stream:
        start = time.monotonic_ns()
        with subprocess.Popen(command, cwd=cwd, env=env, stdout=stream, stderr=subprocess.STDOUT,
                              start_new_session=True) as p:
            try:
                while True:
                    pid, status, ru = os.wait4(p.pid, os.WNOHANG)
                    if pid:
                        break
                    peak = max(peak, MEMORY.tree(p.pid))
                    if time.monotonic_ns() - start > 600e9:
                        raise TimeoutError(command)
                    time.sleep(0.02)
                wall = time.monotonic_ns() - start
                p.returncode = os.waitstatus_to_exitcode(status)
            finally:
                if p.returncode is None:
                    os.killpg(p.pid, signal.SIGKILL)
    if p.returncode:
        raise RuntimeError(f"build failed, see {log}:\n{log.read_text()[-3000:]}")
    return dict(wall_ns=wall, cpu_s=ru.ru_utime + ru.ru_stime, peak_footprint=peak)


def compile_one(build, sources, dest, home, log):
    source = sources[build.sources]
    result = timed(build.command(dest), source.root, build.env(home), log)
    if not build.binary(dest).is_file():
        raise RuntimeError(f"no executable, see {log}")
    return result


def disk_bytes(*paths):
    return sum(int(output(["du", "-sk", p], p.parent).split()[0]) * 1024 for p in paths if p.exists())


def clean_dirs(build, sources, tmp):
    dest, home = tmp / "out" / build.name, tmp / "home" / build.name
    for path in (dest, home):
        shutil.rmtree(path, ignore_errors=True)
        path.parent.mkdir(parents=True, exist_ok=True)
    if build.engine == "dracula":
        dest.mkdir()
        home.mkdir()
        shutil.rmtree(sources[build.sources].root / ".blood", ignore_errors=True)
    # Cargo creates its own target directory. It refuses to clean one that it did not mark.
    return dest, home


def measure_builds(sources, tmp, out, record, samples):
    rng = random.Random(1)
    for sample in range(1, samples + 1):
        for build in rng.sample(BUILDS, len(BUILDS)):
            dest, home = clean_dirs(build, sources, tmp)
            log = out / "logs" / f"clean-{build.name}-{sample}.log"
            row = compile_one(build, sources, dest, home, log)
            if build.engine == "agent-rs":
                row["crates"] = len(re.findall(r"^\s*Compiling ", log.read_text(), re.M))
            store = sources[build.sources].root / ".blood"
            row["disk_bytes"] = disk_bytes(dest, *((store, home) if build.engine == "dracula" else ()))
            record("build", build=build.name, phase="clean", sample=sample, **row)
            if build.engine == "agent-rs" and build.profile != "tuned":
                # Dependencies stay compiled. Dracula has none, so its clean build is the equivalent.
                output([CARGO, "clean", "--quiet", "--locked", "--offline", "-p", "agent-rs",
                        "--target-dir", dest, *([] if build.profile == "dev" else ["--release"])],
                       sources[build.sources].root)
                row = compile_one(build, sources, dest, home, log.with_name("own-" + log.name))
                record("build", build=build.name, phase="own-code", sample=sample, **row)
        print(f"clean builds {sample}/{samples}", flush=True)
    measure_edits(sources, tmp, out, record, samples)


def measure_edits(sources, tmp, out, record, samples):
    builds = [b for b in BUILDS if b.name in
              ("dracula-dev", "agent-rs-dev", "dracula-release", "agent-rs-release")]
    dirs = {}
    for build in builds:
        dirs[build.name] = clean_dirs(build, sources, tmp)
        compile_one(build, sources, *dirs[build.name], out / "logs" / f"warm-{build.name}.log")
        if build.profile == "dev":
            timed(build.check(dirs[build.name][0]), sources[build.sources].root,
                  build.env(dirs[build.name][1]), out / "logs" / f"warm-check-{build.name}.log")
    originals = {path: path.read_text() for s in sources.values() for path in (s.driver, s.core)}

    def settle(build):
        """Leave only the coming edit for the timed build. Profiles share one source tree."""
        source = sources[build.sources]
        for path in (source.driver, source.core):
            if path.read_text() != originals[path]:
                path.write_text(originals[path])
        dest, home = dirs[build.name]
        log = out / "logs" / f"settle-{build.name}.log"
        compile_one(build, sources, dest, home, log)
        if build.profile == "dev":
            timed(build.check(dest), source.root, build.env(home), log)

    rng = random.Random(2)
    for sample in range(1, samples + 1):
        for phase in ("edit-app", "edit-engine", "check", "unchanged"):
            for build in rng.sample(builds, len(builds)):
                if phase == "check" and build.profile != "dev":
                    continue
                source = sources[build.sources]
                dest, home = dirs[build.name]
                path, line = ((source.driver, source.driver_line) if phase == "edit-app"
                              else (source.core, source.core_line))
                mark = f"{line} in {phase} {build.profile} {sample}"
                settle(build)
                if phase != "unchanged":
                    path.write_text(originals[path].replace(line, mark))
                log = out / "logs" / f"{phase}-{build.name}-{sample}.log"
                if phase == "check":
                    row = timed(build.check(dest), source.root, build.env(home), log)
                else:
                    row = compile_one(build, sources, dest, home, log)
                    if phase != "unchanged" and mark.encode() not in build.binary(dest).read_bytes():
                        raise RuntimeError(f"{mark!r} is missing from {build.binary(dest)}")
                record("build", build=build.name, phase=phase, sample=sample, **row)
    for path, text in originals.items():
        path.write_text(text)
    print("edit builds done", flush=True)


def runtime_binaries(sources, tmp, out, record):
    """Build once more from unedited sources, then measure sizes on those executables."""
    (tmp / "bin").mkdir()
    bins = {}
    for build in BUILDS:
        if build.profile == "dev":
            continue
        dest, home = clean_dirs(build, sources, tmp)
        compile_one(build, sources, dest, home, out / "logs" / f"runtime-{build.name}.log")
        binary = bins[build.name] = tmp / "bin" / build.name
        shutil.copy2(build.binary(dest), binary)
        stripped = tmp / "stripped"
        subprocess.run(["strip", "-o", stripped, binary], check=True, capture_output=True)
        text = re.search(r"Section __text:\s+(\d+)", output(["size", "-m", binary], tmp))
        libraries = [line.split()[0] for line in output(["otool", "-L", binary], tmp).splitlines()[1:]]
        record("size", build=build.name, bytes=binary.stat().st_size,
               stripped=stripped.stat().st_size, text=int(text[1]), libraries=libraries)
    sqlite = {name: any("libsqlite3" in lib for lib in output(["otool", "-L", path], tmp).split())
              for name, path in bins.items()}
    if sqlite != {name: name != "agent-rs-bundled" for name in bins}:
        raise RuntimeError(f"unexpected SQLite linkage: {sqlite}")
    return bins


# Runtime

def measure_runtime(bins, tmp, record, blocks):
    rng = random.Random(3)
    for block in range(1, blocks + 1):
        record("block", block=block, load_average=os.getloadavg()[0])
        for case in rng.sample(CASES, len(CASES)):
            lanes = [lane for lane in LANES if case.group in lane.groups]
            for lane in rng.sample(lanes, len(lanes)):
                args = (case.mode, lane.work or case.work, *case[4:])
                with tempfile.TemporaryDirectory(dir=tmp) as db:
                    samples, usage = run_driver(bins[lane.build], args, db)
                if len(samples) != case.samples or not all(type(n) is int and n > 0 for n in samples):
                    raise RuntimeError(f"bad output from {lane.name} on {case.name}")
                record("runtime", case=case.name, lane=lane.name, block=block, ns=samples, **usage)
        print(f"runtime block {block}/{blocks}", flush=True)


def measure_startup(bins, tmp, record, launches):
    rng = random.Random(4)
    lanes = [lane for lane in LANES if lane.name in
             ("dracula", "agent-rs", "control", "agent-rs-tuned")]
    for launch in range(-4, launches):
        for mode in ("ram", "sqlite"):
            for lane in rng.sample(lanes, len(lanes)):
                with tempfile.TemporaryDirectory(dir=tmp) as db:
                    _, usage = run_driver(bins[lane.build], (mode, "instant", 0, 0, 0, 0, 0, 1), db)
                if launch >= 0:
                    record("startup", mode=mode, lane=lane.name, launch=launch, **usage)
    print("startup done", flush=True)


def measure_wal(bins, tmp, record):
    """Count log frames on fresh, short runs, where SQLite never recycles the log."""
    for case in CASES:
        if case.mode != "sqlite":
            continue
        for lane in ("dracula", "agent-rs"):
            args = ("wal", "instant", case.rounds, case.width, case.seed, case.count, 0, 1)
            with tempfile.TemporaryDirectory(dir=tmp) as db:
                run_driver(bins[f"{lane}-release"], args, db)
                before, after = (Path(db, name).read_bytes() for name in ("before", "after"))
            frame = int.from_bytes(before[8:12], "big") + 24
            grown = len(after) - len(before)
            restarted = not after.startswith(before)
            if not restarted and (grown <= 0 or grown % frame):
                raise RuntimeError(f"invalid log for {case.name} from {lane}")
            record("wal", case=case.name, lane=lane, frames=None if restarted else grown // frame)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    parser.add_argument("--rust", type=Path, required=True, help="agent-rs checkout")
    parser.add_argument("--rust-ref", default="HEAD")
    parser.add_argument("--blood-ref", default="HEAD")
    parser.add_argument("--out", type=Path, required=True, help="new directory for results")
    parser.add_argument("--blocks", type=int, default=16)
    parser.add_argument("--builds", type=int, default=5, help="clean builds of each kind, 0 to skip")
    parser.add_argument("--launches", type=int, default=40)
    args = parser.parse_args()
    if (platform.system(), platform.machine()) != ("Darwin", "arm64"):
        parser.error("memory and executable measurements need Apple silicon macOS")
    revisions = {name: output(["git", "rev-parse", "--verify", ref + "^{commit}"], repo)
                 for name, repo, ref in (("dracula", REPO, args.blood_ref),
                                         ("agent-rs", args.rust, args.rust_ref))}
    out = args.out.resolve()
    (out / "logs").mkdir(parents=True)
    with tempfile.TemporaryDirectory(prefix="agent-suite-") as work:
        tmp = Path(work).resolve()
        sources = prepare(tmp, args.rust.resolve(), revisions)
        rust = sources["agent-rs"].root
        meta = dict(
            start=datetime.now(timezone.utc).isoformat(), revisions=revisions,
            macos=platform.mac_ver()[0], cpu=output(["sysctl", "-n", "machdep.cpu.brand_string"], tmp),
            logical_cpus=os.cpu_count(), workers=WORKERS, blocks=args.blocks,
            blood=output([REPO / "bloodw", "--version"], sources["dracula"].root),
            rustc=output([CARGO.with_name("rustc"), "--version"], rust),
            sqlite=output(["sqlite3", "--version"], tmp).split()[0], mimalloc=MIMALLOC,
            cases=[case._asdict() for case in CASES],
            sha256={p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(HERE.glob("*.*"))},
            command=sys.argv[1:],
        )
        (out / "run.json").write_text(json.dumps(meta, indent=2, default=str) + "\n")
        with (out / "samples.jsonl").open("w") as stream:
            def record(kind, **values):
                print(json.dumps(dict(kind=kind, **values), separators=(",", ":")), file=stream, flush=True)

            bins = runtime_binaries(sources, tmp, out, record)
            measure_wal(bins, tmp, record)
            measure_runtime(bins, tmp, record, args.blocks)
            measure_startup(bins, tmp, record, args.launches)
            if args.builds:
                measure_builds(sources, tmp, out, record, args.builds)
    report.write(out)


if __name__ == "__main__":
    main()
