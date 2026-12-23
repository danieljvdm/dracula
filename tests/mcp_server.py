"""Local MCP fixture for agent.mcp. Uses no client credentials."""
import json
import sys


def reply(request, result):
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)


for line in sys.stdin:
    req = json.loads(line)
    method = req["method"]
    if method == "initialize":
        assert req["params"]["clientInfo"]["name"] == "dracula"
        reply(req, {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                    "serverInfo": {"name": "fixture", "version": "1"}})
    elif method == "tools/list":
        reply(req, {"tools": [{"name": "echo", "description": "Echo a string",
                              "inputSchema": {"type": "object", "required": ["text"],
                                              "properties": {"text": {"type": "string"}}}}]})
    elif method == "tools/call":
        assert req["params"]["name"] == "echo"
        reply(req, {"content": [{"type": "text", "text": req["params"]["arguments"]["text"]}]})
    else:
        assert method == "notifications/initialized"
