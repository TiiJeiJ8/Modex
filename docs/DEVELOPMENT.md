# Development setup

**English** · [简体中文](DEVELOPMENT_CN.md) · [Documentation](../README.md#documentation)

Running from source requires Node.js 22.16 or later and the Codex CLI. The default LAN mode uses OpenSSL to issue HTTPS certificates and shares a local certificate authority with the Windows executable under the same user account. The locally tested versions were Node.js 22.20.0 and Codex CLI 0.179.0.

## Start the host

Open PowerShell in the repository root and run `npm ci` the first time. Use `npm start -- --auto-shared` to start the shared service and host together. Add `--ui` to open the chat interface. To run the processes separately, use `npm run shared` and `npm start` in separate terminals. Run `npm run desktop` in another terminal to connect Codex Desktop to the shared service.

To select an adapter and add a project, substitute your own address and project path in this command.

```powershell
npm start -- --auto-shared --lan 192.168.1.23 --project "D:\work\example"
```

For a local-only debugging session, bind to the loopback address.

```powershell
npm start -- --auto-shared --lan 127.0.0.1 --ui
```

## Where to make changes

| Area | Starting points |
| --- | --- |
| Startup, networking, and pairing | `src/host.mjs`, `src/network.mjs`, `src/control.mjs` |
| Chat sync, tool events, and summaries | `src/sessions.mjs`, `src/activity.mjs`, `web/progress.js` |
| Layout, language, and appearance | `web/index.html`, `web/style.css`, `web/interface.css`, `web/i18n.js`, `web/en.js` |
| Software updates | `src/updates.mjs`, `src/install-update.mjs`, `web/updater.js` |
| Windows launcher and resources | `build/src/`, `build/build.rs`, `build/windows.ps1` |

## Check your changes

Restart the host after source changes. When updating offline assets, bump the cache version in `web/sw.js` and check refresh, offline startup, and upgrades from an older page. Use the Chinese interface text as the key and add the matching English translation to the dictionary.

Run `npm test`. For desktop changes, also run `npm run build:exe`. See [Testing](TESTING.md) and [Contributing](../CONTRIBUTING.md).
