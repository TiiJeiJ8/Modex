# 构建与发布

[English](BUILD.md) · **简体中文** · [文档索引](README_CN.md#文档)

## 本地构建

在 Windows x64 上安装 Node.js 22.16 或更高版本、Rust 稳定版和 Visual Studio 的 C++ 桌面开发工具，在仓库根目录运行 `npm ci` 和 `npm run build:exe`，生成 `dist\Modex.exe`。Cargo 通过 `build/Cargo.lock` 锁定依赖版本。

```powershell
npm ci
npm run typecheck
npm test
npm run build:exe
Get-FileHash .\dist\Modex.exe -Algorithm SHA256
```

程序包包含 Rust 主机、网页和第三方许可声明。运行环境见[安装说明](INSTALLATION_CN.md)。启动和配对通过后，再验证窗口、托盘、自动检查和退出。

生产前端 `web/` 全部使用严格 TypeScript，配置为 `allowJs: false`。`npm run typecheck` 通过 `tsc` 分别检查 DOM、经典脚本、Worker 和 Service Worker，启用 `noEmit`。运行时导入沿用 `.js` 扩展名。`web/storage.ts` 中的 `./compat.js` 在检查时解析到 `web/compat.ts`，运行时请求 `/compat.js`。

构建时，`build/build.rs` 通过 Node.js 运行 `build/assets.mjs`，从 `web/index.html` 追踪页面、模块、样式、字体、图标、Worker 和 Web 应用清单中的引用。新页面资源要从现有入口引用，第三方文件的公开路径在 `build/assets.mjs` 中配置。`compileAssets()` 使用 esbuild 将每个可达的 TypeScript 文件转换为 JavaScript，目标为 Chrome 90 和 Safari 15。`startup`、`collections`、`diagram` 和 `sw` 输出 IIFE，模块和字体 Worker 输出 ESM。运行时 JavaScript 中的引用组成静态路由表和按内容版本化的离线缓存清单。Cargo 将编译资源、`assets.json` 和 `app.tar.gz` 放入自身 `OUT_DIR`，不向 `web/` 回写生成脚本。Node 对照主机通过同一编译器取得资源字节。`tests/assets.test.mjs` 与 `tests/frontend-coverage.test.mjs` 分别检查编译、依赖可达性、源码覆盖和严格配置。

## 哪些操作会触发构建和发布

| 操作 | 结果 |
| --- | --- |
| 本地执行 `git commit` | 保存本地提交 |
| 发起、重新打开或更新 PR，推送到 `main`，或手动运行 CI | [CI](../.github/workflows/ci.yml) 运行严格 TypeScript 检查、测试、语法检查、Rust 格式检查和 Windows 构建 |
| 单独推送 `vX.Y.Z` 标签 | 不会启动 CI 或草稿工作流 |
| 推送到 `TiiJeiJ8/Modex` 的 `main`，或在该分支手动运行 [Draft Windows release](../.github/workflows/release.yml) | 比较最新双语发布说明和已发布版本，符合条件时测试、构建并创建或更新 Release 草稿 |
| 在 Releases 中点 **Publish release** | 公开发布。旧版客户端下次检查更新时会查询最新正式版 |

工作流按数字比较 `docs/releases/vX.Y.Z.md` 中的最高版本和 GitHub 已发布的最高正式版本。说明版本更新且同版本尚未公开时，测试并构建程序。已有同版本草稿时，更新它的目标提交、说明正文、`Modex.exe` 和 `Modex.exe.sha256`，保留其他附件；否则另建草稿。已公开的 Release 不会被工作流更新，草稿也不会自动公开。

## 发布说明

应用读取 GitHub 最新正式 Release 的正文。在 `docs/releases/vX.Y.Z.md` 中先写英文、再写简体中文；用三级标题划分更新类别，每条用户可见的变化单独列一项。

```markdown
## English

### Fixes

- Fixed stale messages on mobile after editing a prompt.

## 简体中文

### 修复

- 修复编辑消息后手机仍显示旧内容的问题。
```

发布工作流把文件写入 GitHub Release 草稿的正文，发布前可在 GitHub 中编辑。更新器只显示当前界面语言，渲染三级标题和项目列表；其他内容以纯文本显示，不解析 HTML。下一个一级或二级标题结束该语言小节。缺少译文时显示相应语言的提示。

## 发布 Windows 正式版

1. 编写 `docs/releases/vX.Y.Z.md`，参照[双语示例](releases/v0.1.1.md)。将源码和说明一起合入 `main`。工作流根据文件名设置构建用的 npm 和 Cargo 版本，不会提交版本变更，也无需预先打标签。
2. 在 **Actions** 查看 **CI** 和 **Draft Windows release** 的结果。需要重试时，可在 `main` 手动运行草稿工作流。若同名标签已指向其他提交，工作流会报错，不会移动标签。
3. 等草稿工作流成功完成，再在 **Releases** 打开草稿，核对双语说明、`Modex.exe` 和 `Modex.exe.sha256`，并下载试用。下次草稿构建会覆盖正文；需要保留的说明改动请写回仓库。
4. 确认后将该版本设为最新正式版，点 **Publish release**。在 v0.1.0 中打开「设置 → 软件更新」，在 v0.1.1 中打开「设置 → 关于 → 软件更新」。点「检查更新」，验证说明、下载和重启。

更新器访问 `TiiJeiJ8/Modex` 的最新正式版接口，校验 GitHub 返回的资产 `digest`。缺少 SHA-256、文件名不匹配或文件超过 128 MiB 时，应用会提示该版本缺少可验证的安装包。
