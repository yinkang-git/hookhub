# 远程执行器 WebSocket v1

HookHub 只推送信号，不执行代码。开发机上的客户端主动出站，不需要监听端口、SSH 隧道或 HookHub checkout。服务端如何启用，见[生产入口](PRODUCTION.md#可选远程执行器-websocket)。

1. 用 `hh → 2` 添加执行器，保存一次性显示的令牌；已有执行器可继续使用。默认订阅登记时的仓库。
2. 用 `hh → 5 → 8` 为同一执行器替换完整的 WebSocket 订阅列表，如 `repo-a repo-b`。输入 `-` 关闭该身份的 WebSocket 访问。订阅热生效，不需重启，不会改变原有回环 HTTP 执行器的主仓库权限。要禁用两种方式，整体注销该执行器。
3. 向客户端提供公网入口、执行器 ID 和本机安全保存的令牌。连接 `wss://<公网入口>/v1/ws/workers/<worker-id>`，握手头为 `Authorization: Bearer <token>`。不在 URL 或提示词里放 token。仅支持能设置握手请求头的原生客户端，不接收带浏览器 Origin 的握手。配对链接和 Pi 适配器不是这一版的功能。

## 消息

- 服务端发送 `{"type":"ready","protocol":1}`，随后在线时推送，离线事件留在队列。
- 投递形如 `{"type":"delivery","id":17,"lease":"<uuid>","expiresAt":1780000000000,"attempt":1,"repo":"repo-a","signal":{"kind":"issue-ready-signal","repositoryId":123,"issue":42}}`。Review 则是 `review-signal`，只包含仓库 ID、PR 号、Review ID、提交 SHA 以及 `requiresHumanConfirmation:true`，不含原文。Review 到达不授权修改；开工前须复核当前 GitHub Issue 开放、标签和授权。
- 客户端可靠保存或处理通知后发 `{"type":"ack","id":17,"lease":"<同一个 uuid>","outcome":"done"}`；无法处理可用 `retry`。服务端发 `{"type":"receipt","id":17,"ok":true}`，拒绝无效回执时 `ok:false`。这里的 done 是收件完成，不能当作开发完成。
- 同一个信号只有一个有效租约；同一执行器同时只允许一个连接、一个待确认投递。断线后客户端退避重连；未确认的信号在租约到期后可重投（按 Hub 和信号 `id` 幂等处理）。HTTP 与 WebSocket 共用队列，不复制事件；两个执行器订阅同一库是竞领，不是广播。
- 改订阅会按最新范围投递。如果未确认的投递已超出授权，或凭据被撤销/轮换，服务端关闭连接；已发出的信息不能撤回。客户端对 401 或策略关闭应重新核对授权，而不是持续重试。
