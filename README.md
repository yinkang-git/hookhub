# HookHub

部署与开发以 [HookHub 契约 v2](deploy/CONTRACT.md) 为准。

独立的 GitHub Webhook 转发中心。只收取明确支持的事件、验签、持久化并向已注册的执行器交付结构化通知。示例执行器只打印信号类型并确认收件，不运行命令、不唤醒模型、不改 GitHub。收到通知不等于获得派工权限。

- GitHub：可通过独立管理的 HTTPS 入口转发到 HookHub 的 `POST /webhooks/<repo-key>`，每仓库独立 secret。
- 远程执行器按[接入手册](deploy/WORKER-WEBSOCKET.md)主动连接独立 WSS 入口（默认关闭）。一个身份可订阅多个仓库。旧 HTTP 仅限回环，用独立 token 请求 `POST /v1/workers/<worker-id>/claim`；用 `POST /v1/workers/<worker-id>/ack` 确认。
- 状态：SQLite，持久化精简事件；重复按仓库和投递 ID 或原始请求体摘要去重。短租约到期可重新领取，处理者应以信号 ID 幂等；不是只交付一次。多次失败进入 dead 状态。HTTP 和 WSS 共享队列，多个执行器竞争领取。done 只代表收件。用 hh 查队列。
- 只支持授权维护者按数字用户 ID 给开放 Issue 加就绪标签，以及已提交的开放 PR 修订型 Review 信号。Review 始终携带 `requiresHumanConfirmation`，Issue 开工前复核当前仓库、授权、开放状态和就绪标签。Review 需另行人工确认。
- 常驻服务不保存 GitHub 写凭据，不负责克隆、推送或执行命令。操作员 CLI 可单独管理开发 Webhook，不要用它改生产 Release Hook。

## 日常操作：输入 `hh`

Linux 服务器首次升级到含 `hh` 的版本后，按[中文快速开始](deploy/QUICKSTART.md)安装入口一次。日常用中文菜单添加仓库、管理执行器、查队列或按 SHA 升级，不需要手拼管理命令。

## 最小命令行

见 [hookhubctl 操作手册](deploy/OPERATIONS.md)：登记仓库和执行器、无重启生效、查询队列，以及远程执行器领取并复核一条公开仓库 Issue。第三方代理由部署方管理。GitHub App 授权、Hook 和 Worker 的日常管理见[凭证手册](deploy/AUTH.md)。

## 本地验收

Node.js 24+，仓库内置 [ws](vendor/ws/UPSTREAM.md)，无需 npm install。Linux 运行 `npm test` 全套测试。Windows 运行 `node --test test/agent-receiver.test.js test/worker-socket.test.js`，覆盖接入提示词、收件、鉴权与重连。服务端管理、权限及发布测试依赖 Linux 语义。测试会启动本机 HTTP，使用模拟签名、临时 SQLite 和独立执行器身份。公网投递另行验收。

在私有配置文件 `hub.json`（权限 0600）登记：

```json
{
  "repositories": [
    { "id": 123, "key": "sandbox", "secret": "<64 lowercase hex>", "readyLabel": "可开发", "maintainers": [456] }
  ],
  "workers": [
    { "id": "sandbox-worker", "repo": "sandbox", "tokenHash": "<sha256 hex digest of worker token>" }
  ]
}
```

ID 必须替换为 GitHub 的仓库 / 维护者**数字 ID**，并确认匹配测试仓库。每仓库 secret、每执行器 token 都应分别由密码学安全随机数生成器生成 32 字节并用小写十六进制表示。执行器 token 只给对应执行器；中心配置只放其 SHA-256 摘要，哈希输入是 64 字符 token 的原始 ASCII 文本，不含换行。禁止把实际配置、token 或状态库提交进仓库。通过 hh 菜单 5 注销执行器，热加载后旧令牌失效。

```sh
HOOKHUB_CONFIG="$PWD/hub.json" HOOKHUB_STATE="$PWD/state/hub.sqlite" npm start
```

先建 `state/` 并限制权限为 0700。示例执行器通过环境注入 `HOOKHUB_WORKER` 与 `HOOKHUB_WORKER_TOKEN`，用 `npm run demo-worker -- --once` 拉取一次；省略 `--once` 持续轮询。生产凭据不要硬编码在命令、终端历史或业务 Agent 环境里。

## 服务器本地监听配置

复制 `deploy/service.env.example` 为管理员控制的 `/etc/hookhub/service.env`，只填主机所需的项。不要把真实环境文件提交进仓库。

| 配置 | 行为 |
| --- | --- |
| `HOOKHUB_NODE` | Node 24+ 的绝对路径，默认 `/usr/bin/node` |
| `HOOKHUB_PORT` | HookHub 内部监听端口（回环和可选私网地址共用）；留空沿用内置兼容默认值 |
| `HOOKHUB_WEBHOOK_BIND` | 默认空。需要从独立网关接收 Webhook 时，才显式填写分配给本机的 RFC 1918 IPv4。新增监听只接受 Webhook，健康检查和旧 HTTP 执行器接口仍只在回环。不接受公网 IP、域名或通配地址。 |

公网入口策略由部署方决定；公网不能直连应用 HTTP。应用只提供 Webhook 认证和路由，不执行入口请求大小限制、限速或 IP 白名单。

## 按版本部署

按[版本部署手册](deploy/RELEASES.md)准备隔离用户、systemd 和本地监听配置。部署只切换 HookHub、重启并校验运行 SHA，不管理公网入口。

若需要 GitHub 从公网投递，必须由服务器运维[独立配置 HTTPS 入口](deploy/PRODUCTION.md)，并单独测试真实投递。本机健康检查通过不代表已能从公网到达。

## 可选自动开发

默认仅通知。独立 [GitBroker](deploy/GITBROKER.md) 和 [常驻客户端](agent/AUTOMATION.md) 支持受控配对、任务授权、隔离构建与创建 PR。原接收服务无代码写权限。启用前请完成独立部署和试点验证。hh 菜单 8 查看任务，菜单 9 管理设备和审批。
