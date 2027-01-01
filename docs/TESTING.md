# Testing

**English** · [简体中文](TESTING_CN.md) · [Documentation](../README.md#documentation)

Run `npm run verify` from the repository root on Windows for the checks shared by CI and the release draft workflow. Both workflows use Node.js 22.20.0. The command reinstalls locked dependencies, checks JavaScript syntax and Rust code, runs the tests, rebuilds `dist/Modex.exe` and tests it in the browser. Local runs cache dependencies in `build/target/npm-cache`.

Browser tests use an installed Chrome or Edge. `npm test` runs JavaScript unit tests and browser tests against the Node reference host. With `MODEX_TEST_BACKEND=rust`, the browser suite launches `build/target/release/modex.exe` and includes Rust-specific cases. Screenshots and accessibility snapshots go to `build/target/playwright/reference/` and `build/target/playwright/rust/` respectively.

`tests/platform.test.mjs` checks the Rust business logic for Windows API and path dependencies. `npm run verify` also checks the console dependency tree and runs Clippy, unit tests and browser tests for both builds. `MODEX_TEST_BACKEND=rust-console` starts `build/target/debug/modex.exe` directly and writes screenshots to `build/target/playwright/rust-console/`.

## Individual checks

```powershell
npm ci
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
