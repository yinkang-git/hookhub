# 按提交部署与回滚

部署只负责 HookHub 进程；不读取或更改 Nginx、Docker、证书、DNS 或现有代理。若需要公网访问，由维护者在部署之外[单独配置入口](PRODUCTION.md)。

这套脚本由维护者手动执行，不监听 GitHub，不自动拉取最新代码。只接受完整的小写 40 位 SHA，且提交必须在 `origin/main` 的第一父链上（合并提交或 squash 后提交均可；不直接部署 PR head）。不要在服务器用 `git pull` 修改正在运行的目录。

## 目录与权限

- `/opt/hookhub/releases/<sha>/`：版本快照，管理员持有，服务和测试用户不可写。通过测试后才入版本目录。
- `/opt/hookhub/current`：相对软链接 `releases/<sha>`。同一个文件系统内用原子 rename 切换，`flock` 防止同时部署。
- `/etc/hookhub/`：私密配置、凭据与可选的 root 持有的 `service.env`。部署只读取监听配置，不写入这里的文件。
- `/var/lib/hookhub/`：原有 SQLite 状态，部署/回滚不复制、不恢复、不清理数据库。
- `/opt/hookhub-tools/<审核过的工具版本>/`：root 持有的工具快照，保留已审核源码的完整目录结构，包含部署工具与 Nginx 模板。禁止从开发账号可写的 checkout 以 root 运行脚本。

`hookhub.service` 仍由系统级 systemd 管理，以专用 Linux 用户 `hookhub` 运行并保留原 slice。另建无登录验证用户和同名组 `hookhub-check`，不加其他组、不给 sudo、不给容器权限或任何生产凭据和状态读取权限。版本测试以这个身份在独立临时目录运行；不以 root 或服务用户执行测试。

## 旧版平铺部署的首次迁移

1. 记录旧运行 SHA、实际 unit/slice、`service.env` 与原代码位置，保留现有回退快照。**不要搬走旧 `/opt/hookhub/src` 或覆盖旧启动脚本**。本轮只新增版本目录和指针；旧平铺代码可用于首次迁移失败后的恢复。
2. 从审核过的只读工具快照运行 `prepare <合并 SHA>`。它检查来源、暂存和测试发布版，**不启动服务、不动 current**。确认 HookHub 的 Node 24 路径和现行回环端口。
3. 备份旧的生效 unit 与 drop-in。安装新版 unit，确保 `WorkingDirectory=/opt/hookhub/current`、`ExecStart` 指向 `current/deploy/start-hookhub.sh`，不要改原凭据、Node 路径、状态目录或 slice 限额。目标机执行 `systemd-analyze verify`，通过再 `daemon-reload`。此时不要手动重启。
4. 运行 `deploy <合并 SHA>`。核对版本、切 `current`、重启 HookHub，并通过配置端口验证回环健康和目标 SHA。首次迁移如果失败（尚无版本化 `current`），脚本会撤去指针并停止 HookHub；由维护者还原已备份的旧 unit 与 drop-in，`daemon-reload` 后只启动 HookHub 恢复旧平铺版，确认健康和状态库。不要把没有发布清单的旧平铺版冒充一个可自动回滚的版本。
5. 版本化部署成功后，常规更新不重装 unit、不 `daemon-reload`；确有 unit 变更时另行审核。保持原来的开机自启状态。

## 日常命令

从管理员已审核的工具快照运行。把实际监听设置填入服务器本地 `/etc/hookhub/service.env`（参考 [service.env.example](service.env.example)），每项一行 `KEY=value`，只使用示例中的键，不使用变量展开、续行或行尾注释。systemd 启动和部署健康检查使用同一个端口，省略时默认 3192。桥接地址可不填，固定的 `127.0.0.1` 健康入口不会随它改变。兼容旧命令的末尾端口参数，但只用于核对，不能覆盖配置。

```sh
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" prepare "$SHA"
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" deploy "$SHA"
sudo env HOOKHUB_DEPLOY_NODE="$NODE24" /bin/sh "$TOOLS/deploy/hookhub-release" rollback "$OLD_SHA"
```

如果变更监听地址或端口，已有代理的上游也由维护者另行对齐。回滚只切换版本，不回滚部署前人工改动的配置。旧的 `ingress.json` 或 Nginx 片段不会被读取、修改或清理；确认用途后另行处理。

- `prepare` 只准备；`deploy` 也能自动准备尚未安装的版本。已经准备且权限、清单均符合的版本可复用，不重跑测试。所有动作均对同一个 HookHub 使用同一把锁。
- `rollback` 仅选择已安装、清单可验证的版本，不联网拉取。部署或回滚失败时，若之前有版本化指针，切回去、重启并验证真实健康与旧 SHA，然后以失败退出。若恢复也失败，立即报告，检查 `current`、systemd 日志和状态目录，不自动继续试其他版本。
- `GET /healthz` 的 `revision` 来自启动时读取的版本清单；直接从源码运行时无此字段。检查的是回环上的响应，不应通过公网反代公开该端点。
- 目前只允许相互兼容的 SQLite 状态格式 1；脚本不做迁移。任何改变持久化队列格式的版本都必须更新格式标记，并另行制定备份/迁移/回滚方案，不能用此脚本跨格式强行回滚。若升级进程被强制终止，请先用 `readlink /opt/hookhub/current` 和回环健康响应核对指针和运行版本，再决定重新部署或显式回滚。
- 旧版本默认保留，不自动清理。只在确认回退窗口结束后，由管理员另行清理未指向的旧目录。

## 验收

- 在隔离测试机或临时服务中留下待处理信号。部署新版本后，回环健康应报告新 SHA；确认消息仍可领取和回执，重投不重复。
- 在独立环境模拟启动失败，脚本须回到前一个已安装版本并校验旧 SHA；确认退出码仍非零，运维人员不会把失败升级当作成功。
- 部署只核验本机。如需要公网入口，真实 GitHub 投递需另外验收。部署不修改 eBoy 或 Yip，不需要 GitHub 写权限或 token。
