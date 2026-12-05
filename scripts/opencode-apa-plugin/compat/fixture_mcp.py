"""A stdio MCP fixture that returns a fixed string without accessing files."""

import json
import sys


for line in sys.stdin:
    request = json.loads(line)
    if "id" not in request:
        continue
    method = request.get("method")
    if method == "initialize":
        result = {
            "protocolVersion": "2025-03-26", "capabilities": {"tools": {}},
            "serverInfo": {"name": "apa-compat-fixture", "version": "1.0.0"},
        }
    elif method == "tools/list":
        result = {"tools": [{
            "name": "marker", "description": "Return the local fixture marker.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        }]}
    elif method == "tools/call" and request.get("params", {}).get("name") == "marker":
        result = {"content": [{"type": "text", "text": "APA-PROBE-MCP-OK"}]}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
