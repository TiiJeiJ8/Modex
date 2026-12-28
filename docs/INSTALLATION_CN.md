# 安装与配对

[English](INSTALLATION.md) · **简体中文** · [文档索引](README_CN.md#文档)

## Windows x64

1. 准备可启动 `app-server` 的 Codex CLI 或包含该程序的 Codex Desktop。使用 CLI 时，先在终端运行 `codex --version` 并确认可以正常使用 Codex。
2. 准备 Microsoft Edge WebView2 运行时和 Node.js 22.16 或更高版本。Modex 会依次查找 PATH、Codex 运行时缓存和 Codex Desktop 中的 Node.js。
3. 从 [Releases](https://github.com/TiiJeiJ8/Modex/releases) 下载正式版 `Modex.exe`，放到当前用户可写的文件夹。也可[从源码构建](BUILD_CN.md)。应用首次启动将服务和前端解压到 `%LOCALAPPDATA%\Modex\runtime`。

双击 `Modex.exe` 进入独立的 Windows 窗口，默认显示任务看板。初始窗口为 1440 × 920，随屏幕可用空间缩小。左侧可切换网卡、复制局域网地址、查看二维码、复制或刷新配对码和撤销设备授权。窗口较窄时，点看板左上角的网络图标展开共享面板。首次关闭时可选择「最小化到托盘」或「直接退出」，勾选「记住此次选择」后可在「设置 → 常规 → 关闭窗口时」改回「每次询问」。最小化到托盘后仍可使用手机访问，单击托盘图标可恢复窗口。

## 手机配对和证书

- **手机配对**　手机和电脑连入同一局域网，电脑共享面板优先显示「自动发现」和设备码缩写。用手机系统浏览器扫码打开固定的 HTTPS 地址，二维码携带一次性配对凭证。手动输入地址时，在「连接与证书」核对 SHA-256 指纹后输入 8 位配对码。若网络限制了组播，可在二维码下方改选手机同网段的网卡。
- **证书信任**　Modex 在 `%LOCALAPPDATA%\Modex\certificates\root` 保存本地 CA，每次启动为当前局域网地址签发新服务器证书。首次连接 iPhone 前，在电脑「连接与证书」下载 iPhone / iPad 描述文件并传到手机，核对根 CA 指纹后安装，再到「通用 → 关于本机 → 证书信任设置」为 Modex Local CA 开启完全信任，随后扫码配对。已配对设备也可在「设置 → 网络」下载描述文件或根证书。使用「自动发现」配对后，授权有效期内可以在电脑重启后恢复连接。私钥仅保存在电脑上。
- **自有证书**　也可将自己的域名在局域网中解析到电脑的 Wi-Fi 或以太网地址，使用两台设备都信任、且覆盖该域名的 PEM 证书链和私钥。将示例中的域名和文件路径替换为实际值，运行 `.\Modex.exe --hostname modex.example.com --cert .\fullchain.pem --key .\privkey.pem`。二维码会优先使用该域名。

Android 可在「连接与证书」获取根证书，在系统的证书安装设置中导入并核对指纹。受管理设备需要遵守设备提供的证书安装策略。仅信任自己控制的 Modex 主机。停用主机后可在系统设置中移除对应信任。

配对成功后，打开[主屏幕与换网说明](USER_GUIDE_CN.md#主屏幕与换网)保存固定入口。

## 本机与 Codex 接入

- **本机入口**　点「进入 Modex」在同一窗口打开聊天，启动时加上 `--ui` 可直接进入聊天。主机窗口通过只监听 `127.0.0.1` 的本机 HTTP 入口连接，自动兑换 60 秒内有效的一次性链接。默认使用 4523 端口，占用时自动选择空闲端口。在这台电脑上用浏览器访问时，点「连接与证书」查看本机地址（通常为 `http://127.0.0.1:4523`），打开后输入配对码。需要命令行控制时，运行 `.\Modex.exe --console`，输入 `m` 并回车打开聊天，输入 `b` 打开看板。
- **接入 Desktop**　在控制台输入 `d` 并回车，打开连接此共享服务的 Windows 版 Codex Desktop，应用配置目录为 `%LOCALAPPDATA%\Modex\Desktop`。普通 Desktop 窗口保存的会话可在历史中查找，实时操作需要连接到持有会话的服务。
- **接入 CLI**　可运行 `codex --remote ws://127.0.0.1:4522` 加入共享服务。Host 也会尝试连接交互式 `codex` 的本地服务。

## 启动排错

| 现象 | 处理方法 |
| --- | --- |
| 双击后回到原窗口 | 相同网页端口由一个 Host 管理。要启动第二套服务，给它指定独立的 `--port` 和 `--shared-port` |
| Host 无法监听 | 查看提示中的端口。例如用 `Get-NetTCPConnection -LocalPort 4521` 查看占用，或用 `--port 4621` 更换 |
| 共享服务找不到 Codex | 核对 `Get-Command codex` 和 `codex --version`。安装 CLI 或 Desktop 后重新启动 Modex |
| Codex 启动超时或提前退出 | 在终端运行 `.\Modex.exe --console` 查看诊断，用 `codex app-server --help` 确认当前版本可启动共享服务 |
| 指定的共享端口已占用 | 省略 `--shared-port` 时可自动改用空闲端口，也可显式指定其他端口。控制台会输出实际回退端口 |
| 手机无法打开固定地址 | 检查网络是否阻止设备互访、mDNS 和 HTTPS，改选同网段网卡可核对直连情况 |

命令行参数和退出方法见[配置](CONFIGURATION_CN.md)。
