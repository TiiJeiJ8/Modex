# Configuration

**English** · [简体中文](CONFIGURATION_CN.md) · [Documentation](../README.md#documentation)

## Network and launch options

Run `.\Modex.exe --console` in PowerShell to see the active addresses and certificate fingerprint. When running from source, put host options after `npm start --`.

| Option | Effect |
| --- | --- |
| `--lan <IPv4>` | Bind to a local adapter. The default listens on all adapters. Use `127.0.0.1` for local access only. |
| `--port <port>` | Set the web port, which defaults to 4521. With a LAN certificate, the local window tries the web port plus two, then a free port. |
| `--hostname <name>` | Use a custom LAN name that resolves to this host and matches the certificate. |
| `--cert <path> --key <path>` | Supply a PEM certificate chain and its private key together. |
| `--project <directory>` | Add an existing project directory. Repeat for multiple projects. |
| `--ui` | Open the chat interface directly. |
| `--console` | Run the Windows executable in a console. |
| `--auto-shared` | Start or join the shared Codex service when running from source. The executable enables this automatically. |
| `--shared-port <port>` | Set the loopback port for Codex. The default is 4522. An explicit value requires that exact port. |
| `--shared-only` | Connect only to the shared service. |
| `--exit` | Ask a running instance to quit. From source, use `npm run exit`. |

### Select an address

The default listen address is `0.0.0.0`. The host prints local and LAN addresses on startup. If the saved address is unavailable or the system cannot bind to it, the host falls back to `127.0.0.1` for local access only. The default mode also falls back to loopback if certificate issuance fails.

Choose an address in **Settings → Network → Listen address**, save, and restart the host. The settings page shows the active address. A launch argument of `--lan` overrides the saved value. If your phone cannot connect, check the network on both devices and the Windows inbound rules for private networks. The web service normally listens on TCP 4521. The shared Codex service uses loopback port 4522.

The console command `d` uses the configured shared port. The default for `npm run desktop` is 4522.

### Stop the host and shared service

Choose **Quit** when closing the host window or use the tray icon’s context menu. In console mode, type `q`, `quit`, or `exit` and press Enter. From another terminal, run `.\Modex.exe --exit` or `npm run exit`. For custom ports, append `--port <port> --shared-port <shared-port>` to the executable command with the values you used at startup.

The service started with `npm run shared` exits when its last connected host stops, including after a crash. CLI proxies started by the host also exit. Type `q` in the shared service terminal to stop it separately. If the host has already closed, `npm run exit` can stop a remaining Modex shared service.

## Settings and local data

| Location | Contents |
| --- | --- |
| `%LOCALAPPDATA%\Modex\network.json` | Saved network settings |
| `%LOCALAPPDATA%\Modex\host-id` | Device ID used by the stable address |
| `%LOCALAPPDATA%\Modex\updates.json` | Automatic checks, interval, automatic installation, and check history |
| `%LOCALAPPDATA%\Modex\certificates\root` | Local CA certificate and private key |
| `%LOCALAPPDATA%\Modex\WebView` | Browser data for the Windows window |
| Browser site storage | Appearance, language, drafts, reading positions, and local favorites |

For development, set `MODEX_CONFIG_DIR` to a separate host configuration directory. The native window, runtime, and certificates use the local application directory. Check the home screen shortcut after changing the device ID or port.

## Update preferences

Open **Settings → Software updates** in the native Windows window. Automatic checks are enabled every six hours by default. Choose 1, 6, or 24 hours, or disable scheduled checks. You can always check manually. **Automatic updates** is off by default. When enabled, Modex downloads a verified update when it finds one and installs it on quit.
