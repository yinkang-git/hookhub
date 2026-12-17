# HookHub

独立的 GitHub Webhook 转发中心。v0.1 只收取明确支持的事件、验签、持久化并向已注册的执行器交付结构化通知。示例执行器只打印信号类型并确认收件，不运行命令、不唤醒模型、不改 GitHub。收到通知不等于获得派工权限。

- GitHub：HTTPS 反代到回环服务的 `POST /webhooks/<repo-key>`，每仓库独立 secret。
- 执行器：同一个 HTTPS 入口，出站轮询 `POST /v1/workers/<worker-id>/claim`，用独立 token 鉴权；`POST /v1/workers/<worker-id>/ack` 确认。
- 状态：SQLite，持久化精简事件；重复按仓库和投递 ID 或原始请求体摘要去重。短租约到期可重新领取，处理者应以信号 ID 幂等；不是只交付一次。多次失败进入 dead 状态。此版暂无队列管理 UI。
- 只支持授权维护者按数字用户 ID 给开放 Issue 加就绪标签，以及已提交的开放 PR 修订型 Review 信号。Review 始终携带 `requiresHumanConfirmation`，此版没有授权开工能力；接真正执行器前须增加可信 GitHub 状态复核和独立人工授权。
- 此版不托管 GitHub PAT，不提供 GitHub 写入、克隆、推送或执行命令；不要配置生产 Release hook。

## 本地验收

Node.js 24 或以上，无第三方依赖：`npm test`。测试会启动本机 HTTP，使用模拟签名、临时 SQLite 和独立执行器身份。真实 eBoy Webhook 另行验收。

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

ID 必须替换为 GitHub 的仓库 / 维护者**数字 ID**，并确认匹配测试仓库。每仓库 secret、每执行器 token 都应分别由密码学安全随机数生成器生成 32 字节并用小写十六进制表示。执行器 token 只给对应执行器；中心配置只放其 SHA-256 摘要，哈希输入是 64 字符 token 的原始 ASCII 文本，不含换行。禁止把实际配置、token 或状态库提交进仓库。注销执行器：从私有配置移除后重启中心。

```sh
HOOKHUB_CONFIG="$PWD/hub.json" HOOKHUB_STATE="$PWD/state/hub.sqlite" npm start
```

先建 `state/` 并限制权限为 0700。示例执行器通过环境注入 `HOOKHUB_WORKER` 与 `HOOKHUB_WORKER_TOKEN`，用 `npm run demo-worker -- --once` 拉取一次；省略 `--once` 持续轮询。生产凭据不要硬编码在命令、终端历史或业务 Agent 环境里。

## 可选部署配置

复制 `deploy/service.env.example` 为管理员控制的 `/etc/hookhub/service.env`，只填主机所需的项。不要把真实环境文件提交进仓库。

| 配置 | 行为 |
| --- | --- |
| `HOOKHUB_NODE` | Node 24+ 的绝对路径，默认 `/usr/bin/node` |
| `HOOKHUB_PORT` | 服务端口，默认 `3192` |
| `HOOKHUB_WEBHOOK_BIND` | 默认空。只有容器反代无法访问回环时，才显式设为宿主机专用内网接口的 RFC 1918 IPv4。新增监听只接受 Webhook，健康检查和执行器接口仍只在回环。不接受公网 IP、域名或通配地址。 |

公网域名、TLS、公开路径和转发目标属于反代配置，不写到 HookHub 代码里。反代只放行所需的 Webhook 路由，保留原始请求体和签名头，限制请求大小及速率，不在代理日志写正文或鉴权头。启用桥接网段监听前，还应限制只有反代可访问该端口。不要与生产 Release 入口共用路径或 secret。

## 隔离主机部署（供维护者验收，未自动安装）

1. 由管理员创建专用无登录用户和同名组 `hookhub`，不授予 sudo、Docker 组、业务数据或 Yip 权限。使用[按提交部署与回滚手册](deploy/RELEASES.md)先准备管理员持有的版本快照，系统服务从 `/opt/hookhub/current` 启动。如果 Node 24 不在 /usr/bin/node，把实际绝对路径写进 /etc/hookhub/service.env 的 HOOKHUB_NODE；不要改全局 Node。将私有配置放到管理员控制的 `/etc/hookhub/hub.json`，权限 0600。
2. 按版本部署手册安装 `deploy/hookhub.service` 和 `deploy/hookhub.slice`，检查前者使用专用用户、后者有独立 CPU / 内存限制。已有平铺部署须走手册的首次迁移步骤，不要直接覆盖后重启。服务默认只监听 `127.0.0.1:3192`，SQLite 保存在独立状态目录。systemd 通过 `LoadCredential` 交付配置，仓库的启动脚本会在 0700 的临时运行目录中生成一份 0600 配置；不放宽手动配置文件的权限检查。运行目录由 systemd 在服务停止后清理。
3. 先检查 loopback 的 `GET /healthz`，再由维护者到 **eBoy** 注册新 Hook，Content type 选 JSON，只订 Issues 和 Pull request reviews。测试前只注册无执行权限的示例执行器。
4. 验收：ping 成功；加就绪标签产生一条信号；重投不重复；错误身份不能领；Review 只产生待人工确认信号，不触发代码执行。保存脱敏交付记录；未达到全部边界前不接 Yip。
5. 回退：停用 eBoy 的测试 Hook，停止专用服务。保留私有状态库供核对，不动既有生产服务。

## 正式公网部署

正式部署必须通过容器 Nginx。请使用 [正式部署手册](deploy/PRODUCTION.md)，把域名、证书和内部地址留在服务器本地配置。

## 容器化 Nginx 接入 eBoy（历史验收资料）

公网接入与服务器本地部署分开执行。参考 [Nginx 配置模板与 eBoy 真实验收](deploy/nginx/README.md)。仓库只提供配置片段，不自动修改现有站点、启动真实 Agent 或启用 GitHub Webhook。
