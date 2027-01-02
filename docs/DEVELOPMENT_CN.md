# 开发环境

[English](DEVELOPMENT.md) · **简体中文** · [文档索引](README_CN.md#文档)

安装 Rust、Visual Studio C++ 构建工具、Codex CLI 以及用于构建前端和测试的 Node.js 22.16 或更高版本。

首次执行 `npm ci`。运行 `npm start` 可编译并启动 Rust 控制台。需要桌面窗口时，先执行 `npm run build:exe`，再打开 `.\dist\Modex.exe`。

```powershell
npm start -- --lan 192.168.1.23 --project "D:\work\example"
```

只调试本机页面时，可将 `--lan` 指定为 `127.0.0.1`。

```powershell
npm start -- --lan 127.0.0.1
```

在 Windows 上运行 `cargo run --locked --manifest-path build/Cargo.toml --no-default-features -- --lan 127.0.0.1` 可构建并启动独立控制台版。此构建省去 Wry 和 WebView2。输入 `m` 后回车可在浏览器中打开工作台，输入 `q` 后回车退出。

## 修改入口

Windows 程序位于 `build/src/`，WebView2 和浏览器共用 `web/` 界面。`src/` 下的 JavaScript 辅助脚本支持可选命令 `npm run shared` 和 `npm run desktop`。`tests/reference/` 下的旧 Node 主机用于回归对照。Windows 程序打包 Rust 主机和资源清单中列出的前端文件。

| 任务 | 起点 |
| --- | --- |
| 启动、局域网、配对 | `build/src/host.rs`、`build/src/network.rs`、`build/src/devices.rs` |
| 会话同步、工具及摘要 | `build/src/native.rs`、`build/src/views.rs`、`web/progress.ts` |
| 排版、语言和外观 | `web/index.html`、`web/style.css`、`web/interface.css`、`web/i18n.ts`、`web/en.ts` |
| 软件更新 | `build/src/updates.rs`、`build/src/platform/windows/installer.rs`、`web/updater.ts` |
| Windows 窗口与托盘 | `build/src/platform/windows/panel.rs`（默认启用 `desktop` 特性） |
| 平台路径、进程启动与实例控制 | `build/src/platform/windows/` |
| 网页资源与打包 | `build/assets.mjs`、`build/build.rs`、`build/windows.ps1` |
| 发布版本选择与说明解析 | `build/release.mjs`、`docs/releases/` |

生产前端 `web/` 全部使用严格 TypeScript，配置为 `allowJs: false`。运行时导入、HTML 脚本地址和 Worker 地址沿用 `.js`。TypeScript 将导入解析到对应的 `.ts` 源码，`build/assets.mjs` 生成运行时 JavaScript。仅用于检查的依赖使用 `import type`。

| 环境 | 配置与源码 |
| --- | --- |
| DOM 模块 | `tsconfig.web.json`，浏览器模块和 `tests/types/` |
| DOM 经典脚本 | `tsconfig.classic.json`，`startup.ts`、`collections.ts`、`diagram.ts` |
| 模块 Worker | `tsconfig.worker.json`，`font-metadata.ts` 和 Worker 第三方声明，使用 `WebWorker` 类型 |
| Service Worker | `tsconfig.sw.json`，`sw.ts`，使用 `WebWorker` 类型 |

`npm run typecheck` 通过 `tsc` 和 `noEmit` 检查四种环境。配置同时启用 `noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`noImplicitReturns`、`noFallthroughCasesInSwitch` 和 `noUnusedLocals`。esbuild 在资源编译时逐个转换可达文件。Chrome 90 和 Safari 15 输出目标与 `web/compat.ts` 中的运行时能力检查及回退配合使用。

`web/app.ts` 协调界面状态。`web/transport.ts` 管理每条连接的请求 ID、截止时间、回复和事件分派。`web/session-state.ts` 处理会话快照、历史分页、控制权版本及恢复视图。`tests/frontend-coverage.test.mjs` 检查全部自有前端源码归属严格生产配置，并核对所有运行时模块都能从打包入口到达。

## 本地验证

修改源码后重新构建并启动主机。构建脚本根据资源内容生成离线缓存版本。修改网页资源后，检查刷新、离线启动和旧页面升级路径。界面文案以中文为键，在英文词典中提供对应翻译。

运行 `npm run typecheck`、`npm test` 和 Rust 测试，再用新构建的程序运行浏览器测试。`npm run verify` 执行 CI 和发布工作流共用的检查。测试文档提供隔离原生 WebView2 测试的启用命令。参见[测试](TESTING_CN.md)和[贡献指南](CONTRIBUTING_CN.md)。
