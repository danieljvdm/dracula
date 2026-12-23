"""Loopback HTTP fixtures. Never read a real credential or call a hosted model."""
import http.server
import json
import os
import subprocess
import sys
import threading


WIRE_LIMIT = 8 * 1024 * 1024  # Eight times the default decoded response limit.


class Fixture(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    connections = 0
    requests = 0
    wire_size = 0

    def setup(self):
        Fixture.connections += 1
        super().setup()

    def do_POST(self):
        Fixture.requests += 1
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        assert body["stream"] and not body["store"]
        assert body["model"] == "fixture"
        assert "test-token" not in json.dumps(body)
        wire = []

        def event(value):
            wire.append("data: " + json.dumps(value) + "\r\n\r\n")

        answer = "blue 🦀"
        envelope = json.dumps({"value": answer}, ensure_ascii=False)
        if self.path == "/v1/responses":
            assert self.headers["Authorization"] == "Bearer test-token"
            assert body["text"]["format"]["type"] == "json_schema"
            event({"type": "response.output_text.delta", "delta": envelope})
            event({"type": "response.completed", "response": {
                "status": "completed", "usage": {"input_tokens": 4, "output_tokens": 5},
                "output": [{"type": "message", "role": "assistant", "status": "completed",
                            "content": [{"type": "output_text", "text": envelope}]}]}})
        else:
            assert self.path == "/v1/chat/completions"
            local = "response_format" not in body
            if local:
                assert "Authorization" not in self.headers
                assert body["messages"][-1]["content"] == "sky?"
            else:
                assert self.headers["Authorization"] == "Bearer test-token"
                assert body["response_format"]["type"] == "json_schema"
            for part in (answer if local else envelope):
                event({"choices": [{"index": 0, "delta": {"content": part}}]})
            event({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
            event({"choices": [], "usage": {"prompt_tokens": 4, "completion_tokens": 5}})
            wire.append("data: [DONE]\r\n\r\n")
        payload = "".join(wire).encode()
        if self.wire_size:
            # Pad with an SSE comment. The decoded answer stays tiny even at the wire limit.
            payload = b":" + b"x" * (WIRE_LIMIT - len(payload) - 3) + b"\n\n" + payload
            if self.wire_size > WIRE_LIMIT:
                payload += b"\n"  # Truncating this byte would leave a valid stream.
            assert len(payload) == self.wire_size
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    env = {"PATH": os.environ["PATH"], "OPENAI_API_KEY": "test-token",
           "AGENT_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1"}
    try:
        for api in ["chat", "responses", "llama"]:
            Fixture.connections = 0
            output = subprocess.check_output([sys.argv[1], api, "fixture", "sky?", "sky?"],
                                             env=env, timeout=10, text=True)
            assert output == "blue 🦀\n" * 2, output
            assert Fixture.connections == 1, "the second turn must reuse the first one's connection"

        for size in (WIRE_LIMIT, WIRE_LIMIT + 1):
            Fixture.requests = 0
            Fixture.wire_size = size
            result = subprocess.run([sys.argv[1], "llama", "fixture", "sky?"], env=env,
                                    timeout=15, capture_output=True, text=True)
            assert Fixture.requests == 1, "receiving a large response must never repeat a request"
            if size == WIRE_LIMIT:
                assert result.returncode == 0 and result.stdout == "blue 🦀\n", result.stderr
            else:
                assert result.returncode != 0 and not result.stdout
                assert "model request failed" in result.stderr, result.stderr
    finally:
        server.shutdown()
        thread.join()
    print("Passed Chat Completions, Responses and llama.cpp loopback fixtures")
