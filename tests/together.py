"""Many model requests that wait at once, over loopback HTTP."""
import http.server
import json
import os
import resource
import subprocess
import sys
import threading

COUNT = 100  # Below 128, where macOS caps a listen queue and resets the connections beyond it.


class Fixture(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    everyone = threading.Barrier(COUNT)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        prompt = body["messages"][-1]["content"]
        # Nobody gets a reply until every request is here, so the client must have them all open.
        self.everyone.wait(timeout=20)
        if prompt == "refuse":
            self.send_response(503)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if prompt == "hang up":
            self.close_connection = True
            return
        events = [{"choices": [{"index": 0, "delta": {"content": "re: " + prompt}}]},
                  {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
                  {"choices": [], "usage": {"prompt_tokens": 4, "completion_tokens": 5}}]
        payload = "".join(f"data: {e}\r\n\r\n" for e in [*map(json.dumps, events), "[DONE]"]).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_):
        pass


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = COUNT
    daemon_threads = True


soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
if soft < 4 * COUNT:
    resource.setrlimit(resource.RLIMIT_NOFILE, (4 * COUNT, hard))
with Server(("127.0.0.1", 0), Fixture) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    prompts = [f"p{i}" for i in range(COUNT)]
    prompts[3], prompts[7] = "refuse", "hang up"
    env = {"PATH": os.environ["PATH"], "BLOOD_THREADS": "2",
           "AGENT_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1"}
    try:
        result = subprocess.run([sys.argv[1], "fixture", *prompts], env=env, timeout=60, capture_output=True, text=True)
    finally:
        server.shutdown()
    refused = 'failed: {"Provider":{"0":"model request failed"}}'
    want = [refused if p in ("refuse", "hang up") else "re: " + p for p in prompts]
    got = result.stdout.splitlines()
    wrong = [(p, g) for p, g, w in zip(prompts, got, want) if g != w]
    assert result.returncode == 0 and len(got) == COUNT and not wrong, (len(got), len(wrong), wrong[:5], result.stderr[-500:])
print(f"Passed {COUNT} concurrent loopback requests on one host thread")
