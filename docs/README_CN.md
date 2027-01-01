<div align="center">
  <img src="../web/icons/modex-192.png" width="88" height="88" alt="Modex">
  <h1>Modex</h1>
  <p><strong>Codex 的移动端工作台</strong></p>
  <p>在电脑上发起任务，用手机跟进进度，换台设备也能接着聊。</p>

[English](../README.md) · **简体中文**

[![Windows x64](https://img.shields.io/badge/Windows-x64-3265ad?style=flat)](INSTALLATION_CN.md)
[![最新正式版本](https://img.shields.io/github/v/release/TiiJeiJ8/Modex?style=flat&label=Release&color=5363c4&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/releases/latest)
[![总下载量](https://img.shields.io/github/downloads/TiiJeiJ8/Modex/total?style=flat&label=Downloads&color=4178be&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/releases)
[![Star 数](https://img.shields.io/github/stars/TiiJeiJ8/Modex?style=flat&label=Stars&color=8760bd&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/stargazers)
[![Fork 数](https://img.shields.io/github/forks/TiiJeiJ8/Modex?style=flat&label=Forks&color=227d72&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/forks)
[![Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-38745e)](../LICENSE)

[下载 Windows 版](https://github.com/TiiJeiJ8/Modex/releases) · [安装与配对](INSTALLATION_CN.md) · [使用指南](USER_GUIDE_CN.md) · [文档索引](#文档) · [参与开发](CONTRIBUTING_CN.md)

</div>

Modex 通过局域网连接手机浏览器与 Windows 电脑上的 Codex。你可以在手机上管理会话、查看任务进度、审批操作和审阅代码变更。

<img src="images/overview-cn.png" width="100%" alt="Modex 桌面任务看板，右侧是手机深色模式下的搜索防抖对话和浅色模式下的离线阅读对话">

## 功能特色

- **跨设备接续会话**　连接同一台 Modex 主机的设备可以在任务执行中移交控制权，也可以等本轮完成后再接管。等待时可以先写好草稿。
- **任务看板与通知**　集中查看各项目中正在运行、等待处理或执行失败的任务。当任务完成或需要你回答问题、审批操作时，可通过横幅或系统推送收到提醒。
- **在手机上回答与审批**　提问卡和审批卡会列出可选答案、待执行的命令或文件改动。提交决定后，其他设备会同步更新。
- **逐行审阅代码**　对照文件修改前后的差异，选中具体行追问。也可以在同一条回复中标注多处内容，把意见一起发回原会话。
- **同步 Codex 活动**　启用并信任 Modex Hooks 后，可以跟进本机 Codex Desktop 或 CLI 的消息和工具进度。任务执行期间由发起它的客户端控制。
- **补充项目上下文**　用 `@` 引用项目文件，用 `$` 选择技能，也可以附上手机截图、照片或其他会话的链接。

## 第一次连接

1. **启动主机**　准备好 Microsoft Edge WebView2 和支持 `app-server` 的 Codex CLI 或 Codex Desktop。双击 `Modex.exe`，在任务看板左侧选择「自动发现」。
2. **配对手机**　让手机和电脑连入同一局域网。核对「连接与证书」中的根证书指纹，按[安装指南](INSTALLATION_CN.md)完成信任设置后扫码。手动打开地址时，输入 8 位配对码。
3. **打开会话**　选择已有会话，或在项目旁新建会话。将固定地址添加到手机主屏幕，方便下次直接打开。

二维码和配对码共用一次配对机会，5 分钟内有效。已配对设备可以读取会话和其中引用的文件，请仅配对信任的设备。

## 工作原理

`Modex.exe` 内置 Rust 主机和网页界面。桌面窗口与手机浏览器共用这套界面，主机通过 `app-server` 连接 Codex。将 Modex 最小化到系统托盘后，手机仍可继续访问。

```mermaid
flowchart LR
  P[手机浏览器] <-->|HTTPS / WSS| H[Modex Rust 主机]
  D[桌面窗口或本机浏览器] <-->|本机回环| H
  H <-->|app-server| C[Codex]
  C <--> F[项目文件和工具]
  E[Codex Desktop / CLI] -. 可选 Hooks .-> H
```

## 从源码构建

安装 Node.js 22.16 以上版本、Rust、Visual Studio C++ 构建工具及 Codex CLI 后，在仓库根目录运行以下命令。

```powershell
npm ci
npm run build:exe
.\dist\Modex.exe
```

Windows 默认构建使用 WebView2 打开桌面窗口。运行 `npm start` 可用控制台模式启动主机。若要构建并运行无需 WebView2 的独立控制台版，执行 `npm ci` 后运行以下命令。

```powershell
cargo run --locked --manifest-path build/Cargo.toml --no-default-features
```

在控制台输入 `m` 并回车即可在浏览器中打开工作台，输入 `q` 退出。两种构建共用 Rust 主机和网页界面，Windows 专用代码集中在[平台适配模块](../build/src/platform/windows)。更多启动选项见[开发环境](DEVELOPMENT_CN.md)，打包流程见[构建与发布](BUILD_CN.md)。

## 文档

[English](../README.md#documentation) · **简体中文**

| 使用 Modex | 开发 Modex |
| --- | --- |
| [安装、证书与排错](INSTALLATION_CN.md) | [系统架构](ARCHITECTURE_CN.md) |
| [会话、资源和通知](USER_GUIDE_CN.md) | [开发环境](DEVELOPMENT_CN.md) |
| [网络、端口和本地数据](CONFIGURATION_CN.md) | [测试与验证](TESTING_CN.md) |
| [外观接口与主机协议](API_CN.md) | [打包、双语发布说明与更新](BUILD_CN.md) |

[版本说明](releases/v0.1.2.md#简体中文) · [全部版本](https://github.com/TiiJeiJ8/Modex/releases)

欢迎通过 [Issues](https://github.com/TiiJeiJ8/Modex/issues) 反馈问题。参与项目请阅读[贡献指南](CONTRIBUTING_CN.md)、[行为准则](CODE_OF_CONDUCT_CN.md)和[安全报告流程](SECURITY_CN.md)。

## 许可与声明

代码采用 [Apache License 2.0](../LICENSE)。第三方依赖和随包资源遵循各自的许可证。

界面和代码字体预览使用 [霞鹜文楷及其等宽版 v1.530](https://github.com/lxgw/LxgwWenKai/releases/tag/v1.530) 的改名 WOFF2 子集，字体设计来自 LXGW 和 Fontworks Inc.。预览与按需下载的原版字体版权归 © 2021–2026 LXGW 和 © 2020 The Klee Project Authors 所有，采用 [SIL 开放字体许可证 1.1](../web/lxgw-ofl.txt)。

Modex 由社区独立开发，界面设计参考了 Codex Desktop。项目与 OpenAI 无隶属、赞助或官方合作关系。Codex 和 OpenAI 相关商标归各自权利人所有。
