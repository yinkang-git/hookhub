# 正式部署（必须经容器 Nginx）

公网 HTTP/HTTPS 由 Nginx 独占。HookHub 的回环健康和执行器接口不公开，内部端口不发布到公网。正式 `deploy` / `rollback` 必须有本地入口配置及真实 HTTPS 验证；`prepare` 只准备代码，不算部署。

## 一次性准备

1. 由维护者准备子域名的公网 A 记录、覆盖该域名的有效证书、证书链与私钥。域名、IP、密钥、配置部署路径不进 Git。脚本不申请证书、不写 DNS 或配置 GitHub Webhook；本实现只使用现有容器的 IPv4 HTTPS 入口，不要发布尚未配置的 AAAA。
2. 使用现有持久化的容器配置：将一个 root 持有的宿主机配置目录**只读绑定**到容器 `/etc/nginx/conf.d`，实际 Nginx 配置须在 `http {}` 中加载 `*.conf`。证书与私钥由现有挂载提供。容器需要支持 POST 和状态行输出的 `wget`（支持 Alpine BusyBox；不要求打印 401 响应头）。正式部署不重建、不重启 Nginx 容器；只校验和 reload。
3. 让 Nginx 容器能到现有 HookHub。宿主机网络模式才可用 `127.0.0.1`；桥接模式使用已确认的宿主机专用桥接 IPv4，由维护者配置 `HOOKHUB_WEBHOOK_BIND` 和窄放行规则。只允许实际网关容器访问，不发布内部端口。不改变其他工作负载的容器网络或防火墙。若已有运行版本，须先让容器能访问旧服务再更新。首次安装没有运行版本时，在新进程启动后验证容器连通性，通过才 reload Nginx。
4. 以 [示例配置](ingress.example.json) 为起点。由普通账号在服务器本地准备提案；正式文件 `/etc/hookhub/ingress.json` 由部署最终写入，root 持有、权限 0600。仓库的 `repoKeys` 与 `hub.json` 注册的键逐一对应（只对这些仓库发布 Webhook）；`upstreamPort` 与真实服务端口、部署命令的健康端口一致。不要预先手工创建 `hookhub-managed.conf`；现有手写的同域名站点须由维护者先消除冲突，不能让脚本覆盖。

字段：`domain` 是小写公网域名；`container` 是正在运行的 Nginx 容器；`configDir` 是上面的宿主机配置挂载目录；`cert` 与 `key` 是**容器内**绝对路径；`upstreamIp`、`upstreamPort` 是容器访问 HookHub 的内网目标，`repoKeys` 是正式公开的仓库键列表。

## 执行

**Pi 或操作员（普通账号）：** 复制示例到本地工作区，填写真实部署配置、设为 0600、验证并输出配置摘要。不要把提案提交到 Git，也不要放任何 secret。

```sh
chmod 600 "$PROPOSAL"
node deploy/ingress-proposal.mjs "$PROPOSAL" "$PORT"
```

把预览输出（字段、SHA-256）、正式 HTTPS URL 和审核过的合并 SHA 交给管理员。提案变量必须是绝对路径。预览不访问凭据、不更改 `/etc`、容器或网络；查看它不能代替正式验收。**管理员确认目标 SHA 与配置摘要后，只运行一条正式部署命令**（不需要先用 sudo 执行 prepare）：

```sh
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" deploy "$SHA" "$PORT" \
  --ingress "$PROPOSAL" --config-sha256 "$APPROVED_CONFIG_SHA256"
```

管理员需先准备该版本的 root 持有工具快照与 Node 路径。不要从 Pi 可写目录以 root 执行工具。上面的配置提案只作为数据读入：文件在审阅后改过则拒绝；只使用匹配摘要的一份内存副本。公网 HTTPS 验证全部成功后，才原子安装为 root/0600 的 `/etc/hookhub/ingress.json`。失败不替换旧配置。既有已批准配置不变时，可省略两个提案参数。回滚不接受新提案。

脚本对指定 SHA 进行准备、验证公网 DNS 名称与证书并从容器检查上游可达，然后生成唯一管理的 `hookhub-managed.conf`。候选配置会在磁盘上原子替换该文件，`nginx -t` 和 include 检查都通过才切版本；检查前不 reload，旧 Nginx worker 仍用旧配置。不要让另外的进程在同一时间修改或 reload 此 Nginx。

进程启动后检查回环健康和精确 SHA，再从容器向内部回调发无签名 POST，检查直接收到 401，随后 reload Nginx。容器检查只证明网络可达，不校验版本；版本分别由回环和公网检查确认。对返回真实 TLS 的域名发无签名 POST，必须得到 HookHub 的 401 和相同的版本头才报成功；拒绝响应不会放任何事件进队列。这是在部署机上经公网域名进行的检查，不替代 GitHub 首次真实投递；若宿主机无法经公网 DNS/路由访问其入口（例如不支持回流），部署失败，不用跳过检查来报成功。

失败时脚本恢复上一个版本和原管理片段（原先没有就撤下新片段，不改其他站点）。再次验证旧版健康；已有正式入口时还核对旧的公网回调。任何回退没核验通过都明确报失败，请维护者检查 systemd 与 Nginx，而不是继续覆盖。既有 `hub.json`、密钥、SQLite 和服务自启状态都不改。完整掉电/进程被强杀时不会有自动恢复保证，先核对 `current`、回环 SHA 和 Nginx 管理文件，再按手册恢复。

`rollback <旧 SHA>` 使用当前本地配置，要求目标也是支持正式 HTTPS 核验的版本；手动回退不恢复历史域名。第一次从只有回环的版本上线失败，脚本会自动恢复旧回环版和之前的 Nginx 配置（没有正式入口时，没有旧公网回调可检查）。
