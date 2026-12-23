"""Compare peak RSS of two release chat binaries against the same loopback SSE replies on macOS."""

import argparse
import http.server
import json
import os
from pathlib import Path
import re
import subprocess
import threading


class Reply(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(self.server.payload)))
        self.end_headers()
        self.wfile.write(self.server.payload)


def payload(size, piece, count):
    delta = b'data: {"choices":[{"index":0,"delta":{"content":"' + piece + b'"}}]}\n\n'
    data = (delta * count + b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
            b'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":1}}\n\n'
            b'data: [DONE]\n\n')
    # Pad with an ignored SSE comment to vary wire size independently of the answer.
    assert len(data) + 3 <= size
    return b":" + b"x" * (size - len(data) - 3) + b"\n\n" + data


def measure(binary, port, answer):
    env = {"PATH": os.environ["PATH"], "BLOOD_THREADS": "4", "LC_ALL": "C",
           "AGENT_BASE_URL": f"http://127.0.0.1:{port}/v1"}
    result = subprocess.run(["/usr/bin/time", "-l", binary, "llama", "fixture", "sky?", "sky?"],
                            env=env, capture_output=True, text=True, check=True, timeout=30)
    rss = re.search(r"(\d+)\s+maximum resident set size", result.stderr)
    if result.stdout != (answer + "\n") * 2 or not rss:
        raise RuntimeError(f"Unexpected output from {binary}")
    return int(rss[1])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    args = parser.parse_args()
    binaries = [("before", args.before.resolve()), ("after", args.after.resolve())]
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Reply) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for size, piece, count in [(256, b"blue", 1), (512 * 1024, b"x" * 256, 1024),
                                       (8 * 1024 * 1024, b"blue", 1)]:
                server.payload = payload(size, piece, count)
                for sample in range(-1, 8):
                    for version, binary in binaries[::1 if sample % 2 else -1]:
                        rss = measure(binary, server.server_port, piece.decode() * count)
                        if sample > 0:
                            print(json.dumps(dict(version=version, wire_bytes=size, deltas=count,
                                                  sample=sample, rss_bytes=rss)), flush=True)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
