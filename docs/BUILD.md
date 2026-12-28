# Build and release

**English** · [简体中文](BUILD_CN.md) · [Documentation](../README.md#documentation)

## Build locally

On Windows x64, install stable Rust and the **Desktop development with C++** workload for Visual Studio. From the repository root, run the following commands. Cargo uses `build/Cargo.lock` to pin its dependencies.

```powershell
npm ci
npm test
npm run build:exe
Get-FileHash .\dist\Modex.exe -Algorithm SHA256
```

The build produces `dist\Modex.exe` with the web interface, Node.js host, and runtime dependencies. See [Installation and pairing](INSTALLATION.md) for runtime requirements. After checking startup and pairing, test the window, system tray, automatic update checks, and shutdown.

## What triggers a build or release?

| Action | Result |
| --- | --- |
| Run `git commit` locally | Saves a local commit |
| Open, reopen, or push changes to a pull request, push to `main`, or run [CI](../.github/workflows/ci.yml) manually | Runs tests, JavaScript syntax checks, a Rust formatting check, and a Windows build |
| Push only a `vX.Y.Z` tag | Neither workflow runs |
| Manually run [Draft Windows release](../.github/workflows/release.yml) on `main` in `TiiJeiJ8/Modex` | Runs tests, validates the version and bilingual notes, builds the executable, and uploads the release assets to a draft |
| Select **Publish release** in Releases | Publishes the release. Clients check for the latest stable version on their next update check |

Before the first run, push the workflow files, source code, assets, and lockfiles to the default branch. The release workflow uses `workflow_dispatch` and requires write access to the repository.

## Write release notes

The app reads the body of the latest stable GitHub release. In `docs/releases/vX.Y.Z.md`, use these exact level-two headings and list one user-visible change per line in each language.

```markdown
## 简体中文

- 修复编辑消息后手机仍显示旧内容的问题。

## English

- Fixed stale messages on mobile after editing a prompt.
```

The workflow uses the file as the draft release body. You can edit the draft on GitHub before publishing. The updater displays the section for the current interface language as plain text. Each section ends at the next level-one or level-two heading. A missing translation produces a message in the selected language.

## Publish a Windows release

1. Set the version in `package.json`, `package-lock.json`, `build/Cargo.toml`, and `build/Cargo.lock`. Use three numeric components, such as `0.1.0`.
2. Write `docs/releases/vX.Y.Z.md` using the [bilingual example](releases/v0.1.0.md). Merge the changes into `main` and check the CI result.
3. Go to **Actions → Draft Windows release → Run workflow**. Choose `main` and select **Run workflow**. The workflow derives the tag from `package.json`, so `0.1.0` becomes `v0.1.0`. You can run it without creating a tag first.
4. Open the draft under **Releases**. Review both sections of the notes, check `Modex.exe` and `Modex.exe.sha256`, and try the executable. The workflow targets the run’s commit SHA for a new tag. If a tag with that name already exists on the remote, check that it points to the commit you built. If you find a draft for this version, review it before running the workflow again.
5. Mark the release as the latest stable version and select **Publish release**. In an older copy of Modex, choose **Settings → Software updates → Check for updates**. Verify the notes, download, and restart.

The updater queries the latest stable release of `TiiJeiJ8/Modex` and verifies the asset’s `digest` from GitHub. If the SHA-256 digest is missing, the filename differs from `Modex.exe`, or the file exceeds 128 MiB, the app reports that the release lacks a verifiable package.
