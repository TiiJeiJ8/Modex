# Development setup

**English** · [简体中文](DEVELOPMENT_CN.md) · [Documentation](../README.md#documentation)

Install Rust, Visual Studio C++ build tools, Node.js 22.16+ for the frontend build and tests, and the Codex CLI.

## Start the host

Run `npm ci` once after checkout. Use `npm start` to compile and launch the Rust console. For the desktop window, run `npm run build:exe` and open `.\dist\Modex.exe`.

To select an adapter and add a project, substitute your own address and project path in this command.

```powershell
npm start -- --lan 192.168.1.23 --project "D:\work\example"
```

For a local-only debugging session, bind to the loopback address.

```powershell
npm start -- --lan 127.0.0.1
```

For a Windows console build without the embedded desktop window, run `cargo run --locked --manifest-path build/Cargo.toml --no-default-features -- --lan 127.0.0.1`. This build omits Wry and WebView2. Press `m` then Enter to open the workspace in your browser, or `q` then Enter to quit.

## Where to make changes

The Windows application lives in `build/src/`. The browser and WebView2 load the same `web/` interface. The JavaScript helpers in `src/` support the optional `npm run shared` and `npm run desktop` commands. The older Node host in `tests/reference/` is a regression baseline. The Windows package contains the Rust host and the compiled asset manifest.

| Area | Starting points |
| --- | --- |
| Startup, networking, and pairing | `build/src/host.rs`, `build/src/network.rs`, `build/src/devices.rs` |
| Chat sync, tool events, and summaries | `build/src/native.rs`, `build/src/views.rs`, `web/progress.ts` |
| Layout, language, and appearance | `web/index.html`, `web/style.css`, `web/interface.css`, `web/i18n.ts`, `web/en.ts` |
| Software updates | `build/src/updates.rs`, `build/src/platform/windows/installer.rs`, `web/updater.ts` |
| Windows window and tray | `build/src/platform/windows/panel.rs` (default `desktop` feature) |
| Platform paths, process launch and instance control | `build/src/platform/windows/` |
| Web assets and packaging | `build/assets.mjs`, `build/build.rs`, `build/windows.ps1` |
| Release selection, versions and notes | `build/release.mjs`, `docs/releases/` |

The production frontend in `web/` uses strict TypeScript with `allowJs: false`. Keep `.js` in runtime imports, HTML script URLs and Worker URLs. TypeScript resolves these imports to the corresponding `.ts` source, and `build/assets.mjs` emits the runtime JavaScript. Use `import type` for dependencies used only by the checker.

| Environment | Configuration and source |
| --- | --- |
| DOM modules | `tsconfig.web.json`, browser modules and `tests/types/` |
| Classic DOM scripts | `tsconfig.classic.json`, `startup.ts`, `collections.ts`, `diagram.ts` |
| Module Worker | `tsconfig.worker.json`, `font-metadata.ts` and Worker vendor declarations, using `WebWorker` types |
| Service Worker | `tsconfig.sw.json`, `sw.ts`, using `WebWorker` types |

`npm run typecheck` checks all four environments with `tsc` and `noEmit`. The configurations also enable `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `noFallthroughCasesInSwitch` and `noUnusedLocals`. esbuild transforms each reachable file during resource compilation. Its Chrome 90 and Safari 15 output targets work with the runtime capability checks and fallbacks in `web/compat.ts`.

`web/app.ts` coordinates UI state. `web/transport.ts` owns per-connection request IDs, deadlines, replies and event routing. `web/session-state.ts` handles transcript updates, history paging, access revisions and recovery views. `tests/frontend-coverage.test.mjs` checks that every owned frontend source belongs to a strict production program and every runtime module is reachable from the packaged entries.

## Check your changes

Rebuild and restart the host after changes. The asset scanner generates the offline cache name from the bundled files. Check refresh, offline startup and upgrades from an older page. Use the Chinese interface text as the key and add the matching English translation to the dictionary.

Run `npm run typecheck`, `npm test` and the native tests, including the browser suite against the rebuilt executable. `npm run verify` runs the checks shared by CI and the release workflow. The testing guide includes the command to enable isolated native WebView2 tests. See [Testing](TESTING.md) and [Contributing](../CONTRIBUTING.md).
