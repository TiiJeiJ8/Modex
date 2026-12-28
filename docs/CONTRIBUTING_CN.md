# 贡献指南

[English](../CONTRIBUTING.md) · **简体中文** · [文档索引](README_CN.md#文档)

欢迎提交问题、改进文档或贡献代码。参与讨论前请阅读[行为准则](CODE_OF_CONDUCT_CN.md)。

## 反馈问题

先搜索[现有问题](https://github.com/TiiJeiJ8/Modex/issues)。使用[缺陷报告模板](https://github.com/TiiJeiJ8/Modex/issues/new?template=bug_report_CN.yml)提供复现步骤、预期和实际结果、Modex 与 Codex 版本、Windows 版本和手机浏览器。请用示例项目复现，遮挡二维码、配对码、私有地址、会话和个人路径。涉及安全问题时使用[私密报告流程](SECURITY_CN.md)。

提交[功能建议](https://github.com/TiiJeiJ8/Modex/issues/new?template=feature_request_CN.yml)时，请描述使用场景、目前的限制和预期结果。

## 提交变更

1. 从主分支创建主题分支，按[开发环境](DEVELOPMENT_CN.md)安装依赖。
2. 将修改限制在本次问题涉及的模块。界面文本同时维护简体中文和英文。变更协议时检查历史数据和重连场景。
3. 公开文档按语言成对维护。英文版使用原文件名，中文 README、社区文档和使用指南统一放在 `docs/` 下，文件名加 `_CN.md` 后缀。修改链接时核对两个版本的文档索引。发布说明在同一文件中维护中英文两个小节，格式见[构建与发布](BUILD_CN.md)。
4. 按[测试说明](TESTING_CN.md)验证，修复回归时补上能复现该问题的测试。
5. 审阅 `git diff --cached` 和新增文件，排除本地配置、构建产物和私人记录。
6. 可使用[中文 Pull Request 模板](../.github/PULL_REQUEST_TEMPLATE/PULL_REQUEST_TEMPLATE_CN.md)说明动机、用户可见变化和测试结果。涉及布局时附上脱敏的桌面或手机截图。

提交贡献即表示你有权提交该内容，并同意依据项目的 [Apache License 2.0](../LICENSE) 提供贡献。
