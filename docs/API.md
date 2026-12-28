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

| Field | Accepted values |
| --- | --- |
| `theme` | `system`, `dark`, `light` |
| `font` | `codex`, `wenkai`, `system`, `yahei`, `serif`, `mono` |
| `codeFont` | `codex`, `consolas`, `cascadia-mono`, `cascadia-code`, `system` |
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

The host and web interface evolve together with the internal chat protocol. To debug connections, start with the modules in [Architecture](ARCHITECTURE.md).
