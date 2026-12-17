# Nginx 参考片段（可选，不参与部署）

本目录只展示如何在已有 HTTPS 入口转发一条 HookHub 回调。不替代实际的服务器配置；HookHub 不渲染或安装此片段，也不运行 Nginx。原生 Nginx、容器 Nginx 和其他反代均可，接入约束见[生产入口](../PRODUCTION.md)。

将仓库键、代理可达的内部地址和端口由运营方传给参考渲染器：

```sh
node deploy/nginx/render.mjs "$REPO_KEY" "$UPSTREAM_IP" "$UPSTREAM_PORT"
```

渲染器只输出文本，不写目标配置。维护者独立配置 HTTPS、请求体限制和限速，确认公共路径和源服务互通；在实际环境中审核并验证配置，不公开 worker 或健康路由。

隔离回归：`NGINX_BIN=/path/to/nginx node --test test/nginx.test.js`。测试本身创建临时 HTTP 夹具，不读取生产配置，核对原始正文签名、去重、路由隔离和由代理拦截超限请求。
