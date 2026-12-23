# 独立 GitBroker 试运行指南

面向小仓库；合并代码不自动启用服务或授权。先在隔离测试仓库核实一次配对、开发、撤权、重复提交与恢复，再决定是否扩展。旧版客户端不需要迁移。菜单 8 是任务看板、9 是凭据中介（见[hh 管理台 §菜单](TERMINAL.md#菜单)）；菜单 7 仍然只生成收件提示词。边界见[契约 §GitBroker 与自动开发](CONTRACT.md#gitbroker-与自动开发默认关闭)。

## 服务器

1. 按版本手册使用已合并并获准的快照。新建独立无登录用户和组 `gitbroker`，另建仅允许两个服务访问的 `hookhub-proof` 组；不要给 Broker 读 Hub 配置、数据库或 sudo 的权限。部署端用 tmpfiles.d 创建专用目录（setgid 让套接字继承组）：
   ```
   d /run/hookhub-proof 2750 hookhub hookhub-proof -
   ```
   在 `hookhub.service` 主机级 drop-in 增加：
   ```ini
   [Service]
   Environment=HOOKHUB_PROOF_SOCKET=/run/hookhub-proof/delivery.sock
   ReadWritePaths=/run/hookhub-proof
   ```
   按[生产入口 §WebSocket 路由](PRODUCTION.md#websocket-路由)在 drop-in 启用 WSS。重启前检查目录实际属主；启动后核实套接字 `hookhub:hookhub-proof` 0660。Hub 非正常退出后残留 socket 时，只在服务已停止且确认文件类型和属主后清理。绝不把证明接口接到公网。
2. 创建第二个只安装在指定测试仓库的 GitHub App：仅授权 Contents、Pull requests 读写，Issues、Metadata 只读；不复用 Webhooks App，不授予 Workflows、管理或规则绕过权限。用 ruleset 保护 `main` 与发布分支；隔离所有在推送、PR 时执行的 CI，禁止给不受信任的构建发敏感凭据，启用前按 §CI 隔离检查逐项核对。通过主机 `systemd-creds` 把 RSA 私钥以 `broker.pem` 名称加密到 `/etc/gitbroker/broker.pem.cred`，不要把 PEM 内容放进命令行；按需轮换和撤销 App 安装。
3. 从 `gitbroker.policy.example.json` 复制 `/etc/gitbroker/policy.json`（`root:gitbroker` 0640），替换所有零值为真实数字 ID 和独立内部 TCP 端口；仓库 key、slug、维护者 ID、标签、Worker 白名单须匹配，缺项拒绝启动。`notify` 不开工，`start` 只接受就绪 Issue，`revise` 额外允许人工确认的 `changes_requested`。每次变更重启 Broker 并审计策略摘要；建议只为试点仓库启用 `start`。
4. 管理员审核并安装 `gitbroker.service`；需要 Node 24+、Git 和 systemd 加密凭据支持。使用主机 drop-in 设置 `HOOKHUB_NODE` 指向可信 Node 绝对路径。检查 `/opt/hookhub/current` 对 `gitbroker` 用户可读、不可写；若原服务目录私有，独立导入相同 SHA 的只读快照并调整单元路径，不放宽原服务的私有文件权限。重启后验证日志、配对和看板。`hh` 升级只切换 Hub；Broker 须另行按同一已审核版本重启，勿让进程跨版本运行。
5. Broker 仅监听回环。由部署方单独配置 HTTPS：限速、禁止缓存、脱敏请求头与正文、仅放行规定 POST 路径；请求上限 23 MiB，传输超时需覆盖 Git 调用。不要把 App token 或 Worker token 放入 URL。开发机参见[自动开发客户端](../agent/AUTOMATION.md)。

## CI 隔离检查

启用 `start` 前必做。Broker 把模型的提交推到目标仓库自身的 `agent/` 分支并开 PR；这类 PR 不是 fork，GitHub Actions 会按同仓库分支运行，可以拿到仓库 secrets 和默认 `GITHUB_TOKEN`。Broker 只拦截 `.github`、`.gitmodules`、`.gitattributes`、`.git` 路径，工作流定义本身不能被改，但工作流执行的仓库代码（测试脚本、`package.json` scripts、构建配置、依赖清单）完全由模型决定——把 `agent/` 分支上的 CI 当作不可信代码运行。以下每项都满足才能把仓库从 `notify` 改为 `start`：

| # | 检查项 | 合格标准 |
| --- | --- | --- |
| 1 | 仓库 Settings → Actions → Workflow permissions | 选 Read repository contents，不勾选允许 Actions 创建和批准 PR |
| 2 | 每个在 `push`、`pull_request` 触发的工作流 | 顶层声明 `permissions: contents: read` 或更少；job 级 `permissions` 不得放宽（如 `contents: write`、`id-token: write`），确需放宽的 job 按第 3 项对 `agent/` 分支跳过 |
| 3 | 使用 secrets、云凭据、部署或写权限的 job | 对 `agent/` 分支跳过，写法见下 |
| 4 | `pull_request_target`、`workflow_run` | 不检出、不执行 PR 的代码；做不到就对 `agent/` 分支跳过 |
| 5 | 部署和发布密钥 | 放进带 Required reviewers 的 Environment，不放仓库级 secrets |
| 6 | self-hosted runner | 不运行 `agent/` 分支，只用 GitHub 托管 runner |
| 7 | 缓存和制品 | `agent/` 分支不写入其它分支会恢复的缓存键，不产出被发布流程直接使用的制品 |

第 3 项的写法（job 级）：

```yaml
jobs:
  deploy:
    # agent/ 分支由模型提交，不给 secrets
    if: ${{ !startsWith(github.head_ref || github.ref_name, 'agent/') }}
```

`github.head_ref` 只在 PR 事件中有值，`github.ref_name` 覆盖 push 事件，两者合用对两种触发都有效。只读测试 job 可以照常运行：本仓库的 `.github/workflows/test.yml` 即如此（`permissions: contents: read`、`persist-credentials: false`、不引用 secrets）。验收：用独立测试仓库手工推一个 `agent/issue-0-ci-check` 分支并开 PR，在 Actions 页面确认第 3、4 项的 job 显示为 Skipped，其余 job 的日志中 `GITHUB_TOKEN` 权限只有 Contents: read、Metadata: read；检查结果连同工作流文件的提交 SHA 记入启用记录，之后任何工作流变更都要重新核对，再继续使用 `start`。

## 接口与状态

客户端与 Broker、Hub 必须使用同一新版快照。代理须原样保留 `Authorization` 和 `X-HookHub-Proof`，并对两者及所有请求正文脱敏；`X-HookHub-Proof` 是敏感的设备证明，必须与凭据同等保护。所有调用先通过私有 socket 核对 Worker 当前令牌对应的证明：配对时证明绑定一次性码，其他调用绑定设备凭据；Worker token 明文只发送给原 WSS 入口。轮换后旧客户端无法继续调用，请先撤销设备，再用新令牌和新配对码重新配对；旧版客户端缺少证明时会被拒绝；普通 `listen` 不受影响。

所有接口前缀 `/v1/broker/`，仅接受 `application/json`；除 `pair` 外统一使用 `Authorization: Bearer` 设备凭据。无透传 URL、无任意命令接口；任务 UUID 只作索引，必须核对设备身份。

| 操作 | 输入 | 语义 |
| --- | --- | --- |
| pair | worker, code | 300 秒一次性码，换取设备凭据（服务端保留摘要） |
| start | signal | 复核 done 信号，按仓库、Issue 和标签事件去重，返回任务、正文和复核后的修订意见 |
| checkout | task | 返回授权基础提交与完整可达历史的 Git pack |
| report | task, stage | coding / testing / tested 单调幂等记录，仅表示客户端声明 |
| block | task | 失败阻塞，停止自动重跑 |
| submit | task, bundle | bundle 含 head 和 base64 pack。验证新增提交、推送固定分支并返回 PR |

投递 done 不代表开发完成。工作状态 `working → publishing → submitted → merged / closed`，另有 `blocked`、`stale`、`cancelled`。服务每分钟轮询至多 10 条已提交记录确认 PR 状态；任务超时按策略失效。GitHub 与本地数据库没有跨系统事务，网络异常后保留相同任务 ID 与提交包重试；发现远端分支意外移动时停止并人工核实。撤权不能撤回已经开始的 GitHub 操作。

同一 Worker 仅允许一个并行 API 请求，常驻客户端串行执行；不同设备可并行。`parallel` 和 `daily` 限制单设备活动授权及滚动 24 小时任务数；`reserveCents` 与 `dailyCents` 是按仓库的滚动预算预留（单位美分，按每次授权计入，不等于实际模型账单），供应商侧另行限制实际支出与进程时间。不同设备重复申领同一授权轮次只允许一个成功。Review 必须由原设备签收，维护者用菜单 9 → 3 从该仓库最近 50 条投递中选择 Review 信号（列表只显示 PR、Review 编号、状态、尝试次数和信号 ID，不显示租约或令牌；Review 状态仍由 Broker 向 GitHub 复核）并核准，须在 15 分钟内开工；列表末尾的「手动输入信号 ID」和无终端选择器的 `hh` 用于最近 50 条之外的 Review；原始 Review 的作者须在维护者名单内，PR 当前提交与上次提交一致。多设备竞领时请确保修订交给原执行器，否则保持通知模式并人工处理。

## 边界、验收与恢复

- 仅 github.com，默认分支为基线。16 MiB 压缩 pack 上限、最多 32 个线性提交、每提交最多 200 个路径；拒绝新增符号链接、子模块与 `.github`、`.git` 等敏感路径；大仓库、LFS、子模块与复杂历史不纳入首版。服务临时文件系统、内存、进程数均有限制；Git pack 不是加密格式，保护临时目录、构建环境与备份。
- 测试顺序：选未携带敏感数据的测试仓库 → 完成 §CI 隔离检查 → 验证 `notify` 不启动 → 改 `start` 后由维护者给新 Issue 加标签 → 查收件、预算和任务状态，确认只生成任务分支与一个 PR → 模拟网络中断并重试，确认没有重复 PR → 暂停仓库、撤销身份、移除标签后重测拒绝 → 用独立授权测试 `revise`。验收不自动合并。
- 设备异常：同时用菜单 9 撤销 Broker 身份、菜单 5 轮换或注销原 Worker，停止本地运行器。App 泄露：立即暂停服务，在 GitHub 撤销相关授权和私钥，审查任务分支、PR、CI 与操作记录；不要恢复可能复活已撤销设备的旧数据库。
- 独立 SQLite `/var/lib/gitbroker/broker.sqlite`（`user_version` 1）；备份用 SQLite 在线备份或停服后一致快照，保护审计记录。回滚：先停止客户端、关闭 Broker 入口和服务，再移除证明接口 drop-in，按发布手册回退 Hub；保留独立数据库（旧 Hub 不读该库），无需修改 signals 或迁移旧 state-format。
