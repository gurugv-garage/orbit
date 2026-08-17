"""Local OpenAI-compatible shim -> Google's OpenAI-compat endpoint (DIRECT, no OpenRouter).

Needed because pi's catalog stops at gemini-3.5-flash, so `google/gemini-3.7-flash`
throws `unknown brainModel`. Routing through resolveModel's openai-compatible path
reaches Google directly; this shim adds the paid-account auth and pins
reasoning_effort (pi cannot send it: resolveModel hardcodes reasoning:false).

Also records per-call token usage, including Gemini's HIDDEN thinking tokens
(total - prompt - completion), which the bench itself does not capture.
"""
import json, os, sys, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = os.environ["GEMINI_PAID_KEY"]
MODEL = os.environ.get("SHIM_MODEL", "gemini-3.7-flash")
EFFORT = os.environ.get("SHIM_EFFORT", "low")
UP = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
SP = os.path.dirname(os.path.abspath(__file__))
LOG = open(os.path.join(SP, f"shim_usage_{MODEL}.jsonl"), "a")

#: tool_call id -> thought_signature, harvested from responses on the way out.
SIGS: dict = {}


def harvest(sse_or_json: bytes, streaming: bool) -> None:
    """Record tool_call id -> thought_signature from an upstream response."""
    def take(tcs, idx_ids):
        for tc in tcs or []:
            i = tc.get("index", 0)
            if tc.get("id"):
                idx_ids[i] = tc["id"]
            sig = ((tc.get("extra_content") or {}).get("google") or {}).get("thought_signature")
            if sig and idx_ids.get(i):
                SIGS[idx_ids[i]] = sig
    try:
        if streaming:
            idx_ids: dict = {}
            for line in sse_or_json.split(b"\n"):
                if not line.startswith(b"data: "):
                    continue
                payload = line[6:].strip()
                if payload in (b"[DONE]", b""):
                    continue
                ch = (json.loads(payload).get("choices") or [{}])[0]
                take((ch.get("delta") or {}).get("tool_calls"), idx_ids)
        else:
            ch = (json.loads(sse_or_json).get("choices") or [{}])[0]
            take((ch.get("message") or {}).get("tool_calls"), {})
    except Exception:
        pass


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(n) or b"{}")
        # Google's OpenAI-compat endpoint hard-400s on OpenAI-only fields that pi
        # sends (e.g. `store`), so forward only what it accepts.
        ALLOWED = {"model", "messages", "tools", "tool_choice", "max_tokens",
                   "max_completion_tokens", "temperature", "top_p", "stream",
                   "stream_options", "reasoning_effort", "stop", "n", "seed",
                   "presence_penalty", "frequency_penalty", "response_format"}
        dropped = sorted(set(body) - ALLOWED)
        body = {k: v for k, v in body.items() if k in ALLOWED}
        if dropped:
            print(json.dumps({"dropped_fields": dropped}), file=LOG, flush=True)
        body["model"] = MODEL                 # ignore whatever id pi passes
        # Gemini 3.x thinking models return a thought_signature on every tool call
        # and REQUIRE it echoed back when the conversation continues with the tool
        # result ("Function call is missing a thought_signature"). pi's transport
        # drops extra_content, so re-attach it from what we saw on the way out.
        reattached = 0
        for m in body.get("messages") or []:
            if m.get("role") != "assistant":
                continue
            for tc in (m.get("tool_calls") or []):
                sig = SIGS.get(tc.get("id"))
                if sig and "extra_content" not in tc:
                    tc["extra_content"] = {"google": {"thought_signature": sig}}
                    reattached += 1
        if reattached:
            print(json.dumps({"reattached_signatures": reattached}), file=LOG, flush=True)
        if EFFORT != "default":
            body["reasoning_effort"] = EFFORT
        streaming = bool(body.get("stream"))
        req = urllib.request.Request(UP, json.dumps(body).encode(),
                                     {"Content-Type": "application/json",
                                      "Authorization": f"Bearer {KEY}"})
        try:
            up = urllib.request.urlopen(req, timeout=600)
        except urllib.error.HTTPError as e:
            payload = e.read()
            print(json.dumps({"upstream_error": e.code, "body": payload.decode()[:300]}),
                  file=LOG, flush=True)
            self.send_response(e.code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        ctype = up.headers.get("Content-Type", "application/json")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        if streaming or "event-stream" in ctype:
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            buf = b""
            while True:
                chunk = up.read1(8192)
                if not chunk:
                    break
                buf += chunk
                self.wfile.write(b"%X\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            harvest(buf, True)
            for line in buf.split(b"\n"):          # scrape usage out of the SSE tail
                if b'"usage"' in line and line.startswith(b"data: "):
                    try:
                        u = json.loads(line[6:]).get("usage") or {}
                        if u.get("total_tokens"):
                            print(json.dumps({"prompt": u.get("prompt_tokens"),
                                              "completion": u.get("completion_tokens"),
                                              "total": u.get("total_tokens"),
                                              "thinking": u.get("total_tokens", 0)
                                              - u.get("prompt_tokens", 0)
                                              - u.get("completion_tokens", 0)}),
                                  file=LOG, flush=True)
                    except Exception:
                        pass
        else:
            payload = up.read()
            harvest(payload, False)
            try:
                u = json.loads(payload).get("usage") or {}
                print(json.dumps({"prompt": u.get("prompt_tokens"),
                                  "completion": u.get("completion_tokens"),
                                  "total": u.get("total_tokens"),
                                  "thinking": u.get("total_tokens", 0)
                                  - u.get("prompt_tokens", 0) - u.get("completion_tokens", 0)}),
                      file=LOG, flush=True)
            except Exception:
                pass
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    def do_GET(self):
        payload = json.dumps({"data": [{"id": MODEL, "object": "model"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8133
print(f"shim :{port} -> Google OpenAI-compat, model={MODEL}, reasoning_effort={EFFORT}", flush=True)
ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
