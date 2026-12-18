# HookHub 凭证与鉴权

本页说明已经实现的管理员命令。管理员通过受控服务器账号调用已审核的 `hookhubctl`，没有新的公网管理接口。公网 Webhook 入口、内部执行器和管理员操作各有不同权限。

## GitHub App：一次安装，日常不传 PAT

在 GitHub 创建一个专管 Webhook 的 App，只给仓库 **Webhooks: Read and write**，不授予其他写权限，不使用 App 自身的共享 Webhook 作为接收入口。只安装到实际需要的仓库；给新仓库授权仍由 GitHub 的安装确认完成。

管理员一次性从安全位置把 PEM 通过 stdin 交给 CLI，先由 CLI 验证 GitHub App ID 与写权限，然后使用 systemd-creds 主机密钥加密保存。必须用支持 `systemd-creds` 的 Linux 主机：

```sh
CTL=/opt/hookhub/current/src/ctl.js
sudo "$NODE24" "$CTL" auth app-set "$GITHUB_APP_ID" < "$PEM_FILE"
sudo "$NODE24" "$CTL" auth status
```

App 密文默认在 `/etc/hookhub/github-app.cred`，仅管理员可读；它不交给运行 HookHub 的 systemd 服务，也不放到程序版本目录或队列。管理员执行 `repo add … --github <owner/repo>`、`repo hook` 或 `repo rotate` 时，CLI 只在内存中解密，用 GitHub App 为**这一个已安装仓库**换取短时的 Webhooks 令牌，不保存临时令牌。未配置 App 时，原有的显式 stdin 单次令牌方式仍有效。不要用带代码写权限的 App，也不要把密钥放在终端输出、环境历史或 Git。

加 App 的备用或替换密钥时使用同一条 `auth app-set`，验证失败会保留此前的加密文件。验证好新的 App 密钥后，在 GitHub 注销旧 App 私钥。密文绑定当前主机，不是跨主机恢复包；迁机时从单独保护的离线原始密钥设置，或新建同 App 的密钥重新设置。

## 日常生命周期

```sh
sudo "$NODE24" "$CTL" repo rotate "$REPO_KEY" "$OWNER_REPO" "$HTTPS_ORIGIN"
sudo "$NODE24" "$CTL" repo pause "$REPO_KEY"
sudo "$NODE24" "$CTL" repo resume "$REPO_KEY"
sudo "$NODE24" "$CTL" worker rotate "$WORKER_ID"
sudo "$NODE24" "$CTL" worker revoke "$WORKER_ID"
```

- **Webhook Secret**：CLI 只旋转指定仓库、指定 URL 下现有的匹配 Hook。不重建，也不修改旁边的 Hook。先热启用双密钥，再更新 GitHub 和请求 ping；只有收到由新密钥正确签名、仓库 ID 和 Hook ID 均匹配的 ping，才退役旧密钥。若等待超时或远端结果不明，保留双验签并重试同一命令；不生成下一把密钥，也不盲目回改 GitHub。若结果仅为最终本地加载未确认，先执行 `reload`，不要继续轮换。高权限读不到 App 明文不意味着 `hub.json` 已加密：Webhook 原文仍在 root-only 0600 登记文件及服务私有运行目录。
- **暂停仓库**：只暂停新的领单，仍接收已验证事件，历史及当前租约不删，已领任务仍可回执。恢复前由执行器重新检查 Issue 是否可开发。不是远程停止正在工作的 Agent；涉嫌凭证泄露时应单独处理已领任务和开发机 GitHub 权限。
- **轮换或撤销 Worker**：热加载后旧 token 不再接受；旋转会只显示一次新 token。撤销保留 Worker ID 的注销记录，不能再给该 ID 发 token；机器重新入网用新 ID。撤销会伤及该设备正在处理的回执，未确认租约按原超时逻辑处理。回滚旧版本也不能复活已销毁的旧 token 哈希。
- **回滚限制**：待完成的双密钥轮换期间，或仓库暂停状态必须生效时，不回滚到不支持此契约的程序版本。先完成轮换并确认生效；如果必须回退，先独立阻断派工和公网投递并制定恢复步骤。旧版本无法识别双密钥和暂停标志。

Worker token 的自动续签、`hookhubctl` 操作审计日志和凭证加密备份的恢复流程尚未实现，Worker 由管理员直接管理。Hub 始终没有代码写权限：只收信号的开发机自持受限仓库凭据；启用 [GitBroker](GITBROKER.md) 后改用一次性配对的设备凭据，由 Broker 代为推任务分支和开 PR，开发机不再需要 GitHub 写凭据（契约 K4、B1）。
