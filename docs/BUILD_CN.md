# 构建与发布

[English](BUILD.md) · **简体中文** · [文档索引](README_CN.md#文档)

## 本地构建

在 Windows x64 上安装 Rust 稳定版和 Visual Studio 的 C++ 桌面开发工具，在仓库根目录运行 `npm ci` 和 `npm run build:exe`，生成 `dist\Modex.exe`。Cargo 通过 `build/Cargo.lock` 锁定依赖版本。

```powershell
npm ci
npm test
npm run build:exe
Get-FileHash .\dist\Modex.exe -Algorithm SHA256
```

程序包包含网页、Node.js 服务和运行时依赖。运行环境见[安装说明](INSTALLATION_CN.md)。启动和配对通过后，再验证窗口、托盘、自动检查和退出。

## 哪些操作会触发构建和发布

| 操作 | 结果 |
| --- | --- |
| 本地执行 `git commit` | 保存本地提交 |
| 发起、重新打开或更新 PR，推送到 `main`，或手动运行 CI | [CI](../.github/workflows/ci.yml) 运行测试、语法检查、Rust 格式检查和 Windows 构建 |
| 单独推送 `vX.Y.Z` 标签 | 当前两个工作流都不会启动 |
| 在 `TiiJeiJ8/Modex` 的 `main` 上手动运行 [Draft Windows release](../.github/workflows/release.yml) | 运行测试，校验版本和双语说明，构建程序并上传草稿附件 |
| 在 Releases 中点 **Publish release** | 公开发布。旧版客户端下次检查更新时会查询最新正式版 |

首次使用时，先把工作流和构建所需的源码、资源、锁文件推送到默认分支。创建草稿由 `workflow_dispatch` 触发，需要仓库写入权限。

## 发布说明

应用读取 GitHub 最新正式 Release 的正文。维护者在 `docs/releases/vX.Y.Z.md` 中使用两个二级标题，每项一行，按用户能看到的变化撰写。示例如下。

```markdown
## 简体中文

- 修复编辑消息后手机仍显示旧内容的问题。

## English

- Fixed stale messages on mobile after editing a prompt.
```

发布工作流把文件写入 GitHub Release 草稿的正文，发布前可在 GitHub 中编辑。应用按标题选择当前语言的小节，按纯文本展示。下一个一级或二级标题结束该小节。缺少译文时显示相应语言的提示。

## 发布 Windows 正式版

1. 将 `package.json`、`package-lock.json`、`build/Cargo.toml`、`build/Cargo.lock` 同步到目标版本。使用三段数值，例如 `0.1.0`。
2. 编写 `docs/releases/vX.Y.Z.md`，参照[双语示例](releases/v0.1.0.md)。将改动合入 `main` 并查看 CI 结果。
3. 打开 **Actions → Draft Windows release → Run workflow**，分支选 `main`，再点 **Run workflow**。工作流从 `package.json` 读取版本号，例如 `0.1.0` 对应标签 `v0.1.0`。可以直接运行，无需预先打标签。
4. 在 **Releases** 打开草稿。核对双语说明、`Modex.exe` 和 `Modex.exe.sha256`，下载程序试用。工作流将本次运行的提交 SHA 用作新标签的目标。如果远端已有同名标签，请确认它指向本次构建的提交。若同版本已有草稿，请在重新运行工作流前检查现有草稿。
5. 确认后将该版本设为最新正式版，点 **Publish release**。从旧版应用执行「设置 → 软件更新 → 检查更新」，验证说明、下载和重启。

更新器访问 `TiiJeiJ8/Modex` 的最新正式版接口，校验 GitHub 返回的资产 `digest`。缺少 SHA-256、文件名不匹配或文件超过 128 MiB 时，应用会提示该版本缺少可验证的安装包。
