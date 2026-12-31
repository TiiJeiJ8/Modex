# 配置

[English](CONFIGURATION.md) · **简体中文** · [文档索引](README_CN.md#文档)

## 网络与启动参数

在 PowerShell 中运行 `.\Modex.exe --console` 可查看实际监听地址和证书指纹。在源码模式下，将参数写在 `npm start --` 后面。

| 参数 | 含义 |
| --- | --- |
| `--lan <IPv4>` | 指定本机网卡。默认监听所有网卡，`127.0.0.1` 限制为本机 |
| `--port <端口>` | Web 端口，默认 4521。使用局域网证书时，本机窗口优先使用该端口加 2，冲突时另选端口 |
| `--hostname <名称>` | 指向本机的自定义局域网名称，需匹配证书 |
| `--cert <路径> --key <路径>` | 同时提供 PEM 证书链与私钥 |
| `--project <目录>` | 添加已有项目目录，可以多次指定 |
| `--console` | 在控制台运行 |
| `--shared-port <端口>` | Codex 回环端口，默认 4522。显式指定时严格使用该值 |
| `--shared-only` | 只接入共享服务 |
| `--exit` | 请求正在运行的 EXE 退出，源码入口为 `npm run exit` |

- 默认监听 `0.0.0.0`，启动时列出本机和局域网访问地址。保存地址失效或系统无法绑定时回退到 `127.0.0.1`，仅本机可用。默认模式无法签发证书时也会切换到本机回环地址。
- 在侧栏「设置 → 网络 → 广播地址」中选择本机地址并保存。重启 Host 后生效，设置页会显示实际访问地址。启动时的 `--lan` 优先于保存值。Host 默认监听 TCP 4521，Codex 共享服务使用本机回环端口 4522。手机连不上时，检查两端网络及 Windows 专用网络的入站规则。
- 关闭主机面板时选择「直接退出」，或右键单击托盘图标选择退出。控制台模式下可输入 `q` 或 `exit` 并回车，或另开终端运行 `.\Modex.exe --exit` 或 `npm run exit`。自定义端口时在 EXE 命令后加上 `--port 端口号 --shared-port 共享端口号`。
- 最后一个已连接的 Host 退出或异常终止后，`npm run shared` 启动的共享服务会随之退出，Host 启动的 CLI 代理也会结束。可在共享服务终端输入 `q` 单独关闭它。Host 已关闭时，`npm run exit` 可清理仍在运行的 Modex 共享服务。

- `--port` 更改网页端口。`--shared-only` 只连接指定共享服务。`--shared-port` 指定共享端口。`npm run desktop` 默认使用 4522。

## 设置与数据

| 位置 | 内容 |
| --- | --- |
| `%LOCALAPPDATA%\Modex\network.json` | 保存的网络设置 |
| `%LOCALAPPDATA%\Modex\devices-<port>.json` | 按网页端口保存「自动发现」下的设备授权 |
| `%LOCALAPPDATA%\Modex\host-id` | 固定地址使用的设备标识 |
| `%LOCALAPPDATA%\Modex\updates.json` | 桌面端的自动检查、检查间隔、自动安装和检查记录 |
| `%LOCALAPPDATA%\Modex\certificates\root` | 本地 CA 证书与私钥 |
| `%LOCALAPPDATA%\Modex\WebView` | Windows 窗口的浏览器数据 |
| 当前浏览器的站点存储 | 外观、语言、草稿、阅读位置和本地收藏 |

开发时可通过 `MODEX_CONFIG_DIR` 指向独立的 Host 配置目录。WebView2 用户数据和证书仍保存在 `%LOCALAPPDATA%\Modex` 下。更换设备 ID 或端口后，请重新确认主屏幕入口。

## 更新偏好

在原生窗口的「设置 → 关于 → 软件更新」中调整。自动检查默认开启，间隔可选 1、6、24 小时，默认 6 小时。自动更新默认关闭。关闭自动检查后仍可手动检查，自动更新选项决定检查到新版时是否自动下载并在退出时安装。
