# 生产环境：HookHub 与 HTTPS 入口

[契约 v2](CONTRACT.md) 是边界定义，[版本部署](RELEASES.md) 负责安装和回滚服务。HookHub 不申请证书，不改 DNS 或防火墙，不管理任何代理的配置或进程。

## HookHub 侧

- 服务器本地 `service.env` 可设置 `HOOKHUB_PORT`；默认服务是回环 HTTP。根据需要设置 `HOOKHUB_WEBHOOK_BIND` 增加私网 Webhook 监听。额外地址不提供 `/healthz` 或执行器 API。
- 原生代理、容器代理或其他网关由部署方自选。公网 Webhook 必须使用部署方管理的 HTTPS 入口，不直接发布应用 HTTP 端口。
- 入口只公开必要的 `POST /webhooks/<repo-key>`，原样转发正文和 `X-GitHub-Event`、`X-GitHub-Delivery`、`X-Hub-Signature-256`，并对请求体和请求速率设限。禁止把健康检查或执行器接口暴露到公网；不要记录正文或鉴权头。
- [Nginx 参考片段](nginx/README.md) 只展示转发边界，不包含任何站点网络参数和防护取值。启用公网入口后，用隔离仓库验收真实投递，确保签名、去重和队列符合预期。本机健康通过并不证明公网可达。
