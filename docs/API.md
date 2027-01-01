# Browser appearance API

**English** · [简体中文](API_CN.md) · [Documentation](../README.md#documentation)

The page exposes version `1` of the appearance API as `window.modexAppearance`.

| Method | Behavior |
| --- | --- |
| `get()` | Returns the current settings |
| `update(patch)` | Changes the supplied fields |
| `subscribe(listener)` | Receives changes and returns an unsubscribe function |
| `reset()` | Restores the defaults |

```js
const appearance = window.modexAppearance
const unsubscribe = appearance.subscribe(settings => console.log(settings.theme))
appearance.update({ fontSize: 18, accent: '#5483e8' })
unsubscribe()
```

## Settings

Use **Import font** in either font picker for TTF, OTF or WOFF2 files. Imported fonts live in IndexedDB for the current site and disappear when its data is cleared. Both font fields accept the imported font ID returned by `get()` with the `local-` prefix.

The **Default** option maps to `codex` for both `font` and `codeFont`. The default font size is 15 px, the weight is 400 and the accent is `#8e8e8e`.

| Field | Accepted values |
| --- | --- |
| `theme` | `system`, `dark`, `light` |
| `font` | `codex`, `system`, `yahei`, `serif`, `mono`, `wenkai` (downloaded) |
| `codeFont` | `codex`, `consolas`, `cascadia-mono`, `cascadia-code`, `system`, `wenkai-mono` (downloaded) |
| `fontSize` | 12–24 |
| `weight` | Integer from 100 to 900 |
| `scale` | 80–150 |
| `accent` | Six-digit hexadecimal color such as `#5483e8` |
| `darkColors`, `lightColors` | Custom colors for the dark and light themes |

`update()` replaces each color group you pass in. Pass an empty object to clear the overrides for a theme. To change a single color, merge the existing values first.

```js
appearance.update({ darkColors: { ...appearance.get().darkColors, sidebar: '#202124' } })
```

## Observe a change

Run this in the console of an open Modex page to log font size changes and restore the original size.

```js
const ui = window.modexAppearance
const before = ui.get()
const stop = ui.subscribe(next => console.log(next.fontSize))
ui.update({ fontSize: 18 })
ui.update({ fontSize: before.fontSize })
stop()
```

## Modex Host WebSocket V1

The Host protocol connects the HTML interface, WebView2 panel, and paired phone to Modex-owned services. It is separate from the appearance API above. The [V1 JSON Schema](../tests/fixtures/host-websocket-v1.schema.json) defines WebSocket envelopes. The [synthetic fixtures](../tests/fixtures/host-protocol-v1.json) cover WebSocket and desktop IPC messages.

The Rust host and the Node reference host in `tests/reference/` use the same protocol fixtures. Codex App Server is a separate upstream protocol.

The Rust Host exposes pending requests in the chat view’s `approvals`. Send `approve` with `threadId`, `turnId`, `requestId`, and `decision`. Use `accept` or `decline` when available, or `cancel` when explicitly offered for a command. Extra permissions apply to the current turn. Use `answer` with `skip: true` to skip a question. For a new turn, `send` and `edit` accept `permission` (`ask`, `auto`, or `full`). Full access requires `confirmFullAccess: true`.
