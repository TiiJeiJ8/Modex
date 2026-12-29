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
| 单独推送 `vX.Y.Z` 标签 | 不会启动 CI 或草稿工作流 |
| 推送到 `TiiJeiJ8/Modex` 的 `main`，或在该分支手动运行 [Draft Windows release](../.github/workflows/release.yml) | 比较最新双语发布说明和已发布版本，符合条件时测试、构建并创建或更新 Release 草稿 |
| 在 Releases 中点 **Publish release** | 公开发布。旧版客户端下次检查更新时会查询最新正式版 |

工作流按数字比较 `docs/releases/vX.Y.Z.md` 中的最高版本和 GitHub 已发布的最高正式版本。说明版本更新且同版本尚未公开时，测试并构建程序。已有同版本草稿时，更新它的目标提交、说明正文、`Modex.exe` 和 `Modex.exe.sha256`，保留其他附件；否则另建草稿。已公开的 Release 不会被工作流更新，草稿也不会自动公开。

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

1. 编写 `docs/releases/vX.Y.Z.md`，参照[双语示例](releases/v0.1.0.md)。将源码和说明一起合入 `main`。工作流根据文件名设置构建用的 npm 和 Cargo 版本，不会提交版本变更，也无需预先打标签。
2. 在 **Actions** 查看 **CI** 和 **Draft Windows release** 的结果。需要重试时，可在 `main` 手动运行草稿工作流。若同名标签已指向其他提交，工作流会报错，不会移动标签。
3. 等草稿工作流成功完成，再在 **Releases** 打开草稿，核对双语说明、`Modex.exe` 和 `Modex.exe.sha256`，并下载试用。下次草稿构建会覆盖正文；需要保留的说明改动请写回仓库。
4. 确认后将该版本设为最新正式版，点 **Publish release**。从旧版应用执行「设置 → 软件更新 → 检查更新」，验证说明、下载和重启。

更新器访问 `TiiJeiJ8/Modex` 的最新正式版接口，校验 GitHub 返回的资产 `digest`。缺少 SHA-256、文件名不匹配或文件超过 128 MiB 时，应用会提示该版本缺少可验证的安装包。
