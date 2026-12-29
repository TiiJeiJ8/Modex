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
| Push to `main` in `TiiJeiJ8/Modex` or manually run [Draft Windows release](../.github/workflows/release.yml) on that branch | Compares the newest bilingual release note with published versions and, if eligible, tests, builds, and creates or refreshes a release draft |
| Select **Publish release** in Releases | Publishes the release. Clients check for the latest stable version on their next update check |

The workflow compares the highest numeric version in `docs/releases/vX.Y.Z.md` with the highest published stable version on GitHub. It builds if the notes are newer and that version is not published. If a draft already exists for that version, the workflow updates its target commit, notes, `Modex.exe`, and `Modex.exe.sha256`, leaving other attachments in place. Otherwise it creates a draft. The workflow does not update published releases or publish drafts automatically.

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

1. Write `docs/releases/vX.Y.Z.md` using the [bilingual example](releases/v0.1.0.md). Merge the source and notes into `main`. The workflow sets the npm and Cargo versions for the build from the note filename without committing version changes. No tag is needed in advance.
2. Check **CI** and **Draft Windows release** under **Actions**. To retry, run the draft workflow manually on `main`. If an existing tag points to a different commit, the workflow fails rather than moving the tag.
3. Wait for the draft workflow to finish successfully, then open the draft under **Releases**. Review both sections, check `Modex.exe` and `Modex.exe.sha256`, and try the executable. A later draft build overwrites the notes, so make any changes you want to keep in the repository.
4. Mark the release as the latest stable version and select **Publish release**. In an older copy of Modex, choose **Settings → Software updates → Check for updates**. Verify the notes, download, and restart.

The updater queries the latest stable release of `TiiJeiJ8/Modex` and verifies the asset’s `digest` from GitHub. If the SHA-256 digest is missing, the filename differs from `Modex.exe`, or the file exceeds 128 MiB, the app reports that the release lacks a verifiable package.
