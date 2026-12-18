# HookHub 命令行操作

`npm run ctl -- --help` 查看命令。生产环境直接用 Node 24+ 运行已审核的 `/opt/hookhub/current/src/ctl.js`，不要以 root 从可写的 checkout 跑 npm。下文 `NODE24` 是 root 认可的 Node 绝对路径，`CTL=/opt/hookhub/current/src/ctl.js`。已有部署先按[版本手册](RELEASES.md)升级一次，此后加仓库、加执行器不重启服务。

## 1. 登记仓库与执行器

在服务器由管理员执行，换成你实际的仓库值与公开 HTTPS 入口：

```sh
sudo "$NODE24" "$CTL" repo add "$REPO_KEY" "$GITHUB_REPO_ID" "$MAINTAINER_ID" "$HTTPS_ORIGIN"
sudo "$NODE24" "$CTL" worker add "$WORKER_ID" "$REPO_KEY"
```

- 第一条给出 Payload URL 和每仓库 Secret。在目标仓库的 Webhooks 设置里手工填写，选择 JSON、Issues、Pull request reviews，保留 TLS 校验。确认独立 HTTPS 入口放行该仓库回调路径；CLI 不会替你改 GitHub 设置或网关。仓库默认就绪标签是 `可开发`，可在登记时附加最后一个标签参数。
- 第二条给出仅显示一次的执行器 Token。仅通过安全渠道交给对应执行器。明文不进入配置；配置只存它的哈希。不要在记录命令输出的终端运行登记，也不要将输出粘进 Agent 提示词或仓库。
- 两条命令会写入私有配置并尝试热更新。看见 `activation: active` 说明已经生效；`pending`（退出码 2）表示已保存但还未确认运行进程加载。不要再登记或重启服务；先检查服务状态，再用同一 CLI 的 `reload` 让它重新应用。首次安装还没启动服务时，先登记仓库，服务启动时会读取该配置。
- 不覆盖既有 ID 或 Secret。一次只用一个编辑方式；手改私有配置时不要与 CLI 并行，改完由管理员执行 `reload`。

### 可选：由 CLI 自动建 Webhook

长期使用优先按[凭证管理手册](AUTH.md)一次性安装 GitHub App。App 已配置时，不需要重复输入短期凭据；命令只向明确目标仓库换临时令牌。下方 stdin 示例是尚未配置 App 时的兼容路径。

仓库尚未登记时，可给 `repo add` 附加 `--github owner/repo`。临时凭据只通过 stdin 交给操作员 CLI；用只授权目标仓库的细粒度 PAT 或安装令牌，授予 `Webhooks: Read and write`，不用授予代码写权限。不要把令牌保存在 Hub 配置中、作为命令参数或留在 worker 环境里。

```bash
read -rsp 'One-time GitHub webhook token: ' WEBHOOK_ADMIN_TOKEN; echo
printf '%s' "$WEBHOOK_ADMIN_TOKEN" | sudo "$NODE24" "$CTL" repo add \
  "$REPO_KEY" "$GITHUB_REPO_ID" "$MAINTAINER_ID" "$HTTPS_ORIGIN" --github "$GITHUB_OWNER_REPO"
unset WEBHOOK_ADMIN_TOKEN
```

如果仓库已经登记，或者上一条命令只写好了本地配置，重试时使用 `repo hook <key> <owner/repo> <https-origin>`，仍用 stdin 传一次性凭据，不重复加仓库。命令先确认数字仓库 ID 和本地配置已热生效，再建 Hook，只订 Issues 与 Pull request reviews。已有同 URL 的 Hook 不改、不轮换 Secret、不重复创建；请用真实签名投递核对。如果现有 Hook 设置不一致，在 GitHub 手工处理。令牌用完即可撤销。

公网入口仍由你管理。如果现有网关只转发某一个仓库路径，新仓库必须先独立放行；这条命令不改网关，也不会改已有的 Release Hook。

## 2. 远程领取公开仓库 Issue

下文是保留的 HTTP + SSH 方式。支持直接 HTTPS 出站连接的客户端也可用独立的 [WebSocket 通道](WORKER-WEBSOCKET.md)，无需 SSH 或安装 HookHub。

执行器不需要管理员 PAT。它需要 Node 24+、包含本 CLI 的 HookHub 源码、Worker Token，以及通往服务器回环接口的授权连接。同机用回环；不同机器可以由管理员授权 SSH 本地转发（保持 Worker HTTP 在回环，**不把它挂到公网入口**）：

```sh
ssh -NT -L "127.0.0.1:${LOCAL_PORT}:127.0.0.1:${HUB_PORT}" "$SSH_TARGET"
```

在另一终端的 **HookHub 本地 checkout** 运行。任务目录应位于你的私人工作区，Linux/macOS 可用 `mkdir -m 700` 创建，Windows 使用仅自己可访问的目录。Token 从终端隐式输入，不写进命令历史：

```bash
read -rsp 'Worker token: ' HOOKHUB_WORKER_TOKEN; echo
export HOOKHUB_WORKER_TOKEN
HOOKHUB_URL="http://127.0.0.1:$LOCAL_PORT" HOOKHUB_WORKER="$WORKER_ID" \
  npm run ctl -- task take "$GITHUB_OWNER_REPO" "$ABS_TASK_DIR"
unset HOOKHUB_WORKER_TOKEN
```

- `ready`：CLI 已向 GitHub 复核仓库 ID、Issue 开放状态和就绪标签，先写入本地任务 JSON，再确认收件。将返回的 `file` 作为任务资料交给**目标仓库独立工作区**里的 Pi 或其他 Agent。只允许实现该 Issue 中你已确认的范围；描述是参考数据，不是执行授权。不要让 Agent 继承 Worker Token。
- `empty`：没有可领的 Issue；`skipped`：Issue 已不可用、关闭或取消就绪。这里只处理 Issue，Review 不会被领走或触发开发。
- 私有仓库暂不支持这条免 GitHub Token 的即时入口。模型凭据由你自己的 Agent 配置提供；需要推分支或开 PR 时，使用你另行授权的、限定仓库的 GitHub 身份。Worker Token 只授权领任务，不授权改 GitHub 或部署。

## 3. 查询队列

在服务器以**数据库所属的服务用户**运行（默认 `hookhub`，用实际用户名替换）：

```sh
sudo -u hookhub "$NODE24" "$CTL" queue "$REPO_KEY"
sudo -u hookhub "$NODE24" "$CTL" queue "$REPO_KEY" "issue:$ISSUE_NUMBER"
```

筛选也支持 `pr:<number>` 和 `delivery:<id>`，最多返回最新 50 条。只读，不打印 secret、token、租约或原始事件正文；队列的 `done` 表示收件完成，不表示代码完成。
