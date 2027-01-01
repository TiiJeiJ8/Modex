# 测试与验证

[English](TESTING.md) · **简体中文** · [文档索引](README_CN.md#文档)

在 Windows 上，从仓库根目录运行 `npm run verify` 即可执行 CI 和发布草稿工作流共用的检查。两个工作流都使用 Node.js 22.20.0。命令会按锁文件重新安装依赖，检查 JavaScript 语法和 Rust 代码，运行测试，重新生成 `dist/Modex.exe` 并对它执行浏览器测试。本地验证使用 `build/target/npm-cache` 缓存依赖。

浏览器测试会使用本机的 Chrome 或 Edge。`npm test` 运行 JavaScript 单元测试和 Node 对照主机的浏览器测试。设置 `MODEX_TEST_BACKEND=rust` 后，浏览器测试会启动 `build/target/release/modex.exe`，同时覆盖原生主机专有路径。两套测试的截图和无障碍快照分别写入 `build/target/playwright/reference/` 和 `build/target/playwright/rust/`。

`tests/platform.test.mjs` 检查 Rust 业务层中的 Windows API 和路径依赖。`npm run verify` 还会检查控制台版的依赖树，并对两种配置分别运行 Clippy、单元测试和浏览器测试。`MODEX_TEST_BACKEND=rust-console` 直接启动 `build/target/debug/modex.exe`，截图保存至 `build/target/playwright/rust-console/`。

## 分步测试

```powershell
npm ci
npm test
cargo fmt --manifest-path build/Cargo.toml -- --check
cargo clippy --locked --manifest-path build/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path build/Cargo.toml
cargo clippy --locked --manifest-path build/Cargo.toml --no-default-features --all-targets -- -D warnings
cargo test --locked --manifest-path build/Cargo.toml --no-default-features
cargo build --locked --manifest-path build/Cargo.toml --no-default-features
$env:MODEX_TEST_BACKEND = "rust-console"
node --test tests/browser.test.mjs
npm run build:exe
$env:MODEX_TEST_BACKEND = "rust"
node --test tests/browser.test.mjs
Remove-Item Env:MODEX_TEST_BACKEND
```

## 回归路径

| 场景 | 操作和预期 |
| --- | --- |
| 首次启动和重复启动 | 启动 EXE，最小化到托盘，再次双击。原窗口恢复，原连接继续可用 |
| 端口冲突 | 将默认共享端口交给普通 HTTP 服务，检查回退端口。显式指定冲突端口时应报告占用 |
| 手机配对 | 测试二维码、一次性配对码、撤销、重启和授权到期。换网后用固定地址打开主屏幕图标 |
| 会话同步 | 在 Codex 暂停、编辑、重发。确认手机显示新内容、后续执行摘要和完成状态 |
| Markdown | 发送带换行、列表、路径、反斜杠、代码块和 HTML 字符的文本。核对显示、复制及编辑原文 |
| 输入与菜单 | 点击设置说明和空白区域，确认选择值保持原值。点击控件、用键盘切换、长按项目并滚动取消 |
| 多语言更新 | 用包含两个语言小节的发布说明切换语言。检查当前版本、下载、校验失败、退出安装和手动重启 |
| 离线 | 配对成功后关闭网络，从主屏幕启动，恢复网络后确认自动连接 |

修改授权、资源读取或升级流程时，在普通配对浏览器和原生窗口分别验证操作权限。测试结果应注明系统、浏览器、Codex 版本和实际覆盖的设备，分享截图时遮盖二维码、地址和会话正文。
