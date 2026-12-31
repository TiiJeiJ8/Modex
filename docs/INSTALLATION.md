# Installation and pairing

**English** · [简体中文](INSTALLATION_CN.md) · [Documentation](../README.md#documentation)

## Windows x64

1. Set up a Codex CLI that can run `app-server`, or a version of Codex Desktop that includes it. If you use the CLI, run `codex --version` in a terminal and confirm that you can use Codex.
2. Install the Microsoft Edge WebView2 Runtime. `Modex.exe` includes the Rust host and web assets. Node.js is only needed for development tools and tests.
3. Download `Modex.exe` from a stable [release](https://github.com/TiiJeiJ8/Modex/releases) and save it in a folder you can write to. You can also [build from source](BUILD.md).

Double-click `Modex.exe` to open the task board. The window starts at 1440 × 920 and shrinks to fit smaller screens. In the sharing panel on the left, you can switch adapters, copy the LAN address, view the QR code, copy or refresh the pairing code, and revoke device access. In a narrow window, select the network icon in the upper left to open this panel.

The first time you close the window, choose **Minimize to tray** or **Quit**. If you select **Remember my choice**, you can restore the prompt under **Settings → General → When closing the window → Ask every time**. Sharing continues while Modex is in the tray. Click the tray icon to restore the window.

## Upgrade from v0.1.0

Let active tasks finish. Use **Settings → Software updates** in the Windows app, or choose **Quit** in the tray and replace `Modex.exe` in its current folder. Keep `%LOCALAPPDATA%\Modex` and the same web port. The new host reuses the local CA, settings and valid Auto-discovery authorizations. Direct IP and local browser sessions require a new pairing after the host restarts. See the [release notes](releases/v0.1.1.md#english).

## Pair your phone

1. Connect the phone and PC to the same local network. The sharing panel shows **Auto-discovery** and a shortened device ID by default.
2. Open **Connection and certificates** on the PC. Follow the certificate instructions below for your phone and compare the SHA-256 fingerprint with the one on the PC.
3. Scan the QR code to open the stable HTTPS address in your phone’s default browser. The QR code includes a single-use credential. If you open the address manually, enter the eight-digit pairing code. On networks that restrict multicast, select an adapter on the phone’s subnet below the QR code.
4. [Add the stable address to your home screen](USER_GUIDE.md#home-screen-and-network-changes). With Auto-discovery, a valid authorization can survive a PC restart.

### Trust the certificate

Modex stores its local certificate authority (CA) in `%LOCALAPPDATA%\Modex\certificates\root` and issues a new server certificate for the current LAN addresses on startup. The private key stays on the PC. Trust only hosts you control. When you retire a host, you can remove its certificate from your device’s trust settings.

- **iPhone or iPad** — Before pairing, download the iPhone / iPad profile from **Connection and certificates** on the PC. Transfer it to your device, verify the root CA fingerprint, and install the profile. In **Settings → General → About → Certificate Trust Settings**, enable full trust for **Modex Local CA**. Then scan the pairing QR code.
- **Android** — Download the root certificate from **Connection and certificates**, transfer it to the phone, and verify its fingerprint. Import it through the system certificate installation settings. Managed devices may have their own installation policies.
- **Already paired** — You can also download the profile or root certificate from **Settings → Network**.

### Use your own certificate

Set up a LAN name that resolves to the PC’s Wi-Fi or Ethernet address. Use a PEM certificate chain trusted by both devices that covers that name, together with its private key. Replace the example name and paths below with your own. The QR code will use the configured name.

```powershell
.\Modex.exe --hostname modex.example.com --cert .\fullchain.pem --key .\privkey.pem
```

## Local access and Codex connections

- **Windows window** — Select **Open Modex** to open chats in the same window, or start with `--ui`. The window automatically redeems a single-use link valid for 60 seconds over a local HTTP listener bound to `127.0.0.1`. It tries port 4523 by default and selects a free port if needed.
- **Local browser** — Open **Connection and certificates** to find the local URL, usually `http://127.0.0.1:4523`. Open the URL on the PC and enter the pairing code. To use console controls, run `.\Modex.exe --console`. Type `m` and press Enter for chat or `b` for the board.
- **Codex Desktop** — In the console, type `d` and press Enter to launch Codex Desktop for Windows connected to the shared service. Its application profile is in `%LOCALAPPDATA%\Modex\Desktop`. Chats saved in a regular Desktop window appear in history. Live control requires a connection to the service that owns the chat.
- **Codex CLI** — Run `codex --remote ws://127.0.0.1:4522` to join the shared service on its default port. The host also tries to connect to the local service of an interactive `codex` process.

## Troubleshoot startup

| Symptom | What to check |
| --- | --- |
| Double-clicking restores an existing window | One host manages each web port. To run a second instance, assign separate `--port` and `--shared-port` values. |
| The host cannot listen | Check the port in the error. Run `Get-NetTCPConnection -LocalPort 4521` to see who is using it, or change it with `--port 4621`. |
| The shared service cannot find Codex | Check `Get-Command codex` and `codex --version`. Restart Modex after installing the CLI or Desktop. |
| Codex times out or exits early | Run `.\Modex.exe --console` for diagnostics. Use `codex app-server --help` to check support for the shared service. |
| The selected shared port is in use | Omit `--shared-port` to allow a free port or specify another one. The console shows the fallback port. |
| The phone cannot open the stable address | Check whether the network allows devices to reach one another, mDNS, and HTTPS. Try a direct connection through an adapter on the same subnet. |

For command-line options and shutdown instructions, see [Configuration](CONFIGURATION.md).
