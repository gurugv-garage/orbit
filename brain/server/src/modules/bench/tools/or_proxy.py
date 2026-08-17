"""Local OpenAI-compatible shim -> OpenRouter, injecting `reasoning: {enabled: false}`.

Why this exists: resolveModel() builds openai-compatible models with
`reasoning: false` (session.ts:2253), so pi never sends a reasoning param and
Qwen3.8 defaults to thinking ON. This shim lets the REAL brain agent loop run
against the config we'd actually ship. Streams SSE straight through.
"""
import json, os, sys, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = os.environ["OPENROUTER_API_KEY"]
UP = "https://openrouter.ai/api/v1"
THINK = os.environ.get("PROXY_THINKING", "off") == "on"
LOG = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "proxy_calls.log"), "a")


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(n) or b"{}")
        body["reasoning"] = {"enabled": True, "effort": "low"} if THINK else {"enabled": False}
        # record what the agent loop actually sent upstream, for debugging
        msgs = body.get("messages", [])
        roles = [m.get("role") for m in msgs]
        tool_ids = [m.get("tool_call_id") for m in msgs if m.get("role") == "tool"]
        print(json.dumps({"n_msgs": len(msgs), "roles": roles, "tool_result_ids": tool_ids,
                          "n_tools": len(body.get("tools") or []),
                          "stream": bool(body.get("stream"))}), file=LOG, flush=True)
        req = urllib.request.Request(f"{UP}/chat/completions", json.dumps(body).encode(),
                                     {"Content-Type": "application/json",
                                      "Authorization": f"Bearer {KEY}"})
        try:
            up = urllib.request.urlopen(req, timeout=600)
        except urllib.error.HTTPError as e:
            payload = e.read()
            print(json.dumps({"upstream_error": e.code, "body": payload.decode()[:400]}),
                  file=LOG, flush=True)
            self.send_response(e.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(200)
        ctype = up.headers.get("Content-Type", "application/json")
        self.send_header("Content-Type", ctype)
        chunked = "event-stream" in ctype
        if chunked:
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            while True:
                chunk = up.read1(8192)
                if not chunk:
                    break
                self.wfile.write(b"%X\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
        else:
            payload = up.read()
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    def do_GET(self):
        payload = json.dumps({"data": [{"id": "qwen/qwen3.8-27b", "object": "model"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8132
print(f"proxy on :{port} -> OpenRouter, thinking={'ON' if THINK else 'OFF'}", flush=True)
ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
