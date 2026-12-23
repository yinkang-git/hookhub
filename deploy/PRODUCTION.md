# 生产入口与监听

边界见[契约 §监听与入口](CONTRACT.md#监听与入口)；服务安装与回滚见[版本部署](RELEASES.md)。HookHub 不申请证书、不改 DNS 或防火墙、不管理任何代理配置或进程。

## 监听配置

- `/etc/hookhub/service.env`（root 持有，键见[示例](service.env.example)）只支持下表；默认回环 HTTP 3192。`HOOKHUB_WEBHOOK_BIND` 填具体 RFC 1918 IPv4 时增加**只收 Webhook** 的私网监听，该地址不提供 `/healthz` 或执行器 API。

| 键 | 行为 |
| --- | --- |
| `HOOKHUB_NODE` | Node 24+ 的绝对路径，默认 `/usr/bin/node` |
| `HOOKHUB_PORT` | 回环端口（可选私网监听共用），留空用默认 3192 |
| `HOOKHUB_WEBHOOK_BIND` | 默认空；填本机 RFC 1918 IPv4 才增加只收 Webhook 的私网监听 |

- WebSocket 执行器监听（契约 L3）只写在 `hookhub.service` 的主机级 systemd drop-in：`Environment=HOOKHUB_WS_PORT=<内部端口>`，必要时 `Environment=HOOKHUB_WS_BIND=<具体私网 IPv4>`。端口不能等于 `HOOKHUB_PORT`，默认只监听回环。**不要**把这些键写进 `service.env`，不要直接对外开放内部端口。改后重启 HookHub；回滚只启停对应 drop-in 与路由，不触碰状态库与 Webhook。

## 公网入口

- 入口实现由部署方自选，但公网 Webhook 必须使用部署方管理的 HTTPS 入口，不直接发布应用 HTTP 端口。
- 只公开必要的 `POST /webhooks/<repo-key>`：原样转发正文和 `X-GitHub-Event`、`X-GitHub-Delivery`、`X-Hub-Signature-256`，并按站点需要设置请求体大小与速率限制。应用只实施协议上限（契约 H4：Webhook 25 MiB，执行器 HTTP 4 KiB），不能代替入口限制。
- 禁止把 `/healthz`、旧 HTTP 执行器接口（`/v1/workers/<id>/claim|ack`）或其它路径代理出去；不要记录请求正文或鉴权头。

## WebSocket 路由

默认不开启。公网复用已有 HTTPS 443 入口，仅把 `GET /v1/ws/workers/<worker-id>` 的 WebSocket Upgrade 转到 WS 监听，并保留 `Authorization`、`Upgrade`、`Connection` 与 WebSocket 握手头；不要清除 `Origin` 绕过原生执行器约束。外部使用 WSS；网关与应用之间用明文 HTTP 时只允许走回环或可信隔离网段。不要记录鉴权头、完整消息或凭据，不在 URL 放 token；可在网关单独限制连接与升级频率。空闲超时至少 60 秒（服务端约每 20 秒发送 ping）。

独立内部监听把路由隔离开，不增加进程线程、数据库吞吐或公网带宽。首版不新增公网端口、不做容量压测；真实投递与 WSS 验收要从外部确认握手、推送、撤权，并确认旧 HTTP 与健康检查路径未被代理出去。协议见 [WebSocket 执行器](WORKER-WEBSOCKET.md)。

## doctor 诊断

可选的 doctor 诊断通过同一执行器专用路径发送 HTTPS `HEAD`（无 Upgrade）：仅额外转发这一方法到 WS 监听，保留 `Authorization` 和响应头 `X-HookHub-Worker`、`X-HookHub-Subscriptions`，禁用缓存，沿用鉴权头脱敏与限流。无需放开其它 HTTP 接口；只转发 `GET` Upgrade 时 `listen` 仍可工作。

## 验收

启用入口后在隔离仓库验收真实投递、签名与去重；本机 `/healthz` 正常不等于公网可达。
