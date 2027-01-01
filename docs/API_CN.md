# 浏览器外观接口

[English](API.md) · **简体中文** · [文档索引](README_CN.md#文档)

页面通过 `window.modexAppearance` 提供版本 `1` 的外观接口。`get()` 读取当前设置，`update()` 修改指定字段，`subscribe()` 订阅变化并返回取消订阅函数，`reset()` 恢复默认值。

```js
const appearance = window.modexAppearance
const unsubscribe = appearance.subscribe(settings => console.log(settings.theme))
appearance.update({ fontSize: 18, accent: '#5483e8' })
unsubscribe()
```

界面字体和代码字体的「默认」选项对应 `font` 和 `codeFont` 的 `codex` 值。默认字号为 15 px，字重为 400，强调色为 `#8e8e8e`。

在「设置 → 外观」下载后，界面字体可选 `wenkai`，代码字体可选 `wenkai-mono`。下载的字体文件由主机共享，每台设备单独选择。

在字体列表中点「导入本地字体」可选择 TTF、OTF 或 WOFF2 文件。导入的字体保存在当前站点的 IndexedDB 中，清除站点数据会移除它们。界面和代码均可使用通过 `get()` 取得的 `local-` 开头的字体 ID。

可设置 `theme`（`system`、`dark`、`light`）、`font`（`codex`、`system`、`yahei`、`serif`、`mono`）、`codeFont`（`codex`、`consolas`、`cascadia-mono`、`cascadia-code`、`system`）、`fontSize`（12–24）、`weight`（100–900 的整数）、`scale`（80–150）和 `accent`（六位十六进制颜色）。

`darkColors` 和 `lightColors` 分别保存深色和浅色主题的自定义颜色。`update()` 会替换传入的整组颜色，传入空对象可清除该主题的自定义颜色。只修改一项时可先合并已有值，例如 `appearance.update({ darkColors: { ...appearance.get().darkColors, sidebar: '#202124' } })`。

## 使用示例

在已打开 Modex 的页面中执行以下代码，即可临时监听外观变化并恢复初始字号。

```js
const ui = window.modexAppearance
const before = ui.get()
const stop = ui.subscribe(next => console.log(next.fontSize))
ui.update({ fontSize: 18 })
ui.update({ fontSize: before.fontSize })
stop()
```

## Modex Host WebSocket V1

Host 协议连接 HTML 前端、WebView2 面板、已配对手机与 Modex 自有后台。它与上面的外观接口分开记录。[V1 JSON Schema](../tests/fixtures/host-websocket-v1.schema.json) 定义 WebSocket 消息结构，[合成测试样例](../tests/fixtures/host-protocol-v1.json) 覆盖 WebSocket 和桌面 IPC 消息。

Rust 主机和 `tests/reference/` 下的 Node 对照主机共用同一组协议样例。Codex App Server 是独立上游协议。

Rust Host 在会话视图的 `approvals` 中提供待审批请求。用 `approve` 发送 `threadId`、`turnId`、`requestId` 和 `decision`。按请求允许的选项提交 `accept`、`decline` 或命令明确提供的 `cancel`。额外权限只对本轮生效。用 `answer` 加 `skip: true` 跳过提问。新一轮的 `send` 和 `edit` 接受 `permission`（`ask`、`auto`、`full`），`full` 需要 `confirmFullAccess: true`。
