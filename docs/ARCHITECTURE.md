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
- `web/app.ts` coordinates the interface and active chat. `web/transport.ts` owns WebSocket requests, deadlines, replies and event routing; `web/session-state.ts` applies snapshots, deltas, history pages, access revisions and recovery views. `web/transcript.ts` and `web/markup.ts` render messages. `web/progress.ts` updates progress summaries from public events. Copy and edit operations use the original text.
- `build/src/session.rs` routes actions by device and chat. `build/src/decisions.rs` persists question history. `web/timeline.ts` groups historical and live progress by turn.
- The production frontend in `web/` uses strict TypeScript with `allowJs: false`. Four configurations check DOM modules, classic scripts, the font Worker and the Service Worker. `tsc` checks types with `noEmit`, and runtime imports use `.js`.
- `build/assets.mjs` transforms reachable TypeScript files individually with esbuild and follows emitted JavaScript dependencies to generate the static manifest and offline cache version. Rust packages the emitted resource tree in Cargo `OUT_DIR`. The Node reference host uses the same `compileAssets()` bytes through `tests/runtime.mjs`. The cache version covers runtime content and the shell route list. `web/sw.ts` caches the application interface and QR scanner. When adding static assets, check the host routes, packaging manifest, and offline cache together.

## Frontend contracts and state

`web/host.ts` defines the Host V1 actions, correlated request and result types, and event payloads. The transport narrows incoming envelopes and preserves missing values separately from explicit `null`. Cache records and edit-recovery views are validated again where they cross external or persisted boundaries.

`web/transport.ts` scopes pending requests to their WebSocket, so an old close event or timeout cannot complete a request on a replacement connection that reuses an operation ID. `web/session-state.ts` merges snapshots and deltas, discards stale history replies, compares access revisions and validates recovery snapshots. The Rust host remains authoritative for device ownership, attachments, authorization and operation receipts.

The asset compiler is shared by the Rust build and the Node reference host. Browser modules, classic scripts, the font Worker and the Service Worker use separate TypeScript environments; type declarations are excluded from delivered assets.

## Updates

The native panel requests checks, downloads, or installation from the host. The host retrieves stable release metadata from a fixed repository and verifies the version, filename, source, size, and SHA-256 digest. It stages the update beside the running executable. A background installer waits for the launcher to exit, checks the original file and downloaded digest again, backs up the executable, and replaces it. A manual restart reuses the original launch arguments. If the new process fails to start, the installer attempts to restore the backup. See [Build and release](BUILD.md).
