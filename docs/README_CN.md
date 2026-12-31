<div align="center">
  <img src="../web/icons/modex-192.png" width="88" height="88" alt="Modex">
  <h1>Modex</h1>
  <p><strong>Codex 的移动端工作台</strong></p>
  <p>在手机上跟进任务、审阅代码，选中改动就能在原会话里追问。</p>

[English](../README.md) · **简体中文**

[![Windows x64](https://img.shields.io/badge/Windows-x64-3265ad?style=flat)](INSTALLATION_CN.md)
[![最新正式版本](https://img.shields.io/github/v/release/TiiJeiJ8/Modex?style=flat&label=Release&color=5363c4&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/releases/latest)
[![总下载量](https://img.shields.io/github/downloads/TiiJeiJ8/Modex/total?style=flat&label=Downloads&color=4178be&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/releases)
[![Star 数](https://img.shields.io/github/stars/TiiJeiJ8/Modex?style=flat&label=Stars&color=8760bd&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/stargazers)
[![Fork 数](https://img.shields.io/github/forks/TiiJeiJ8/Modex?style=flat&label=Forks&color=227d72&logo=github&logoColor=white)](https://github.com/TiiJeiJ8/Modex/forks)
[![Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-38745e)](../LICENSE)

[下载 Windows 版](https://github.com/TiiJeiJ8/Modex/releases) · [安装与配对](INSTALLATION_CN.md) · [使用指南](USER_GUIDE_CN.md) · [文档索引](#文档) · [参与开发](CONTRIBUTING_CN.md)

</div>

Modex 通过局域网将手机浏览器连接到 Windows 电脑上的 Codex。Rust 主机运行在电脑上，Codex 直接使用原项目里的文件和工具。你可以在手机上跟进进度、回答问题、审批命令，或在代码差异中选中几行，让 Codex 修复问题并重新运行测试。

<img src="images/overview-cn.png" width="100%" alt="Modex 桌面任务看板，右侧是手机深色模式下的搜索防抖对话和浅色模式下的离线阅读对话">

## 第一次连接

1. **启动主机**　准备好 Microsoft Edge WebView2，以及支持 `app-server` 的 Codex CLI 或 Codex Desktop。双击 `Modex.exe`，在任务看板左侧选择「自动发现」。
2. **配对手机**　让两台设备连入同一局域网。在「连接与证书」中核对根证书指纹并[完成信任设置](INSTALLATION_CN.md)，用手机扫码。手动打开地址时输入 8 位配对码。
3. **接着工作**　打开已有会话，或选择项目新建会话。将固定地址添加到主屏幕后，在支持 mDNS 的局域网里，电脑换 IP 时也能通过原图标连接。

完整地址可用共享面板的复制按钮获取。二维码和配对码共用一次配对机会，5 分钟内有效。请仅向信任的设备开放访问，已配对设备可读取会话和其中引用的文件。

## 日常操作

| 想做的事 | 在 Modex 中操作 |
| --- | --- |
| 离开工位后看进度 | 打开任务看板，筛选正在运行、等待操作或执行失败的会话 |
| 处理待办请求 | 在会话中查看提问卡或审批卡，核对内容后提交选择 |
| 针对某段回答追问 | 选中文字并点「标注」，补充评论后一起发送 |
| 复查文件修改 | 打开代码审阅，选中差异行并点「追问」 |
| 管理项目和历史 | 手机长按侧栏条目，桌面右键打开同一菜单 |
| 收到完成提醒 | 在「设置 → 通知」打开顶部提醒或系统推送 |
| 升级桌面应用 | 在「设置 → 关于 → 软件更新」选择手动更新或退出时自动安装 |

## 从源码构建

安装 Node.js 22.16 以上版本、Rust、Visual Studio C++ 构建工具及 Codex CLI 后，在仓库根目录运行以下命令。

```powershell
npm ci
npm run build:exe
.\dist\Modex.exe
```

运行 `npm start` 可启动控制台。更多启动选项见[开发环境](DEVELOPMENT_CN.md)，打包流程见[构建与发布](BUILD_CN.md)。

## 文档

[English](../README.md#documentation) · **简体中文**

| 使用 Modex | 开发 Modex |
| --- | --- |
| [安装、证书与排错](INSTALLATION_CN.md) | [系统架构](ARCHITECTURE_CN.md) |
| [会话、资源和通知](USER_GUIDE_CN.md) | [开发环境](DEVELOPMENT_CN.md) |
| [网络、端口和本地数据](CONFIGURATION_CN.md) | [测试与验证](TESTING_CN.md) |
| [外观接口与主机协议](API_CN.md) | [打包、双语发布说明与更新](BUILD_CN.md) |

[版本说明](releases/v0.1.1.md#简体中文) · [全部版本](https://github.com/TiiJeiJ8/Modex/releases)

欢迎通过 [Issues](https://github.com/TiiJeiJ8/Modex/issues) 反馈问题。参与项目请阅读[贡献指南](CONTRIBUTING_CN.md)、[行为准则](CODE_OF_CONDUCT_CN.md)和[安全报告流程](SECURITY_CN.md)。

## 许可与声明

代码采用 [Apache License 2.0](../LICENSE)。第三方依赖和随包资源遵循各自的许可证。

Modex 由社区独立开发，界面设计参考了 Codex Desktop。项目与 OpenAI 无隶属、赞助或官方合作关系。Codex 和 OpenAI 相关商标归各自权利人所有。
