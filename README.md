# Modex

Use Codex from a phone or another computer on your local network. Modex runs a
small web server on the computer that has your project and Codex CLI installed;
it is not a port of Codex.

## Run

1. Install and sign in to the [Codex CLI](https://github.com/openai/codex) on
   the computer that has the project.
2. From this repository, start Modex and point it at the project directory:

   ```sh
   python3 server.py --host 0.0.0.0 --workspace /path/to/your/project
   ```

3. Open `http://<computer-LAN-IP>:8765` on a device on the same trusted network.
   Enter the access token printed in the terminal.

By default, the server listens only on `127.0.0.1`; use `--host 0.0.0.0` to
allow connections from your LAN. The generated token is required for every chat
request. Anyone with that token can ask Codex to read and edit files in the
selected workspace, so share it only with trusted devices and stop the server
when you are done. The LAN connection uses HTTP, so only use it on a trusted
network; Modex does not configure your router or expose the server to the
public internet.

Each message starts a Codex CLI run, with recent chat messages included as
context. Codex runs with the `workspace-write` sandbox.
