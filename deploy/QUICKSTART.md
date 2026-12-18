# 从输入 hh 到领到第一条任务

## 第一次：把入口装好

若服务器还没部署含 `hh` 的版本，先按[版本手册](RELEASES.md)升级一次。运行中的新版服务会告诉安装器使用哪个 Node；管理员只需装一次入口：

```sh
sudo /bin/sh /opt/hookhub/current/deploy/install-hh
hh
```

日常只输入 `hh`。入口按现有 sudo 规则取得管理员权限，不会替 Pi 或执行器加 sudo 权限。部署前的第一次安装仍需已准备好的 Linux 服务账号、状态目录和你自己的 HTTPS 入口。如果安装器找不到正在运行的 Node，可在首次安装命令后补一个可信 Node 24+ 的绝对路径。

## 加仓库 → 建 Hook → 领第一单

1. **进菜单 1「添加仓库」**。填 `owner/repo`、维护者 GitHub 用户名和公网 HTTPS 入口，按回车可接受仓库简称和执行器名称。菜单自己查数字 ID，展示要登记的仓库后才请求确认，确认后热生效。用户名和 HTTPS 入口会作为下一次的默认值。私有仓库需要先在菜单 5 登记有权限的 GitHub App 并完成 GitHub 的仓库安装授权。
2. **接上 GitHub**。已有 App 时，菜单为选定仓库建 Hook，不改已有不同设置的 Hook。没有 App 时，菜单显示要填的 Payload URL、一次性 Secret 和事件；到该仓库的 **Settings → Webhooks** 复制进去。先让已有 HTTPS 网关放行回调路径，再在 GitHub 的 Recent Deliveries 确认 ping，并用测试 Issue 确认签名投递。要补建遗漏的 Hook，从菜单 5 进入。
3. **选择接收方式**。远程推荐先由部署方[启用独立 WSS 路由](PRODUCTION.md#可选远程执行器-websocket)。用菜单 2 创建执行器或菜单 7 重打提示词，菜单 5 → 8 替换订阅。把无令牌提示词交给有 shell 的 Agent，只在本机终端隐藏输入令牌。按[接入说明](WORKER-WEBSOCKET.md)等待 ready。若未启用 WSS，可用[回环 HTTP 或授权的 SSH 转发](OPERATIONS.md#2-远程领取公开仓库-issue)复核公开 Issue。
4. **验证第一条消息**。让登记的维护者为测试仓库开放 Issue 添加就绪标签。查 GitHub 投递响应和菜单 3 队列，再核对开发机 inbox。多端共享竞领，不要用两个接收器期待同一条消息。done 表示收件，处理或确认过期后再 mark。接收器不自动启动模型，Review 须人工确认。

## 日常升级

在 **`hh → 6 按 SHA 升级部署`** 粘贴已审核的完整 40 位 SHA。菜单独立复核远端 main，并用非 root 的 `hookhub-check` 拉公开仓库、检查第一父链、生成临时导入包。它会显示当前与目标版本；明确确认后才调用原有发布工具，继续走测试、健康检查与失败回滚。若当前版本在确认期间切换，锁内做第二次检查，不部署旧计划。成功后重新打开 `hh` 进入新版；确认后不要中断部署进程。

这是已有运行版本的在线升级入口，不改反代、不开端口、不需要代码写权限或部署 PAT。网络不可用、受限或首次安装时，用原来的[离线 bundle 流程](RELEASES.md)。

## 接入前检查

- install-hh 会拒绝不可信的 Node、脚本和安装路径。用 root 管理的稳定 Node 24+ 安装，核对真实路径上每一级目录和二进制均归 root 且组和其他用户不可写。不要递归修改登录用户的版本管理目录。
- 非 443 公网 WSS 入口必须明确填写端口，菜单 2 与 7 保存最近的独立入口偏好。HOOKHUB_WS_PORT 与 HOOKHUB_WS_BIND 仅写服务 drop-in 的 Environment=，不放 service.env。
- 若 Webhook Secret 已泄露，先在入口阻断受影响路径并暂停派工，核查未处理任务。用已授权的 App 轮换；仅向受控的 GitHub 验证投递临时放行，核实新密钥签名 ping 成功且旧密钥已退役后恢复。若尚在双密钥阶段，旧密钥仍可验签，继续隔离，不要依赖 2xx 判断轮换完成。
- 独立自动开发需要另行启用 [GitBroker](GITBROKER.md)，旧 listen 和单纯创建 Issue 不会唤醒模型。
