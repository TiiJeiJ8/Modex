# Architecture

**English** · [简体中文](ARCHITECTURE_CN.md) · [Documentation](../README.md#documentation)

```mermaid
flowchart LR
  W[Windows launcher] -->|Startup and shutdown| H[Rust host]
  V[WebView2 window] -->|Loopback HTTP| H
  M[Mobile browser and PWA] -->|HTTPS and WSS| H
  H -->|WebSocket| S[Shared Codex service]
  H -->|Local proxy| C[CLI service]
  H -->|Release metadata and downloads| R[GitHub Releases]
  H -->|Verified executable| U[Installer on exit]
```

## Startup and shutdown

- `build/build.rs` packages the frontend and license notices. `build/src/main.rs` starts the Tokio host thread and WebView2 window. The tray can suspend the view while sessions continue running.
- `build/src/host.rs` manages control channels by user, role, and port. Launching a second time requests that the existing window come to the foreground. The host checks the shared service through an initialization handshake. If another service occupies the default port, the host selects a free port and updates the chat connection address.
- `build/src/rpc.rs` starts Codex child processes. On shutdown the host closes sessions and listeners, stops advertising on the network, and terminates its own child processes.

## Devices and trust boundaries

`build/src/host.rs` handles HTTP routes, WebSocket messages, pairing, and device authorization. The local window uses a loopback address and a short-lived startup link. Remote devices pair with a single-use credential. The host checks the origin, device, and permissions for each action. Managing updates requires the native window. Running terminal commands and creating projects require a local connection.

The host uses HTTPS on the LAN and advertises a stable host ID over mDNS. The phone relies on the system resolver to find the stable name and checks the host ID through the health endpoint. When the network changes, the host refreshes its addresses, certificate, and advertisements. Persistent authorizations are scoped to the host and port. Devices must pair again after expiry or revocation.

## Chats and the web interface

- `build/src/rpc.rs` initializes the Codex protocol, matches requests and responses, and handles timeouts and disconnects. `build/src/native.rs` merges historical turns with live events. `build/src/catalog.rs` supplies the project and chat lists.
- `build/src/uploads.rs` and `build/src/views.rs` handle attachments and chat resources. `build/src/monitor.rs` tracks task changes and manages notifications for paired devices.
- `web/app.js` manages the connection and active chat. `web/transcript.js` and `web/markup.js` render messages. `web/progress.js` updates progress summaries from public events. Copy and edit operations use the original text.
- `build/src/session.rs` routes actions by device and chat. `build/src/decisions.rs` persists question history. `web/timeline.js` groups historical and live progress by turn.
- `build/assets.mjs` follows frontend dependencies to generate the static manifest and offline cache version. `web/sw.js` caches the application interface and QR scanner. When adding static assets, check the host routes, packaging manifest, and offline cache together.

## Updates

The native panel requests checks, downloads, or installation from the host. The host retrieves stable release metadata from a fixed repository and verifies the version, filename, source, size, and SHA-256 digest. It stages the update beside the running executable. A background installer waits for the launcher to exit, checks the original file and downloaded digest again, backs up the executable, and replaces it. A manual restart reuses the original launch arguments. If the new process fails to start, the installer attempts to restore the backup. See [Build and release](BUILD.md).
