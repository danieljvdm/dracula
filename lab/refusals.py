"""Compile misuse examples in temporary copies. Each must fail for the expected reason."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parent
compiler = os.environ.get("BLOOD", str(root.parent / "bloodw"))
checks = [
    ("core", f"pub fn drop_{name}(move x: {name}) {{}}", "linear_not_consumed")
    for name in ("Lease", "BudgetReservation", "DispatchedIntent")
] + [
    ("sqlite", "priv fn drop_tx(move x: Tx) {}", "linear_not_consumed"),
    ("core", "pub fn invalid_limit() -> Quota { 0 }", "contract_violation_static"),
    ("core", "pub fn write(h: Head) -> Head needs { Receipt } fails { Error } { Journal.append(h, .Approve)? }", "service_wiring"),
    ("core", "pub fn impure() -> u64 needs {} { std.sys.Clock.now() }", "service_wiring"),
    ("core", "pub fn main() fails { std.sys.IoError } { provide { std.sys.SystemFs } { let _ = std.sys.Fs.exists(\".\")? } }", "does not declare capability"),
    ("core", "@derive(Schema)\npub struct Drift { pub price: f64 }", "unsupported tool field"),
]
with tempfile.TemporaryDirectory() as tmp:
    work = Path(tmp)
    for part in ("core", "sqlite"):
        shutil.copytree(root / part, work / part)
    (work / "workspace.blood").write_text('Workspace { members: ["core", "sqlite"] }\n')
    def check():
        return subprocess.run([compiler, "check"], cwd=work, capture_output=True, text=True, timeout=60)
    baseline = check()
    if baseline.returncode:
        raise RuntimeError(baseline.stdout + baseline.stderr)
    for folder, code, why in checks:
        probe = work / folder / "refused.blood"
        namespace = "kernel" if folder == "core" else "ledger"
        probe.write_text("namespace " + namespace + "\n" + code + "\n")
        run = check()
        probe.unlink()
        result = run.stdout + run.stderr
        if run.returncode == 0 or why not in result:
            raise RuntimeError(f"Expected {why} for {code}\n{result}")
        print("Refused as expected", code.splitlines()[0], why)
