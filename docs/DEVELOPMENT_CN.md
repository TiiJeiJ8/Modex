# 开发环境

[English](DEVELOPMENT.md) · **简体中文** · [文档索引](README_CN.md#文档)

直接运行源码需要 Node.js 22.16 或更高版本和 Codex CLI。默认局域网模式通过 OpenSSL 签发 HTTPS 证书，与同一 Windows 用户下的 EXE 共用本地 CA。在仓库根目录打开 PowerShell，首次运行 `npm ci`。本机验证版本为 Node.js 22.20.0 和 Codex CLI 0.179.0。

`npm start -- --auto-shared` 同时启动共享服务和 Host，可追加 `--ui`。也可分别运行 `npm run shared` 和 `npm start`，另开终端运行 `npm run desktop` 接入共享服务。指定网卡及额外项目可用以下命令。

```powershell
npm start -- --auto-shared --lan 192.168.1.23 --project "D:\work\example"
```

只调试本机页面时，可将 `--lan` 指定为 `127.0.0.1`。

```powershell
npm start -- --auto-shared --lan 127.0.0.1 --ui
```

## 修改入口

| 任务 | 起点 |
| --- | --- |
| 启动、局域网、配对 | `src/host.mjs`、`src/network.mjs`、`src/control.mjs` |
| 会话同步、工具及摘要 | `src/sessions.mjs`、`src/activity.mjs`、`web/progress.js` |
| 排版、语言和外观 | `web/index.html`、`web/style.css`、`web/interface.css`、`web/i18n.js`、`web/en.js` |
| 软件更新 | `src/updates.mjs`、`src/install-update.mjs`、`web/updater.js` |
| Windows 启动器与资源 | `build/src/`、`build/build.rs`、`build/windows.ps1` |

## 本地验证

修改源码后重启 Host。修改离线资源后更新 `web/sw.js` 中的缓存版本，确认刷新、离线启动和旧页面升级路径。界面文案以中文为键，在英文词典中提供对应翻译。

执行 `npm test`，涉及桌面代码时再运行 `npm run build:exe`。参见[测试](TESTING_CN.md)和[贡献指南](CONTRIBUTING_CN.md)。
