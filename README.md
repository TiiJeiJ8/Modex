<div align="center">
  <img src="web/icons/modex-192.png" width="88" height="88" alt="Modex">
  <h1>Modex</h1>
  <p><strong>A mobile workspace for Codex</strong></p>
  <p>Start a task on your PC, follow it on your phone, and pick up the same chat on either device.</p>

**English** · [简体中文](docs/README_CN.md)

[![Windows x64](https://img.shields.io/badge/Windows-x64-3265ad?style=flat)](docs/INSTALLATION.md)
[![Latest release](https://img.shields.io/github/v/release/TiiJeiJ8/Modex?style=flat&label=Release&color=5363c4&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/releases/latest)
[![Total downloads](https://img.shields.io/github/downloads/TiiJeiJ8/Modex/total?style=flat&label=Downloads&color=4178be&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/releases)
[![Stars](https://img.shields.io/github/stars/TiiJeiJ8/Modex?style=flat&label=Stars&color=8760bd&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/stargazers)
[![Forks](https://img.shields.io/github/forks/TiiJeiJ8/Modex?style=flat&label=Forks&color=227d72&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/forks)
[![Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-38745e)](LICENSE)

[Download for Windows](https://github.com/TiiJeiJ8/Modex/releases) · [Install and pair](docs/INSTALLATION.md) · [User guide](docs/USER_GUIDE.md) · [Documentation](#documentation) · [Contribute](CONTRIBUTING.md)

</div>

Modex connects your phone’s browser to Codex on your Windows PC over the local network. You can manage chats, track tasks, approve actions and review code changes from your phone.

<img src="docs/images/overview.png" width="100%" alt="Modex desktop task board with mobile chats about search debouncing in dark mode and offline reading in light mode">

## Features

- **Pick up a chat on another device.** Devices paired with the same Modex host can hand off a running task or wait to take over when the turn ends. You can draft your next message while you wait.
- **Track tasks across projects.** The task board shows what’s running, waiting for input or failing. Banners and push notifications let you know when Codex needs a decision or finishes a task.
- **Answer questions and approve actions.** Review the available choices, proposed commands or file changes on your phone. Your decision appears on the other devices following the chat.
- **Review code line by line.** Compare the original and edited code and ask about specific lines in a diff. You can also annotate several passages in a reply and send your comments together in the same chat.
- **Follow Codex Desktop and CLI activity.** Enable and trust the Modex hooks to follow messages and tool progress on your PC. The client that started the task controls it while it runs.
- **Bring context into a chat.** Reference project files with `@`, select skills with `$` or attach screenshots, photos and links to other chats.

## Connect your phone

1. **Start Modex on Windows.** Set up Microsoft Edge WebView2 and Codex CLI or Codex Desktop with `app-server` support. Open `Modex.exe` and select **Auto-discovery** on the left of the task board.
2. **Pair your phone.** Connect both devices to the same local network. Check the root certificate fingerprint under **Connection and certificates**, then [set up trust](docs/INSTALLATION.md) and scan the QR code. If you open the address manually, enter the eight-digit pairing code.
3. **Open a chat.** Choose an existing conversation or start one beside a project. Add the stable address to your home screen for quick access next time.

The QR code and pairing code expire after five minutes. Using either invalidates both. Pair only trusted devices, since they can read chats and files referenced in them.

## How it works

`Modex.exe` bundles the Rust host and the web interface shared by the desktop window and paired browsers. The host connects to Codex through `app-server` and keeps serving your phone when you minimize Modex to the system tray.

```mermaid
flowchart LR
  P[Phone browser] <-->|HTTPS / WSS| H[Modex Rust host]
  D[Desktop window or local browser] <-->|Loopback| H
  H <-->|app-server| C[Codex]
  C <--> F[Project files and tools]
  E[Codex Desktop / CLI] -. Optional hooks .-> H
```

## Build from source

Install Node.js 22.16+, Rust, Visual Studio C++ build tools and the Codex CLI. Run these commands from the repository root.

```powershell
npm ci
npm run build:exe
.\dist\Modex.exe
```

The default Windows build opens the workspace in WebView2. Use `npm start` to run the host in console mode. To build and run the console-only version without WebView2, use the following command after `npm ci`.

```powershell
cargo run --locked --manifest-path build/Cargo.toml --no-default-features
```

Enter `m` to open the workspace in your browser or `q` to quit. Both builds use the same Rust host and web interface. Windows-specific code lives in [the Windows platform module](build/src/platform/windows). See [Development setup](docs/DEVELOPMENT.md) for local options and [Build and release](docs/BUILD.md) for packaging.

## Documentation

**English** · [简体中文](docs/README_CN.md#文档)

| Using Modex | Developing Modex |
| --- | --- |
| [Installation, certificates, and troubleshooting](docs/INSTALLATION.md) | [Architecture](docs/ARCHITECTURE.md) |
| [Chats, resources, and notifications](docs/USER_GUIDE.md) | [Development setup](docs/DEVELOPMENT.md) |
| [Network, ports, and local data](docs/CONFIGURATION.md) | [Testing](docs/TESTING.md) |
| [Appearance API and host protocol](docs/API.md) | [Builds, bilingual release notes, and updates](docs/BUILD.md) |

[Release notes](docs/releases/v0.1.2.md) · [All releases](https://github.com/TiiJeiJ8/Modex/releases)

Report issues on [GitHub](https://github.com/TiiJeiJ8/Modex/issues). To participate, see the [contributing guide](CONTRIBUTING.md), [code of conduct](CODE_OF_CONDUCT.md), and [security policy](SECURITY.md).

## License and attribution

Modex uses the [Apache License 2.0](LICENSE). Third-party dependencies and bundled assets retain their respective licenses.

The interface and code font previews are renamed WOFF2 subsets of [LXGW WenKai and WenKai Mono v1.530](https://github.com/lxgw/LxgwWenKai/releases/tag/v1.530) by LXGW and Fontworks Inc. The previews and optional original fonts are © 2021–2026 LXGW and © 2020 The Klee Project Authors, licensed under the [SIL Open Font License 1.1](web/lxgw-ofl.txt).

Modex is an independent community project inspired by Codex Desktop. It has no affiliation, sponsorship, or official partnership with OpenAI. Codex and OpenAI trademarks belong to their respective owners.
