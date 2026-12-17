# eBoy 的 HTTPS Webhook（容器化 Nginx）

本目录只提供可审查的配置片段。它不安装、不启动、不 reload Nginx，不写 GitHub 设置，也不改生产 Release 路由。服务器 HTTPS 域名、TLS 证书与上游地址全部由维护者配置；仓库内没有真实密钥或域名。

## 分清两侧的地址

| 配置位置 | 填什么 |
| --- | --- |
| HookHub 的 `/etc/hookhub/service.env` | 若 Nginx 是桥接容器，用 `HOOKHUB_WEBHOOK_BIND` 指定该容器实际能访问的、宿主机已经拥有的 RFC 1918 IPv4；默认回环保持不变。 |
| Nginx 配置 | 上游是上一步实际确认的宿主机 IP 与内部端口；HTTPS 域名和证书留在所选的 `server` 块。 |
| GitHub eBoy 设置 | Payload URL 是 `https://你的域名/webhooks/eboy`；不是上游 IP 或内部端口。 |

只读检查容器的网络模式、所连网络、宿主机地址和当前挂载的 Nginx 配置。普通桥接容器里的 `127.0.0.1` 不是宿主机回环；不要猜网关地址，也不要为此改生产容器网络或公开发布 3192。若 Nginx 确认用宿主机网络，则保留 HookHub 仅回环，使用 `127.0.0.1` 作上游。若要启用额外私网监听，先确认宿主机网络策略只允许所需反代访问那个端口；它不是公网入口。额外监听不接受执行器和健康检查端点。

## 生成并审查片段

从已审核版本运行，先将输出写入临时目录供审查，不直接覆盖现网配置：

```sh
# 先把 UPSTREAM_IP 和 UPSTREAM_PORT 设成已确认的值。
node deploy/nginx/render.mjs eboy "$UPSTREAM_IP" "$UPSTREAM_PORT" > hookhub-eboy.location.conf
```

1. 将 `http.conf` 内容**只加一次**到 Nginx 的 `http { }`，例如通过单独 include。
2. 将生成的 location 加入选定的 HTTPS `server { }`。只匹配 `POST /webhooks/eboy`，不添加根路径反代、不暴露 `/healthz` 或 `/v1/workers/`。若已有相同 location 或现有策略与之冲突，先停下来核对，不覆盖。HTTP 跳转、域名与证书由现有 HTTPS 站点负责。
3. 片段限制请求体 1 MiB，对客户端 IP 限速，传递 GitHub 三个签名/事件相关头和原始请求体，关闭此路由的访问日志、代理缓存和重试。不要启用会记录凭据或请求正文的 debug 日志。若前面还有负载均衡或 CDN，先确认只信任既有的代理来源；否则限速会按共同的代理地址计数。密钥只由 GitHub 和 HookHub 持有，Nginx 不需要密钥。
4. 维护者批准后，在实际容器里使用其生效配置运行 `nginx -t`。通过才 reload，并检查既有服务正常。不改 `/release-hook`。验证 HookHub 回环健康仍报告预期 SHA，私网监听只服务 Webhook。对新 HTTPS 路径发无签名 POST，应返回 401；检查公网未把 HookHub 的 worker 或健康接口带出。

参考：[Nginx proxy 模块](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)、[请求限速](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html)。

## 隔离回归测试

在有 Nginx 可执行文件的独立测试环境运行 `NGINX_BIN=/path/to/nginx node --test test/nginx.test.js`。它在随机回环端口启动临时代理、加载生成的片段、检查签名转发和拒绝边界，不修改已安装的 Nginx。没安装 Nginx 时，`npm test` 会显示代理集成测试跳过，不能将它当做已验证。实际部署仍须用目标容器的配置跑 `nginx -t`。

## GitHub 真实事件验收

1. [eBoy Webhooks](https://github.com/yinkang-git/eBoy/settings/hooks) 中新建独立 hook：填写实际 HTTPS URL，选择 `application/json`，保持 TLS 验证启用，填现有 eBoy 专用 secret；只订阅 **Issues** 与 **Pull request reviews**。不要复用任何生产 Hook。首次 `ping` 预期 `202` + `ignored`（已验签，不入队）。
2. 测试执行器仍在服务器回环运行，不启动真实 Agent。维护者新建临时 Issue，先不加标签，应无任务；再加 `可开发`，应产生一条 `issue-ready-signal`，让示例 worker 领取并确认一次。
3. 在 GitHub **Recent deliveries** 重投同一事件，预期 `202` + `duplicate`，示例 worker 没有第二条可领。保留投递 ID、HTTP 状态和 worker 回执，不保存密钥或原始请求体。
4. 选一个临时 PR，提交带改动意见的 **Review**（不是 PR 普通留言）。示例 worker 应看到 PR、Review ID 和该提交 SHA，以及 `requiresHumanConfirmation: true`。不执行指令。提交 Approve 不应产生修复信号。测试 PR 不必合并。
5. 完成后留出验收证据再决定是否保留测试 hook；回退时先停用这个 eBoy hook，再撤销独立 Nginx location（只在不再使用时移除对应限速 zone）。复查容器配置再 reload。若不再需要桥接入口，取消 `HOOKHUB_WEBHOOK_BIND` 后只重启 HookHub。保留 SQLite，既有生产服务不动。

参考：[创建 Webhook](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks)、[重投 Webhook](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)。
