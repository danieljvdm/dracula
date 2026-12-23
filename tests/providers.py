"""Loopback HTTP fixtures. Never read a real credential or call a hosted model."""
import http.server
import json
import os
import subprocess
import sys
import threading


class Fixture(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        assert body["stream"] and not body["store"]
        assert body["model"] == "fixture"
        assert "test-token" not in json.dumps(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def event(value):
            self.wfile.write(("data: " + json.dumps(value) + "\r\n\r\n").encode())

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
            self.wfile.write(b"data: [DONE]\r\n\r\n")


with http.server.HTTPServer(("127.0.0.1", 0), Fixture) as server:
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    env = {"PATH": os.environ["PATH"], "OPENAI_API_KEY": "test-token",
           "AGENT_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1"}
    try:
        for api in ["chat", "responses", "llama"]:
            output = subprocess.check_output([sys.argv[1], api, "fixture", "sky?"],
                                             env=env, timeout=10, text=True)
            assert output == "blue 🦀\n", output
    finally:
        server.shutdown()
        thread.join()
    print("Passed Chat Completions, Responses and llama.cpp loopback fixtures")
