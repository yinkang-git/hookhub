# HookHub 按提交部署与回滚

[契约 v3](CONTRACT.md) 第 7 节区分 checkout 与运行目录。 已安装 [`hh` 菜单](QUICKSTART.md)且服务器能访问 GitHub 时，可在菜单选「按 SHA 升级部署」；离线或首次安装沿用下方命令。维护者审核完整 40 位 SHA 并操作版本切换；服务不自动跟踪最新代码，部署不访问 GitHub，也不触碰[公网入口](PRODUCTION.md)。

## 一次性隔离

- `/opt/hookhub/current` 是指向 `releases/<sha>` 的软链接。版本目录、安装工具快照和导入区由 root 持有，不允许服务、验证用户或 checkout 用户写入。不要对 `current`、`releases/` 或工具快照执行 Git 操作。
- 安装 `hookhub.service`、`hookhub.slice`。创建专用无登录的非 root 用户和组，默认均为 `hookhub`；不给 sudo、容器权限或业务凭据。另建无登录的 `hookhub-check` 用户和同名主组，不加额外组且不读生产凭据与状态。版本测试由这个用户执行，不以 root 或服务用户运行。
- 改服务用户名或组，在 `systemctl edit hookhub.service` 的 `[Service]` 中覆盖 `User=` / `Group=`。保留原 unit 安全项；迁移现有 UID/GID 时由维护者先备份并确认状态所有权、目录和文件权限。改资源限额，在 `systemctl edit hookhub.slice` 的 `[Slice]` 中覆盖 `CPUQuota=`、`MemoryHigh=`、`MemoryMax=`、`TasksMax=`。不要改仓库默认模板。首次安装或修改 unit／drop-in 后先验证生效配置再 `daemon-reload`；常规版本更新不需要重装它们。
- `/etc/hookhub/hub.json` 由 root 持有、0600，经 systemd 交付给服务。活数据库 `/var/lib/hookhub/hub.sqlite` 及 SQLite 辅助文件只能由专用服务用户读写，文件 0600、私有目录 0700；不把可写数据库设成 root:0600。部署不替换或清理状态。root 控制的可选 `/etc/hookhub/service.env` 用 [示例中的键](service.env.example)，每行只填一个字面 `KEY=value`，不写变量展开、续行或行尾注释。部署健康检查使用 systemd 启动时相同的端口。
- 若从旧的平铺代码初次迁移，先备份现行 unit、drop-in 和状态，并保留旧代码。安装版本化 unit 后不手动重启，执行下方部署。首次激活失败时脚本会撤去指针、停止服务；管理员恢复备份的 unit、`daemon-reload` 后再启动旧服务并检查状态。

## 普通账号取得已审核的源码

新机由专用非 root checkout 账号 clone 到单独目录。公开仓库可匿名只读拉取；需要鉴权时使用仓库级**只读 Deploy Key**，由管理员在仓库外保存为 root:0600，可独立撤销。实际 clone/fetch 仍以 checkout 账号执行：让管理员通过限时 SSH agent 或受管凭据代理提供签名；不要让 checkout 用户读取私钥文件，不要以 root 运行 fetch，不把私钥写入工具快照或日志。服务和验证用户不持有拉取凭据。

```sh
git clone --no-tags "$READ_ONLY_REPO_URL" "$CHECKOUT"
git -C "$CHECKOUT" fetch --no-tags origin main
MAIN_SHA=$(git -C "$CHECKOUT" rev-parse --verify refs/remotes/origin/main)
git -C "$CHECKOUT" rev-list --first-parent "$MAIN_SHA" | grep -Fx -- "$SHA"
git -C "$CHECKOUT" switch --detach "$SHA"
git -C "$CHECKOUT" bundle create "$EXPORT_BUNDLE" refs/remotes/origin/main
```

首次 clone 后日常只需要在相同 checkout fetch，重新核对 `MAIN_SHA` 与获准 `SHA`，再切到该 SHA。若用日常分支 checkout，可先 `git pull --ff-only` 更新分支，但不能以「最新」代替审核的版本。不要用 `git reset --hard` 清理有用户未保存改动的目录。

## 管理员审核和安装（在线、离线同一路径）

维护者独立核实 `MAIN_SHA` 是已审核的 GitHub `main` 快照，不信任由 bundle 自己声称的分支来源。离线主机由可信的联网机提供同样的完整 bundle 和独立核准的两个 SHA，按管理员认可的通道传输。只接受完整包，不接受依赖目标机其他 Git 对象的增量包。

把 bundle 导入由 root 持有且各级父目录均不允许非管理员写入的目录，使用其绝对路径 `BUNDLE`。部署脚本在隔离 Git 数据目录读取该包，不联网；核对 bundle 的 main tip 和目标在第一父链的位置，只从已核准的提交生成快照。工具 `TOOLS` 是管理员审核后安装的、整棵 root 持有的工具快照；不得从 checkout 以 root 执行工具。

```sh
# prepare 只验证并安装不可变快照，不切换也不重启
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" prepare "$SHA" \
  --bundle "$BUNDLE" --main-sha "$MAIN_SHA"

# deploy 可以复用已准备快照，也可附相同导入参数一键准备并激活
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" deploy "$SHA"
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" rollback "$OLD_SHA"
```

旧命令的可选位置端口仍作为一致性断言，不能覆盖 `service.env`。已有已验证的版本可直接部署或回滚；新版本必须显式附 bundle。所有动作共用锁。切换后只重启 HookHub，验证 systemd 活跃以及回环 `/healthz` 的准确运行 SHA；失败尝试恢复并验证旧版本，仍以失败退出。恢复失败时人工检查 `current`、日志与状态，不继续盲试其他版本。

本工具不跨状态版本迁移、不主动清理旧目录，不读取或修改服务器已有的入口配置。公网投递验收另做。

## 发布

通过完整测试后，经 PR 合入 `main`。在已审核的**实际合并提交**上创建与 `package.json` 一致的版本 tag；记录 tag 名和它解析到的完整 40 位 SHA。不要给 PR head 打发布 tag，也不要自动部署新 tag。
