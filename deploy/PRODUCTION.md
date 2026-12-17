# 生产部署与公网入口

按[版本部署手册](RELEASES.md)安装并启动 HookHub。运行服务使用独立的非 root 用户和 systemd slice；监听只在服务器本地 `/etc/hookhub/service.env` 配置，示例见 [service.env.example](service.env.example)。

- `HOOKHUB_PORT`：内部端口，默认 `3192`，同时用于回环与可选私网监听。
- `HOOKHUB_WEBHOOK_BIND`：留空就只监听 `127.0.0.1`；需要在私网或容器桥接上接收 Webhook 时，填宿主机明确持有的 RFC 1918 IPv4。私网监听只接受 Webhook，不提供健康或执行器接口，不接受公网地址或通配地址。

**部署和回滚不配置反向代理。** 如果 GitHub 需要从公网投递，由服务器管理员单独管理可达的 HTTPS 入口，可使用 Nginx 或其他网关。只转发所需的 `POST /webhooks/<repo-key>`，保留请求体和签名头，限制请求大小和速率；只让受信的代理访问内部端口，不把内部监听、健康检查或执行器接口直接发布到公网。真实域名、地址、证书、凭据不提交到 Git。

部署成功只意味着运行版本和回环健康正确。启用公网入口后另行用隔离测试仓库验证 GitHub 投递，不要与生产 Release 共用回调路径或 secret。
