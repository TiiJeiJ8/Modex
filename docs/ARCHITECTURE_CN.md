# 系统架构

[English](ARCHITECTURE.md) · **简体中文** · [文档索引](README_CN.md#文档)

```mermaid
flowchart LR
  W[Windows 启动器] -->|启动和退出| H[Rust Host]
  V[WebView2 主窗口] -->|HTTP 回环| H
  M[手机与 PWA] -->|HTTPS 和 WSS| H
  H -->|WebSocket| S[Codex 共享服务]
  H -->|本机代理| C[CLI 服务]
  H -->|查询和下载| R[GitHub Releases]
  H -->|已验证的程序| U[退出后安装进程]
```

## 启动与生命周期

- `build/build.rs` 只打包前端资源和许可声明。`build/src/main.rs` 启动 Tokio 服务线程和 WebView2 窗口，隐藏托盘窗口时尝试挂起 WebView2，后台会话继续运行。
- `build/src/host.rs` 按用户、角色和端口管理控制通道。重复启动发出显示窗口请求。共享服务通过初始化握手确认可用。默认共享端口被其他服务占用时，Host 会切换到空闲端口并更新会话连接地址。
- `build/src/rpc.rs` 启动 Codex 子进程。Host 退出时关闭会话、网络广播、监听器和自有子进程。

## 设备与信任边界

`build/src/host.rs` 管理 HTTP 路由、WebSocket 消息、配对和设备授权。本机窗口使用回环地址和短期启动链接，配对设备使用一次性凭证。Host 校验来源、设备和动作权限。更新管理要求原生窗口身份。终端执行和创建项目要求本机连接。

局域网使用 HTTPS。设备以固定的主机标识发布 mDNS 服务。手机依赖系统解析固定名称，并通过健康检查核对标识。换网时 Host 刷新可用地址、证书和广播。配对设备的持久化授权按主机和端口记录，到期或撤销后重新配对。

## 会话与前端

- `build/src/rpc.rs` 负责 Codex 协议初始化、请求匹配、超时和断线处理。`build/src/native.rs` 合并历史轮次和实时事件，`build/src/catalog.rs` 提供项目与会话列表。
- `build/src/uploads.rs` 和 `build/src/views.rs` 处理附件和会话资源。`build/src/monitor.rs` 监控任务变化并维护设备通知。
- `web/app.js` 管理连接和当前会话。消息由 `web/transcript.js` 和 `web/markup.js` 渲染，公开的执行摘要由 `web/progress.js` 更新。原始文本用于复制和编辑。
- `build/src/session.rs` 根据设备和会话路由操作。`build/src/decisions.rs` 保存提问记录，`web/timeline.js` 将历史与实时进度整理为按轮次显示的执行记录。
- `build/assets.mjs` 从网页入口收集依赖，生成静态资源清单和离线缓存版本。`web/sw.js` 缓存应用界面和扫码组件。新增静态资源时同时检查 Host 的路由表、打包清单和离线缓存。

## 更新

原生面板向 Host 发送检查、下载或安装请求。Host 从固定仓库获取稳定版元数据，检查版本、文件名、来源、长度和 SHA-256。更新程序在当前 EXE 旁暂存，后台安装进程等待启动器退出，再核对原文件和下载摘要，备份并替换目标。手动重启沿用原启动参数，若新进程无法启动则尝试恢复备份。详见[构建与发布](BUILD_CN.md)。
