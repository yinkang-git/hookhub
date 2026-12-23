# 从输入 hh 到领到第一条任务

边界与条款见[契约](CONTRACT.md)；菜单定义见[hh 管理台 §菜单](TERMINAL.md#菜单)；部署与回滚见[版本部署](RELEASES.md)。

## 第一次：把入口装好

若服务器还没部署含 `hh` 的版本，先按[版本手册](RELEASES.md)升级一次。运行中的新版服务会告诉安装器使用哪个 Node；管理员只需装一次入口：

```sh
sudo /bin/sh /opt/hookhub/current/deploy/install-hh
hh
```

日常只输入 `hh`。入口按现有 sudo 规则取得管理员权限，不会替 Agent 或执行器加 sudo 权限。第一次安装仍需已准备好的服务账号、状态目录和 HTTPS 入口；安装器找不到运行中的 Node 时，可在首次安装命令后补一个可信 Node 24+ 的绝对路径。

## 加仓库 → 建 Hook → 领第一单

1. **菜单 1「添加仓库」**：填 `owner/repo`、维护者 GitHub 用户名和公网 HTTPS 入口，回车接受默认仓库简称和执行器名。菜单查数字 ID 并展示登记信息后才请求确认，确认后热生效；用户名与入口成为下次默认值。私有仓库先在菜单 5 → 6 登记 GitHub App 并完成安装授权。
2. **接上 GitHub**：已有 App 时菜单为选定仓库建 Hook，不改已有不同设置的 Hook；没有 App 时菜单显示 Payload URL、一次性 Secret 与事件，到该仓库 **Settings → Webhooks** 手工填写。先让 HTTPS 网关放行回调路径，在 GitHub Recent Deliveries 确认 ping，再用测试 Issue 确认签名投递。补建 Hook 从菜单 5 → 7 进入；长期方案见[凭证手册 §GitHub App](AUTH.md#github-app)。
3. **选择接收方式**：远程先由部署方[启用 WSS 路由](PRODUCTION.md#websocket-路由)。用菜单 2 创建执行器或菜单 7 重打提示词，菜单 5 → 8 替换订阅；把无令牌提示词交给有 shell 的 Agent，令牌只在本机终端隐藏输入。按[接入说明](WORKER-WEBSOCKET.md)等待 ready。未启用 WSS 时用[回环 HTTP 或 SSH 转发](OPERATIONS.md#远程领取公开仓库-issue)复核公开 Issue。
4. **验证第一条消息**：让登记的维护者为测试仓库开放 Issue 添加就绪标签；查 GitHub 投递响应、菜单 3 队列与开发机 inbox。多端共享竞领，不要用两个接收器期待同一条消息；`done` 表示收件，处理或确认过期后再 mark。接收器不自动启动模型，Review 须人工确认。

## 日常升级

在 `hh → 6 按 SHA 升级部署` 粘贴已审核的完整 40 位 SHA；菜单会独立复核远端 `main`，用非 root 的 `hookhub-check` 拉取并检查第一父链，生成临时导入包，显示当前与目标版本，确认后走测试、健康检查与失败回滚。成功后重新打开 `hh` 进入新版；确认后不要中断部署进程。不改反代、不开端口、不需要代码写权限或部署 PAT。网络不可用、受限或首次安装走[离线 bundle 流程](RELEASES.md#管理员审核与安装)。

## 接入前检查

- `install-hh` 会拒绝不可信的 Node、脚本和安装路径；用 root 管理的稳定 Node 24+，核对真实路径每一级目录和二进制均归 root 且组及其他用户不可写。不要递归修改登录用户的版本管理目录。
- 非 443 公网 WSS 入口必须明确填写端口，菜单 2/7 保存最近的独立入口偏好；`HOOKHUB_WS_PORT`/`HOOKHUB_WS_BIND` 仅写服务 drop-in，不放 `service.env`。
- Webhook Secret 疑似泄露：先在入口阻断受影响路径并暂停派工，核查未处理任务；用已授权的 App 轮换，只向受控的 GitHub 验证投递临时放行，核实新密钥签名 ping 成功且旧密钥退役后再恢复。双密钥阶段旧密钥仍可验签，不要以 2xx 判断轮换完成（见[凭证手册 §日常生命周期](AUTH.md#日常生命周期)）。
- 独立自动开发需另行启用 [GitBroker](GITBROKER.md)；旧 listen 与单纯创建 Issue 不会唤醒模型。
