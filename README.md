<div align="center">
  <img src="web/icons/modex-192.png" width="88" height="88" alt="Modex">
  <h1>Modex</h1>
  <p><strong>A mobile workspace for Codex</strong></p>
  <p>Track tasks, review diffs, and ask about a change right from your phone.</p>

**English** · [简体中文](docs/README_CN.md)

[![Windows x64](https://img.shields.io/badge/Windows-x64-3265ad?style=flat)](docs/INSTALLATION.md)
[![Latest release](https://img.shields.io/github/v/release/TiiJeiJ8/Modex?style=flat&label=Release&color=5363c4&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/releases/latest)
[![Total downloads](https://img.shields.io/github/downloads/TiiJeiJ8/Modex/total?style=flat&label=Downloads&color=4178be&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/releases)
[![Stars](https://img.shields.io/github/stars/TiiJeiJ8/Modex?style=flat&label=Stars&color=8760bd&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/stargazers)
[![Forks](https://img.shields.io/github/forks/TiiJeiJ8/Modex?style=flat&label=Forks&color=227d72&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/forks)
[![Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-38745e)](LICENSE)

[Download for Windows](https://github.com/TiiJeiJ8/Modex/releases) · [Install and pair](docs/INSTALLATION.md) · [User guide](docs/USER_GUIDE.md) · [Documentation](#documentation) · [Contribute](CONTRIBUTING.md)

</div>

Modex connects your phone’s browser to Codex on a Windows PC over your local network. Tap a task notification to pick up the original chat. If a test failed, you can read the output, select the relevant lines in the diff, and ask Codex to fix the problem and rerun the test in the same project environment. Handle permission requests and sensitive input in Codex.

<img src="docs/images/overview.png" width="100%" alt="Modex desktop task board with mobile chats about search debouncing in dark mode and offline reading in light mode">

## Connect your phone

1. **Start Modex on Windows.** You’ll need Codex, Node.js 22.16 or later, and WebView2. Open `Modex.exe` and select **Auto-discovery** on the left of the task board.
2. **Pair over your local network.** Connect both devices to the same network. Check the root certificate fingerprint under **Connection and certificates**, then [set up trust](docs/INSTALLATION.md). Scan the QR code. If you open the address manually, enter the eight-digit pairing code.
3. **Open a chat.** Pick an existing chat or start one in a project. Add the stable address to your home screen. On networks that support mDNS, the shortcut follows the PC when its IP address changes.

Use the copy button in the sharing panel to get the full address. Both codes expire after five minutes. Using either code invalidates both. Pair only trusted devices, since they can read chats and files referenced in them.

## Everyday tasks

| To… | In Modex |
| --- | --- |
| Check a long-running task | Filter the task board by running, waiting, or failed chats |
| Comment on several passages | Select text in a reply, tap **Annotate**, and send your comments together |
| Review a patch | Open **Code review**, select lines in the diff, and tap **Ask about this** |
| Manage projects and chats | Long-press a sidebar item on mobile or right-click it on desktop |
| Get a completion alert | Enable banners or push notifications in **Settings → Notifications** |
| Update the desktop app | Open **Settings → Software updates** to install manually or on quit |

## Run from source

Install Node.js, the Codex CLI, and OpenSSL. Run these commands from the repository root.

```powershell
npm ci
npm start -- --auto-shared --ui
```

To build the Windows executable, follow the [Rust and C++ setup instructions](docs/BUILD.md).

## Documentation

**English** · [简体中文](docs/README_CN.md#文档)

| Using Modex | Developing Modex |
| --- | --- |
| [Installation, certificates, and troubleshooting](docs/INSTALLATION.md) | [Architecture](docs/ARCHITECTURE.md) |
| [Chats, resources, and notifications](docs/USER_GUIDE.md) | [Development setup](docs/DEVELOPMENT.md) |
| [Network, ports, and local data](docs/CONFIGURATION.md) | [Testing](docs/TESTING.md) |
| [Appearance API](docs/API.md) | [Builds, bilingual release notes, and updates](docs/BUILD.md) |

Report issues on [GitHub](https://github.com/TiiJeiJ8/Modex/issues). To participate, see the [contributing guide](CONTRIBUTING.md), [code of conduct](CODE_OF_CONDUCT.md), and [security policy](SECURITY.md).

## License and attribution

Modex uses the [Apache License 2.0](LICENSE). Third-party dependencies and bundled assets retain their respective licenses.

Modex is an independent community project inspired by Codex Desktop. It has no affiliation, sponsorship, or official partnership with OpenAI. Codex and OpenAI trademarks belong to their respective owners.
