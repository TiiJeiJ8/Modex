import json
import subprocess
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

from server import (
    build_codex_command,
    build_prompt,
    create_server,
    extract_response,
    run_codex,
)


class ServerTests(unittest.TestCase):
    def test_build_prompt_includes_recent_history_and_current_request(self):
        prompt = build_prompt([{"role": "user", "content": "Earlier"}], "Now")
        self.assertEqual(prompt, "User:\nEarlier\n\nUser:\nNow")

    def test_codex_command_is_scoped_to_workspace_write(self):
        command = build_codex_command(Path("/projects/demo"))
        self.assertEqual(command[0:6], [
            "codex", "exec", "--json", "--sandbox", "workspace-write", "--cd"
        ])
        self.assertIn("/projects/demo", command)
        self.assertEqual(command[-2:], ["--", "-"])
        self.assertNotIn("do the task", command)

    def test_codex_prompt_is_passed_through_standard_input(self):
        with patch(
            "server.subprocess.run",
            return_value=subprocess.CompletedProcess(
                [], 0, '{"item":{"type":"agent_message","text":"ok"}}', ""
            ),
        ) as run:
            self.assertEqual(run_codex(Path("/projects/demo"), "do the task"), "ok")
        self.assertEqual(run.call_args.kwargs["input"], "do the task")
        self.assertNotIn("do the task", run.call_args.args[0])

    def test_extract_response_reads_agent_message_events(self):
        output = json.dumps({
            "type": "item.completed",
            "item": {"type": "agent_message", "text": "Done"},
        })
        self.assertEqual(extract_response(output), "Done")

    def test_chat_requires_token_and_calls_codex_for_authenticated_request(self):
        token = "test-token"
        server = create_server("127.0.0.1", 0, Path.cwd(), token)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/api/chat"
        body = json.dumps({"messages": [], "prompt": "Hello"}).encode()

        with patch("server.run_codex", return_value="Hi") as codex:
            request = Request(url, data=body, headers={"Content-Type": "application/json"})
            with self.assertRaises(HTTPError) as error:
                urlopen(request)
            self.assertEqual(error.exception.code, 401)
            codex.assert_not_called()

            request = Request(
                url,
                data=b"[]",
                headers={
                    "Authorization": "Be" + "arer " + token,
                    "Content-Type": "application/json",
                },
            )
            with self.assertRaises(HTTPError) as error:
                urlopen(request)
            self.assertEqual(error.exception.code, 400)
            codex.assert_not_called()

            request = Request(
                url,
                data=body,
                headers={
                    "Authorization": "Be" + "arer " + token,
                    "Content-Type": "application/json",
                },
            )
            with urlopen(request) as response:
                self.assertEqual(json.loads(response.read()), {"response": "Hi"})
            codex.assert_called_once()

    def test_web_assets_are_served(self):
        server = create_server("127.0.0.1", 0, Path.cwd(), "test-token")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)

        for path, content_type in (
            ("/", "text/html"),
            ("/app.css", "text/css"),
            ("/app.js", "text/javascript"),
        ):
            with urlopen(f"http://127.0.0.1:{server.server_port}{path}") as response:
                self.assertIn(content_type, response.headers["Content-Type"])
                self.assertGreater(int(response.headers["Content-Length"]), 0)


if __name__ == "__main__":
    unittest.main()
