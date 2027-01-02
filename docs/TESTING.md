# Testing

**English** · [简体中文](TESTING_CN.md) · [Documentation](../README.md#documentation)

Run `npm run verify` from the repository root on Windows for the checks shared by CI and the release draft workflow. Both workflows use Node.js 22.20.0. The command reinstalls locked dependencies, runs strict frontend TypeScript checks, checks JavaScript syntax and Rust code, runs the tests, rebuilds `dist/Modex.exe` and tests it in the browser. Local runs cache dependencies in `build/target/npm-cache`.

Browser tests use an installed Chrome or Edge. `npm test` runs JavaScript unit tests and browser tests against the Node reference host. With `MODEX_TEST_BACKEND=rust`, the browser suite launches `build/target/release/modex.exe` and includes Rust-specific cases. Screenshots and accessibility snapshots go to `build/target/playwright/reference/` and `build/target/playwright/rust/` respectively.

`tests/platform.test.mjs` checks the Rust business logic for Windows API and path dependencies. `npm run verify` also checks the console dependency tree and runs Clippy, unit tests and browser tests for both builds. `MODEX_TEST_BACKEND=rust-console` starts `build/target/debug/modex.exe` directly and writes screenshots to `build/target/playwright/rust-console/`.

`npm run typecheck` runs `tsc` with `noEmit` for DOM modules, classic scripts, the font Worker and the Service Worker. All production frontend sources use strict TypeScript with `allowJs: false`. `npm run verify` runs this check immediately after `npm ci`.

Node tests that load frontend modules use `tests/runtime.mjs`. `runtimeModule('storage.js')` prepares a complete ESM tree under `build/target/test-runtime/node-*` and returns a module URL for dynamic import. `runtimeAssets()` exposes the same compiled asset bytes to the Node reference host. Each Node process reuses its prepared tree and schedules cleanup on exit. Individual tests prepare their own runtime from a fresh output directory.

`tests/frontend-coverage.test.mjs` checks that every owned source belongs to one of the four strict programs, rejects temporary type suppressions and verifies that every runtime module is reachable in the packaged asset graph. `tests/types/host.ts` contains accepted calls and intentional compile errors. `tests/protocol.test.mjs` checks source call sites and browser events against the frozen 48 actions and 13 events, and compares Rust-emitted event names with the schema. `tests/frontend-session.test.mjs` covers reconnect races, reused operation IDs, deadlines, malformed envelopes, stale pagination, snapshot replacement and access revisions.

For an executable upgrade, set `MODEX_TEST_BASELINE_EXE` to a separately built earlier executable with a Rust backend selected. The upgrade test reuses an isolated origin and browser profile, replaces old shell caches, preserves a draft, opens offline and reconnects. Without that executable the upgrade case is explicitly skipped.

```powershell
node --test tests/drafts.test.mjs
node --test tests/timeline.test.mjs
node --test tests/assets.test.mjs
```

## Individual checks

```powershell
npm ci
npm run typecheck
npm test
cargo fmt --manifest-path build/Cargo.toml -- --check
cargo clippy --locked --manifest-path build/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path build/Cargo.toml
cargo clippy --locked --manifest-path build/Cargo.toml --no-default-features --all-targets -- -D warnings
cargo test --locked --manifest-path build/Cargo.toml --no-default-features
cargo build --locked --manifest-path build/Cargo.toml --no-default-features
$env:MODEX_TEST_BACKEND = "rust-console"
node --test tests/browser.test.mjs
npm run build:exe
$env:MODEX_TEST_BACKEND = "rust"
node --test tests/browser.test.mjs
Remove-Item Env:MODEX_TEST_BACKEND
```

## Native desktop checks

On Windows with WebView2 installed, build the candidate with `npm run build:exe`, then set `MODEX_TEST_DESKTOP_EXE` to enable `tests/desktop.test.mjs`. The test creates a temporary workspace, configuration and user data directories, selects an independent loopback port, and starts a mock shared service. It checks the WebView2 data path, settings, window controls and tray recovery, then stops its test process.

```powershell
$desktopExecutable = (Resolve-Path .\dist\Modex.exe).Path
$previousDesktopExecutable = $env:MODEX_TEST_DESKTOP_EXE
try {
    $env:MODEX_TEST_DESKTOP_EXE = $desktopExecutable
    node --test tests/desktop.test.mjs
} finally {
    $env:MODEX_TEST_DESKTOP_EXE = $previousDesktopExecutable
}
```

The test writes `build/target/desktop-runtime.json` and, on success, `build/target/desktop-validation.json`. A panel automation failure writes `build/target/desktop-failure.json`. Record the native desktop result alongside the browser results.

## Regression checks

| Scenario | Steps and expected results |
| --- | --- |
| First and repeat launches | Start the executable, minimize it to the tray, then launch it again. The original window reopens and the existing connection stays active. |
| Port conflicts | Occupy the default shared port with an ordinary HTTP service. Check that Modex selects another port. Explicitly requesting the occupied port should report the conflict. |
| Mobile pairing | Exercise the QR code, single-use pairing code, revocation, restart, and authorization expiry. Switch networks and open the stable address from the home screen. |
| Chat sync | In Codex, stop a turn, edit the prompt, and resend it. Check the new text, subsequent progress summaries, and completion status on mobile. |
| Markdown | Send line breaks, lists, paths, backslashes, code blocks, and HTML characters. Check the rendered text and compare the copied and edited text with the original. |
| Controls and menus | Click descriptions and blank areas in Settings. Values should stay the same. Test the controls and keyboard, then long-press a project. Start scrolling during a second long press to cancel it. |
| Localized updates | Use notes with both language sections and switch languages. Verify the current version, download, integrity failure, install on quit, and manual restart. |
| Offline startup | Pair, disconnect the network, and open the home screen shortcut. Check automatic reconnection when the network returns. |

For changes to permissions, file access, or updates, verify access in both a paired browser and the native window. Record the operating system, browser, Codex version, and devices you actually tested. Redact QR codes, addresses, and chat text in shared screenshots.
