# 按提交部署与回滚

边界见[契约 §版本、发布与部署](CONTRACT.md#版本发布与部署)。已安装 [`hh` 菜单](QUICKSTART.md)且服务器能访问 GitHub 时用 §在线升级；离线或首次安装用 §管理员审核与安装。维护者审核完整 40 位 SHA 并操作版本切换；服务不自动跟踪最新代码，部署不触碰[公网入口](PRODUCTION.md)。

## 目录与账号隔离

- `/opt/hookhub/current` 是指向 `releases/<sha>` 的软链接；`releases/`、工具快照和导入区归 root，服务、验证用户与 checkout 用户不可写。不要对 `current`、`releases/` 或工具快照执行 Git 操作。
- 安装 `hookhub.service`、`hookhub.slice`；创建专用无登录非 root 用户和组 `hookhub`（无 sudo、容器权限或业务凭据），另建无登录 `hookhub-check`（仅本组、不读生产凭据与状态；版本测试由它执行，不以 root 或服务用户运行）。
- 改服务用户名/组用 `systemctl edit hookhub.service` 在 `[Service]` 覆盖 `User=`/`Group=`；改资源限额用 `systemctl edit hookhub.slice` 在 `[Slice]` 覆盖 `CPUQuota=`/`MemoryHigh=`/`MemoryMax=`/`TasksMax=`。保留原单元安全项，不改仓库模板。迁移现有 UID/GID 时由维护者先备份并确认状态所有权、目录与文件权限。首次安装或修改 unit/drop-in 后先验证生效配置再 `daemon-reload`；常规版本更新不重装。
- `/etc/hookhub/hub.json` 归 root 0600，经 systemd 交付服务；活库 `/var/lib/hookhub/hub.sqlite` 及 SQLite 辅助文件归服务用户，文件 0600、目录 0700（不要设成 root:0600）。部署不替换或清理状态。`/etc/hookhub/service.env` 归 root，每行只填字面 `KEY=value`，键见[示例](service.env.example)，不写变量展开、续行或行尾注释；健康检查使用与 systemd 启动相同的端口。
- 从旧平铺代码初次迁移：先备份现行 unit、drop-in 和状态并保留旧代码；安装版本化 unit 后不手动重启，执行下方部署。首次激活失败时脚本会撤去指针并停止服务；管理员恢复备份 unit、`daemon-reload` 后启动旧服务并检查状态。

## 取得已审核源码

新机由专用非 root checkout 账号 clone 到单独目录。公开仓库可匿名只读拉取；需鉴权时用管理员在仓库外保存为 root:0600 的仓库级只读 Deploy Key，可独立撤销。实际 clone/fetch 以 checkout 账号执行：由管理员通过限时 SSH agent 或受管凭据代理提供签名，checkout 用户不读私钥文件，不以 root fetch，不把私钥写入工具快照或日志；服务与验证用户不持有拉取凭据。

```sh
git clone --no-tags "$READ_ONLY_REPO_URL" "$CHECKOUT"
git -C "$CHECKOUT" fetch --no-tags origin main
MAIN_SHA=$(git -C "$CHECKOUT" rev-parse --verify refs/remotes/origin/main)
git -C "$CHECKOUT" rev-list --first-parent "$MAIN_SHA" | grep -Fx -- "$SHA"
git -C "$CHECKOUT" switch --detach "$SHA"
git -C "$CHECKOUT" bundle create "$EXPORT_BUNDLE" refs/remotes/origin/main
```

日常只需在同一 checkout fetch、重新核对 `MAIN_SHA` 与获准 `SHA` 并切到该 SHA。可用 `git pull --ff-only` 更新分支，但不能用「最新」代替审核版本；不要用 `git reset --hard` 清理有用户未保存改动的目录。

## 管理员审核与安装

维护者独立核实 `MAIN_SHA` 是已审核的 GitHub `main` 快照，不信任 bundle 自称的来源。离线主机由可信联网机提供同样的完整 bundle 与独立核准的两个 SHA，按管理员认可的通道传输；只接受完整包，不接受依赖目标机其它 Git 对象的增量包。

bundle 导入 root 持有、各级父目录非管理员不可写的目录，用绝对路径 `BUNDLE`。部署脚本在隔离 Git 数据目录读取该包、不联网，核对 bundle 的 main tip 与目标在第一父链的位置，只从已核准提交生成快照。`TOOLS` 是管理员审核后安装、整棵 root 持有的工具快照；不得从 checkout 以 root 执行工具。

```sh
# prepare 只验证并安装不可变快照，不切换也不重启
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" prepare "$SHA" \
  --bundle "$BUNDLE" --main-sha "$MAIN_SHA"

# deploy 可复用已准备快照，也可附相同参数一键准备并激活
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" deploy "$SHA"
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" rollback "$OLD_SHA"
```

- 可选位置端口参数只作一致性断言，不能覆盖 `service.env`。已有已验证版本可直接部署或回滚；新版本必须显式附 bundle。所有动作共用锁。
- 切换后只重启 HookHub，验证 systemd 活跃且回环 `/healthz` 返回精确运行 SHA；失败尝试恢复并验证旧版本后仍以失败退出。恢复失败时人工检查 `current`、日志与状态，不继续盲试其它版本。
- 工具不跨状态版本迁移、不主动清理旧目录，不读取或修改入口配置；公网投递验收另做。

## 在线升级

已安装 `hh` 且服务器能访问 GitHub 时，在 `hh → 6 按 SHA 升级部署` 粘贴已审核的完整 40 位 SHA：菜单独立向 GitHub 核对 `main`，用 `hookhub-check` 拉取公开仓库、检查第一父链、生成临时导入包，显示当前与目标版本，确认后才调用 `hookhub-release`（测试、健康检查、失败回滚）；确认期间当前版本变化会在锁内二次检查并放弃旧计划。成功后重开 `hh` 进入新版，确认后不要中断部署进程。不改反代、不开端口、不需要代码写权限或部署 PAT。

## 发布

通过完整测试后经 PR 合入 `main`；在已审核的**实际合并提交**上创建与 `package.json` 一致的版本 tag，记录 tag 名与它解析到的完整 40 位 SHA。不要给 PR head 打发布 tag，也不自动部署新 tag。
