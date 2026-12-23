"""Check the direct dependencies of the shipped executables."""
from pathlib import Path
import re
import shutil
import subprocess
import sys


FORBIDDEN = {
    "calculator": {"libcurl", "libsqlite3"},
    "workflow": {"libcurl"},
    "chat": {"libsqlite3"},
    "together": {"libsqlite3"},
    "components": {"libcurl", "libsqlite3"},
}


def dependencies(binary):
    if sys.platform == "darwin":
        lines = subprocess.check_output(["otool", "-L", binary], text=True, timeout=10).splitlines()
        return [Path(line.split(" (compatibility version")[0].strip()).name for line in lines[1:]]
    # Only NEEDED entries matter. A system library may itself use another adapter's library.
    tool = shutil.which("readelf") or "llvm-readelf"
    table = subprocess.check_output([tool, "-d", binary], text=True, timeout=10)
    return re.findall(r"\(NEEDED\).*?\[(.*?)\]", table)


for binary in map(Path, sys.argv[1:]):
    for library in dependencies(binary):
        if re.split(r"[.-]", library, maxsplit=1)[0] in FORBIDDEN[binary.name]:
            raise SystemExit(f"{binary} unexpectedly links {library}")
