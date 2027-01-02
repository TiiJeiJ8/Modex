# Build and release

**English** · [简体中文](BUILD_CN.md) · [Documentation](../README.md#documentation)

## Build locally

On Windows x64, install Node.js 22.16+, stable Rust and the **Desktop development with C++** workload for Visual Studio. From the repository root, run the following commands. Cargo uses `build/Cargo.lock` to pin its dependencies.

```powershell
npm ci
npm run typecheck
npm test
npm run build:exe
Get-FileHash .\dist\Modex.exe -Algorithm SHA256
```

The build produces `dist\Modex.exe` with the Rust host, web interface, and third-party notices. See [Installation and pairing](INSTALLATION.md) for runtime requirements. After checking startup and pairing, test the window, system tray, automatic update checks, and shutdown.

The production frontend in `web/` uses strict TypeScript with `allowJs: false`. `npm run typecheck` runs `tsc` across the DOM, classic script, Worker and Service Worker configurations with `noEmit`. Runtime imports keep the `.js` extension. For `web/storage.ts`, an import of `./compat.js` resolves to `web/compat.ts` during checking and `/compat.js` at runtime.

During the build, `build/build.rs` runs `build/assets.mjs` with Node.js. Starting at `web/index.html`, it follows references in pages, modules, stylesheets, workers, and the web app manifest, including fonts and icons. Link new assets from an existing entry point and map third-party URLs in `build/assets.mjs`. `compileAssets()` uses esbuild to transform each reachable TypeScript file to JavaScript targeting Chrome 90 and Safari 15. `startup`, `collections`, `diagram` and `sw` use IIFE output, while modules and the font Worker use ESM. Runtime JavaScript references form the static routes and content-versioned offline cache list. Cargo stores the emitted files, `assets.json` and `app.tar.gz` in its own `OUT_DIR`; it never writes generated scripts into `web/`. The Node reference host serves bytes from the same compiler. `tests/assets.test.mjs` and `tests/frontend-coverage.test.mjs` check compilation, reachability, source coverage and strict configurations separately.

## What triggers a build or release?

| Action | Result |
| --- | --- |
| Run `git commit` locally | Saves a local commit |
| Open, reopen, or push changes to a pull request, push to `main`, or run [CI](../.github/workflows/ci.yml) manually | Runs strict TypeScript checks, tests, JavaScript syntax checks, a Rust formatting check, and a Windows build |
| Push only a `vX.Y.Z` tag | Neither workflow runs |
| Push to `main` in `TiiJeiJ8/Modex` or manually run [Draft Windows release](../.github/workflows/release.yml) on that branch | Compares the newest bilingual release note with published versions and, if eligible, tests, builds, and creates or refreshes a release draft |
| Select **Publish release** in Releases | Publishes the release. Clients check for the latest stable version on their next update check |

The workflow compares the highest numeric version in `docs/releases/vX.Y.Z.md` with the highest published stable version on GitHub. It builds if the notes are newer and that version is not published. If a draft already exists for that version, the workflow updates its target commit, notes, `Modex.exe`, and `Modex.exe.sha256`, leaving other attachments in place. Otherwise it creates a draft. The workflow does not update published releases or publish drafts automatically.

## Write release notes

The app reads the body of the latest stable GitHub release. In `docs/releases/vX.Y.Z.md`, put English first and Simplified Chinese second. Use level-three headings to group changes and list one user-visible change per bullet.

```markdown
## English

### Fixes

- Fixed stale messages on mobile after editing a prompt.

## 简体中文

### 修复

- 修复编辑消息后手机仍显示旧内容的问题。
```

The workflow uses the file as the draft release body. You can edit the draft on GitHub before publishing. The updater shows only the current interface language and renders level-three headings and bullet lists. Other text is shown as plain text, not HTML. Each language section ends at the next level-one or level-two heading. A missing translation produces a message in the selected language.

## Publish a Windows release

1. Write `docs/releases/vX.Y.Z.md` using the [bilingual example](releases/v0.1.1.md). Merge the source and notes into `main`. The workflow sets the npm and Cargo versions for the build from the note filename without committing version changes. No tag is needed in advance.
2. Check **CI** and **Draft Windows release** under **Actions**. To retry, run the draft workflow manually on `main`. If an existing tag points to a different commit, the workflow fails rather than moving the tag.
3. Wait for the draft workflow to finish successfully, then open the draft under **Releases**. Review both sections, check `Modex.exe` and `Modex.exe.sha256`, and try the executable. A later draft build overwrites the notes, so make any changes you want to keep in the repository.
4. Mark the release as the latest stable version and select **Publish release**. In v0.1.0, choose **Settings → Software updates → Check for updates**. In v0.1.1, open **Settings → About → Software updates** and select **Check for updates**. Verify the notes, download, and restart.

The updater queries the latest stable release of `TiiJeiJ8/Modex` and verifies the asset’s `digest` from GitHub. If the SHA-256 digest is missing, the filename differs from `Modex.exe`, or the file exceeds 128 MiB, the app reports that the release lacks a verifiable package.
