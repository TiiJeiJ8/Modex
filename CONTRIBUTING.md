# Contributing to Modex

**English** · [简体中文](docs/CONTRIBUTING_CN.md) · [Documentation](README.md#documentation)

We welcome bug reports, documentation improvements, and code contributions. Please read the [code of conduct](CODE_OF_CONDUCT.md) before joining a discussion.

## Report a problem

Search [existing issues](https://github.com/TiiJeiJ8/Modex/issues) first. Use the [bug report form](https://github.com/TiiJeiJ8/Modex/issues/new?template=bug_report.yml) to describe the steps, expected and actual results, Modex and Codex versions, Windows version, and mobile browser. Reproduce the issue in a sample project where possible. Redact QR codes, pairing codes, private addresses, chats, and personal paths. Report security issues through the [private reporting process](SECURITY.md).

For a [feature request](https://github.com/TiiJeiJ8/Modex/issues/new?template=feature_request.yml), describe the task, the current limitation, and the outcome you want.

## Submit a change

1. Create a branch from `main` and follow the [development setup](docs/DEVELOPMENT.md).
2. Keep changes focused on the issue. Update both the Simplified Chinese and English interface text. For protocol changes, check older data and reconnection behavior.
3. Maintain public documentation in pairs. Use the base filename for English. Keep all Simplified Chinese guides, including the README and community documents, under `docs/` with the `_CN.md` suffix. Check both indexes when changing links. Release notes use two language sections in one file. See [Build and release](docs/BUILD.md).
4. Follow the [testing guide](docs/TESTING.md). When fixing a regression, include a test that reproduces it.
5. Review `git diff --cached` and new files. Exclude local settings, build output, and private records.
6. Explain the motivation, user-visible changes, and test results in the [pull request template](.github/PULL_REQUEST_TEMPLATE.md). Include redacted desktop or mobile screenshots for layout changes.

By submitting a contribution, you confirm that you have the right to submit it and agree to license it under the project’s [Apache License 2.0](LICENSE).
