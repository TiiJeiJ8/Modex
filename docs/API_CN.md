# 浏览器外观接口

[English](API.md) · **简体中文** · [文档索引](README_CN.md#文档)

页面通过 `window.modexAppearance` 提供版本 `1` 的外观接口。`get()` 读取当前设置，`update()` 修改指定字段，`subscribe()` 订阅变化并返回取消订阅函数，`reset()` 恢复默认值。

```js
const appearance = window.modexAppearance
const unsubscribe = appearance.subscribe(settings => console.log(settings.theme))
appearance.update({ fontSize: 18, accent: '#5483e8' })
unsubscribe()
```

可设置 `theme`（`system`、`dark`、`light`）、`font`（`codex`、`wenkai`、`system`、`yahei`、`serif`、`mono`）、`codeFont`（`codex`、`consolas`、`cascadia-mono`、`cascadia-code`、`system`）、`fontSize`（12–24）、`weight`（100–900 的整数）、`scale`（80–150）和 `accent`（六位十六进制颜色）。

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

应用内部的会话协议由 Host 和网页同步演进。调试连接时可从[架构](ARCHITECTURE_CN.md)中的模块入口查看实现。
