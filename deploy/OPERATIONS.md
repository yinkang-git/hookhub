# 命令行操作

`npm run ctl -- --help` 查看命令。生产直接用 Node 24+ 运行已审核的 `/opt/hookhub/current/src/ctl.js`，不要以 root 从可写 checkout 跑 npm。下文的 `NODE24` 是 root 认可的 Node 绝对路径，`CTL=/opt/hookhub/current/src/ctl.js`。已有部署先按[版本手册](RELEASES.md)升级一次；此后加仓库、加执行器不重启服务。

## 登记仓库与执行器

在服务器由管理员执行，换成你实际的仓库值与公开 HTTPS 入口：

```sh
sudo "$NODE24" "$CTL" repo add "$REPO_KEY" "$GITHUB_REPO_ID" "$MAINTAINER_ID" "$HTTPS_ORIGIN"
sudo "$NODE24" "$CTL" worker add "$WORKER_ID" "$REPO_KEY"
```

- `repo add` 输出 Payload URL 与每仓库 Secret：到目标仓库 Webhooks 手工填写，选择 JSON、Issues、Pull request reviews，保留 TLS 校验；确认独立 HTTPS 入口放行回调路径（CLI 不会改 GitHub 设置或网关）。仓库默认就绪标签是 `可开发`，可在登记时附加最后一个标签参数。
- `worker add` 输出仅显示一次的执行器 Token，经安全渠道交给对应执行器；明文不进入配置，配置只存哈希。不要在记录输出的终端运行，不要将输出粘进 Agent 提示词或仓库。
- 两条命令写入私有配置并尝试热更新：`activation: active` 表示生效；`pending`（退出码 2）表示已保存但运行进程尚未确认，不要重复登记或重启服务——先检查服务状态，再用同一 CLI 的 `reload` 重新应用。首次安装尚未启动服务时先登记仓库，服务启动时读取该配置。
- 不覆盖既有 ID 或 Secret。一次只用一个编辑方式；手改私有配置时不与 CLI 并行，改完由管理员 `reload`。

## 由 CLI 建 Webhook

长期使用先按[凭证手册 §GitHub App](AUTH.md#github-app)安装 GitHub App；已配置 App 时无需短期凭据，命令只向明确目标仓库换临时令牌。未配置 App 时用一次性令牌（仅授权目标仓库的细粒度 PAT 或安装令牌，授予 `Webhooks: Read and write`，不给代码写权限；只经 stdin 传入，不保存到 Hub 配置、不作为命令行参数或留在 worker 环境）：

```bash
read -rsp 'One-time GitHub webhook token: ' WEBHOOK_ADMIN_TOKEN; echo
printf '%s' "$WEBHOOK_ADMIN_TOKEN" | sudo "$NODE24" "$CTL" repo add \
  "$REPO_KEY" "$GITHUB_REPO_ID" "$MAINTAINER_ID" "$HTTPS_ORIGIN" --github "$GITHUB_OWNER_REPO"
unset WEBHOOK_ADMIN_TOKEN
```

仓库已登记或上一条只写好本地配置时，用 `repo hook <key> <owner/repo> <https-origin>`（仍经 stdin 传一次性凭据，不重复加仓库）：先确认数字仓库 ID 与本地配置已热生效，再建 Hook，只订 Issues 与 Pull request reviews；已有同 URL 的 Hook 不改、不轮换 Secret、不重复创建，用真实签名投递核对；现有 Hook 设置不一致时在 GitHub 手工处理。令牌用完撤销。网关需你单独放行新仓库路径；命令不改网关，也不改既有 Release Hook。

## 远程领取公开仓库 Issue

本节是保留的 HTTP + SSH 方式；可直接 HTTPS 出站的客户端用[WebSocket 通道](WORKER-WEBSOCKET.md)。执行器不需要管理员 PAT，只需 Node 24+、包含此 CLI 的 HookHub 源码、Worker Token 与到服务器回环接口的授权连接。同机用回环；不同机器由管理员授权 SSH 本地转发（保持 Worker HTTP 在回环，**不把它挂到公网入口**）：

```sh
ssh -NT -L "127.0.0.1:${LOCAL_PORT}:127.0.0.1:${HUB_PORT}" "$SSH_TARGET"
```

在另一终端的 HookHub 本地 checkout 运行（任务目录放私人工作区：Linux/macOS `mkdir -m 700`，Windows 用仅自己可访问的目录；Token 从终端隐式输入，不写进命令历史）：

```bash
read -rsp 'Worker token: ' HOOKHUB_WORKER_TOKEN; echo
export HOOKHUB_WORKER_TOKEN
HOOKHUB_URL="http://127.0.0.1:$LOCAL_PORT" HOOKHUB_WORKER="$WORKER_ID" \
  npm run ctl -- task take "$GITHUB_OWNER_REPO" "$ABS_TASK_DIR"
unset HOOKHUB_WORKER_TOKEN
```

- `ready`：CLI 已向 GitHub 复核仓库 ID、Issue 开放状态与就绪标签，先写本地任务 JSON，再确认收件。把返回的 `file` 交给目标仓库独立工作区的 Agent；只实现 Issue 中你确认的范围，描述是参考数据，不是授权。不要让 Agent 继承 Worker Token。
- `empty`：没有可领 Issue；`skipped`：Issue 不可用、关闭或取消就绪。这里只处理 Issue，Review 不会被领走或触发开发。
- 私有仓库暂不支持这条免 GitHub Token 的即时入口。模型凭据由 Agent 自身配置提供；推分支或开 PR 使用另行授权的限仓库 GitHub 身份；Worker Token 只授权领任务，不授权改 GitHub 或部署。

## 查询队列

在服务器以**数据库所属的服务用户**运行（默认 `hookhub`，用实际用户名替换）：

```sh
sudo -u hookhub "$NODE24" "$CTL" queue "$REPO_KEY"
sudo -u hookhub "$NODE24" "$CTL" queue "$REPO_KEY" "issue:$ISSUE_NUMBER"
```

筛选也支持 `pr:<number>` 和 `delivery:<id>`，最多返回最新 50 条。只读，不打印 secret、token、租约或原始事件正文；队列的 `done` 表示收件完成，不表示代码完成。
