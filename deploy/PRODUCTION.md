# 生产环境：HookHub 与 HTTPS 入口

[契约 v3](CONTRACT.md) 是边界定义（监听见 L1–L5），[版本部署](RELEASES.md) 负责安装和回滚服务。HookHub 不申请证书，不改 DNS 或防火墙，不管理任何代理的配置或进程。

## HookHub 侧

- 服务器本地 `service.env` 可设置 `HOOKHUB_PORT`；默认服务是回环 HTTP。根据需要设置 `HOOKHUB_WEBHOOK_BIND` 增加私网 Webhook 监听。额外地址不提供 `/healthz` 或执行器 API。
- 入口实现由部署方自选。公网 Webhook 必须使用部署方管理的 HTTPS 入口，不直接发布应用 HTTP 端口。
- 入口只公开必要的 `POST /webhooks/<repo-key>`，原样转发正文和 `X-GitHub-Event`、`X-GitHub-Delivery`、`X-Hub-Signature-256`，并按站点需要对请求体和请求速率设限；应用自身只拒绝超过协议上限的请求体（契约 H4：Webhook 25 MiB，执行器 HTTP 4 KiB），这不能代替入口限制。禁止把健康检查或旧 HTTP 执行器接口暴露到公网；不要记录正文或鉴权头。
- 启用 HTTPS 入口后，用隔离仓库验收真实投递、签名和去重。本机健康检查不等于公网可达。

## 可选：远程执行器 WebSocket

默认不开启。部署新版后，管理员通过 `hookhub.service` 的主机级 systemd drop-in 设置 `Environment=HOOKHUB_WS_PORT=<选定的内部端口>`，然后重启 HookHub。端口不能与 `HOOKHUB_PORT` 相同。默认只监听回环；如果代理在容器内或另有私网网络，可以另外设置 `Environment=HOOKHUB_WS_BIND=<具体私网 IPv4>`，只允许可信代理访问。不要把这些键填到发布工具解析的 `service.env`，不要直接对外开放内部端口。回滚只启停这一条独立路由和相应 drop-in，不触碰状态库与 Webhook。

公网复用已有的 HTTPS 443 入口即可。仅将 `GET /v1/ws/workers/<worker-id>` 的 WebSocket Upgrade 转到这个新监听，保留 Authorization、Upgrade、Connection 及 WebSocket 握手头。不要清除 Origin 来绕过原生执行器约束。外部使用 WSS，网关与应用之间如用明文 HTTP，只允许走回环或可信隔离网段。不要记录鉴权头、完整消息或任何凭据，不要在 URL 放 token；可在网关单独限制连接与升级频率。空闲超时留出至少 60 秒，服务端约每 20 秒发送 ping。

独立内部监听把路由隔离开，并不增加进程线程、数据库吞吐或公网带宽。首版没有新公网端口，未做容量压测。真实验收要从外部确认 WSS 握手、推送、撤权，并确认旧 HTTP、健康检查路径没有被代理出去。详见 [WebSocket 执行器协议](WORKER-WEBSOCKET.md)。

可选的 doctor 诊断通过相同的执行器专用路径发送 HTTPS HEAD（无 Upgrade）。如启用，仅额外转发这一方法到同一独立监听，保留 Authorization 和响应头 X-HookHub-Worker、X-HookHub-Subscriptions，禁用缓存，沿用鉴权头脱敏和限流。无需放开其他 HTTP 接口。仅转发 GET Upgrade 时接收器仍可工作。
