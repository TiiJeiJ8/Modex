import argparse
import hmac
import json
import secrets
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse


ROOT = Path(__file__).resolve().parent
WEB_ROOT = ROOT / "web"
MAX_BODY_BYTES = 64 * 1024
MAX_HISTORY_MESSAGES = 20
MAX_MESSAGE_CHARS = 12_000


def build_prompt(messages, prompt):
    history = messages[-MAX_HISTORY_MESSAGES:]
    sections = [
        f"{message['role'].capitalize()}:\n{message['content']}"
        for message in history
    ]
    sections.append(f"User:\n{prompt}")
    return "\n\n".join(sections)


def build_codex_command(workspace, executable="codex"):
    return [
        executable,
        "exec",
        "--json",
        "--sandbox",
        "workspace-write",
        "--cd",
        str(workspace),
        "--",
        "-",
    ]


def extract_response(output):
    responses = []
    for line in output.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        item = event.get("item", {})
        if item.get("type") == "agent_message" and isinstance(item.get("text"), str):
            responses.append(item["text"])
    if not responses:
        raise ValueError("Codex did not return a response.")
    return "\n".join(responses)


def run_codex(workspace, prompt):
    result = subprocess.run(
        build_codex_command(workspace),
        cwd=workspace,
        input=prompt,
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )
    if result.returncode:
        detail = result.stderr.strip()[-2000:] or "Codex exited with an error."
        raise RuntimeError(detail)
    return extract_response(result.stdout)


def create_server(host, port, workspace, token):
    class Handler(BaseHTTPRequestHandler):
        def send_json(self, status, payload):
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            asset = {
                "/": ("index.html", "text/html; charset=utf-8"),
                "/app.css": ("app.css", "text/css; charset=utf-8"),
                "/app.js": ("app.js", "text/javascript; charset=utf-8"),
            }.get(urlparse(self.path).path)
            if asset is None:
                self.send_error(404)
                return
            filename, content_type = asset
            body = (WEB_ROOT / filename).read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; connect-src 'self'; style-src 'self'; "
                "script-src 'self'; object-src 'none'; base-uri 'none'; "
                "frame-ancestors 'none'",
            )
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if urlparse(self.path).path != "/api/chat":
                self.send_error(404)
                return
            authorization = self.headers.get("Authorization", "")
            supplied_token = authorization.removeprefix("Bearer ")
            if not authorization.startswith("Bearer ") or not hmac.compare_digest(
                supplied_token, token
            ):
                self.send_json(401, {"error": "Invalid access token."})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self.send_json(400, {"error": "Invalid request length."})
                return
            if length <= 0 or length > MAX_BODY_BYTES:
                self.send_json(413, {"error": "Request is empty or too large."})
                return
            try:
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise ValueError
                prompt = data["prompt"]
                messages = data.get("messages", [])
                if (
                    not isinstance(prompt, str)
                    or not prompt.strip()
                    or len(prompt) > MAX_MESSAGE_CHARS
                    or not isinstance(messages, list)
                    or len(messages) > MAX_HISTORY_MESSAGES
                    or any(
                        not isinstance(message, dict)
                        or message.get("role") not in ("user", "assistant")
                        or not isinstance(message.get("content"), str)
                        or len(message["content"]) > MAX_MESSAGE_CHARS
                        for message in messages
                    )
                ):
                    raise ValueError
                full_prompt = build_prompt(messages, prompt)
            except (UnicodeDecodeError, json.JSONDecodeError, KeyError, ValueError):
                self.send_json(400, {"error": "Invalid chat request."})
                return
            try:
                response = run_codex(workspace, full_prompt)
                self.send_json(200, {"response": response})
            except (OSError, RuntimeError, subprocess.TimeoutExpired, ValueError) as error:
                self.send_json(502, {"error": str(error)[:2000]})

        def log_message(self, format_string, *args):
            pass

    return ThreadingHTTPServer((host, port), Handler)


def main():
    parser = argparse.ArgumentParser(description="Serve a mobile Codex web interface.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--workspace", type=Path, default=Path.cwd())
    args = parser.parse_args()

    workspace = args.workspace.expanduser().resolve()
    if not workspace.is_dir():
        parser.error(f"Workspace is not a directory: {workspace}")
    token = secrets.token_urlsafe(32)
    server = create_server(args.host, args.port, workspace, token)
    print(f"Modex is serving {workspace} at http://{args.host}:{server.server_port}")
    print(f"Access token: {token}")
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        print("Anyone with this token can run Codex in the selected workspace.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Modex.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
