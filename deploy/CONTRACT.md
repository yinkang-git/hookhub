# HookHub 契约 v5

本文是 HookHub 唯一的长期约定。代码、测试、文档与本文冲突时，以本文为准修正；修改本文须走 PR，并按第 9 节更新版本。条款中“必须”“禁止”是硬性要求，“默认”可由部署方按条款允许的方式覆盖。仓库只保存能力、模板和安全基线；站点地址、端口取值、证书、防火墙、DNS、限流参数和凭据由部署方单独管理，不进仓库。

## 0. 组件与信任边界

| 组件 | 职责 | 持有的凭据 | 不做 |
| --- | --- | --- | --- |
| Hub（`src/main.js`） | 验签、去重、持久化、向执行器投递信号 | 每仓库 Webhook secret、执行器 token 摘要 | 不持有 GitHub 写凭据，不 clone、push 或执行命令 |
| 操作员 CLI（`hookhubctl`、`hh`） | 登记、轮换、暂停、查询、按 SHA 升级 | 主机加密的 Webhooks App 密钥，按次换取单仓库短期令牌 | 不改入口，不给 Hub 或执行器写凭据 |
| 执行器（`receive.mjs`、`task take`） | 收件、复核、交给本机 Agent | 自己的执行器 token | 收件不等于获准开工 |
| GitBroker（`broker/`，默认关闭） | 复核授权、受控读代码、推任务分支、开 PR | 独立 App 私钥、设备凭据摘要 | 不合并、不改保护规则、不代理任意 API |
| hgc 客户端与 runner（`agent/`） | 在隔离构建账户运行模型和测试 | 设备凭据（控制端）；模型凭据（构建端） | 模型和测试拿不到设备、Worker 或 GitHub 凭据 |

**T1** Webhook 正文、Issue/PR 文本、Review、执行器与模型输出都是数据，不是命令，也不构成授权。

## 1. Hub 接收

- **H1** 只接受 `POST /webhooks/<repo-key>`。必须先按原始请求体校验 `X-Hub-Signature-256`（常量时间比较），再解析 JSON，然后核对 `repository.id` 等于登记的数字 ID，`X-GitHub-Delivery` 格式合法。
- **H2** 只把两类事件转成信号，其余事件返回 202 `ignored`：登记维护者（按数字用户 ID）给开放 Issue 加就绪标签 → `issue-ready-signal`；开放 PR 上提交的 `commented` 或 `changes_requested` Review → `review-signal`，且始终带 `requiresHumanConfirmation: true`；`commented` 的信号只供通知，不能触发修订（B2）。信号不含正文。
- **H3** 按（仓库, 投递 ID）和（仓库, 原始请求体 SHA-256）去重；重复返回 202 `duplicate`。
- **H4** 应用只实施协议级硬上限：Webhook 请求体最大 25 MiB（GitHub 单次投递上限），执行器 HTTP 请求体最大 4 KiB，超出返回 413 并关闭连接；请求头 8 KiB、头部超时 8 秒、整请求超时 10 秒。站点级的请求大小、速率、IP 策略由入口负责（D2）。
- **H5** 轮换期间同时接受当前与下一把 secret；只有新 secret 签名、Hook ID 匹配的 ping 才能确认轮换完成。

验证：`test/hub.test.js`、`test/github-webhook.test.js`、`test/rotation.test.js`。

## 2. 投递语义

- **Q1** 至少一次投递，不保证只一次。执行器必须按信号 `id` 幂等处理。
- **Q2** 租约 60 秒；到期可被重新领取。`retry` 按 2^n 秒退避、上限 60 秒；第 5 次失败进入 `dead`。`done` 只表示收件。
- **Q3** HTTP 与 WebSocket 共用一个队列；多个执行器订阅同一仓库是竞领，不是广播。
- **Q4** 暂停仓库只停止新领取，继续接收、保留已有租约和回执。
- **Q5** 订阅、token 轮换、撤销热生效；无效登记不替换正在生效的配置；授权变化时服务端关闭相关 WebSocket 连接。已发出的信号无法撤回。

验证：`test/hub.test.js`、`test/worker-socket.test.js`、`test/dispatch.test.js`、`test/ctl.test.js`。

## 3. 监听与入口

- **L1** Hub 默认只在回环提供 HTTP（`HOOKHUB_PORT`）。`HOOKHUB_WEBHOOK_BIND` 可增加一个 RFC 1918 IPv4 监听，只提供 Webhook；不接受公网 IP、域名或通配地址。
- **L2** `/healthz` 与旧 HTTP 执行器接口（`/v1/workers/<id>/claim|ack`）只在回环提供，禁止接入任何网关。
- **L3** WebSocket 执行器监听默认关闭，端口必须不同于 `HOOKHUB_PORT`，地址为回环或 RFC 1918 IPv4；只提供 `GET /v1/ws/workers/<id>` 升级和同路径的 `HEAD` 诊断，拒绝带 `Origin` 的请求。该配置只写在 systemd drop-in，不写 `service.env`。
- **L4** 公网只能经部署方管理的 HTTPS/WSS 入口到达。入口必须原样透传正文和 `X-GitHub-Event`、`X-GitHub-Delivery`、`X-Hub-Signature-256`，WS 路由保留 `Authorization` 与握手头；必须设置站点级请求体与速率限制；禁止记录正文和鉴权头；禁止在 URL 中放 token。
- **L5** GitBroker 的私有证明接口只用 `/run/` 下的 Unix socket，属主 `hookhub:hookhub-proof`、模式 0660，禁止接入网关。

验证：`test/hub.test.js`、`test/service-config.test.js`、`test/smoke.test.js`、`test/worker-socket.test.js`。

## 4. 凭据

- **K1** 每仓库 Webhook secret、每执行器 token 均为 32 字节 CSPRNG 随机数，以 64 位小写十六进制表示；secret 不跨仓库复用，token 摘要不跨执行器复用。配置只保存 token 的 SHA-256。
- **K2** 明文 token、配对码只在生成时显示一次；禁止出现在命令参数、URL、日志、提示词和仓库中。
- **K3** 操作员 CLI 的 GitHub App 只授 Webhooks 写，密钥用 `systemd-creds` 主机加密保存；每次只为一个已登记仓库换取不超过 1 小时的令牌，不落盘。
- **K4** GitBroker 使用另一个 App，只授 Contents、Pull requests 读写和 Issues、Metadata 只读，禁止 Workflows、管理和绕过规则的权限；每个请求按单仓库、最小权限换令牌，并核对 GitHub 实际返回的权限与仓库。
- **K5** 撤销与轮换后旧凭据立即失效，回滚不得复活已撤销的凭据。

验证：`test/github-app.test.js`、`test/ctl.test.js`、`test/automation.test.js`、`test/broker.test.js`。

## 5. GitBroker 与自动开发（默认关闭）

- **B1** 开工必要条件同时满足：设备已配对且证明有效；信号已由该设备签收（经 L5 核实）；仓库策略为 `start` 或 `revise`；Broker 向 GitHub 复核仓库 ID、Issue 开放、带就绪标签，且最近一次加该标签的人在维护者名单中。
- **B2** Review 修订还须：策略为 `revise`、维护者在 15 分钟内单独核准该信号、Broker 向 GitHub 复核该 Review 状态为 `CHANGES_REQUESTED`（`COMMENTED` 等其他状态一律拒绝）、Review 作者是维护者、PR 当前 head 与上次提交一致。Broker 不批准、不合并 PR。
- **B3** 提交包必须满足：基于授权基础提交的线性历史，最多 32 个提交、每提交最多 200 个路径；只允许普通文件和可执行文件模式；禁止符号链接、子模块和 `.git`、`.github`、`.gitmodules`、`.gitattributes` 路径；压缩包不超过 16 MiB。推送用精确的 `--force-with-lease`：新分支必须原本不存在，修订必须快进。
- **B4** 只推 `agent/issue-<n>-<task>` 分支，目标为默认分支；不接受客户端指定的远端、API 或分支。
- **B5** 并发、滚动 24 小时任务数和预算预留按仓库策略限制；预留不等于实际账单。
- **B6** `agent/` 分支上的 CI 运行的是模型写的代码，必须视为不可信：不得获得 secrets、写权限令牌或 self-hosted runner。未满足前仓库只能用 `notify`。
- **B7** 构建端与控制端分账户隔离；构建失败或阶段不明时阻塞任务，不自动重复调用模型。

验证：`test/broker.test.js`、`test/automation.test.js`、`test/gitbroker-git.test.js`、`test/runner.test.js`、`test/failure-codes.test.js`。操作步骤见 [GITBROKER.md](GITBROKER.md)。

## 6. 主机、用户与资源

- **U1** Hub 使用专用无登录非 root 用户和组（默认 `hookhub`）；GitBroker 使用另一个（默认 `gitbroker`），彼此不能读对方的配置和数据库。禁止 sudo、容器权限和业务凭据。版本测试用独立无特权用户 `hookhub-check`。
- **U2** `hub.json` 为 root 持有 0600，由 systemd 交付；运行时 SQLite 及其 WAL 文件属服务用户 0600，目录 0700。禁止设成 root:0600。部署与回滚不清理、不替换状态。
- **U3** 保留仓库中 systemd 单元的安全项和默认 slice；主机差异（用户、组、资源上限、可选监听）只用 drop-in 覆盖，不改仓库模板。

验证：`test/release.test.js`、`test/smoke.test.js`、`systemd-analyze verify`。

## 7. 版本、发布与部署

- **R1** 变更经 PR 和 Linux 全套测试进入 `main`；不自批、不自行合并。合并后只给实际 `main` 提交打与 `package.json` 一致的 tag，记录完整 40 位 SHA；禁止给 PR head 打发布 tag。
- **R2** checkout 与运行目录分离。管理员核实完整 SHA 位于已核实 `origin/main` 的第一父链上，再导入完整 bundle；生产部署工具不联网，不在可写 checkout 中运行特权代码。`prepare` 只构建和验证；`deploy`/`rollback` 切换版本并核验回环 `/healthz` 返回准确 SHA，失败自动恢复上一版本。
- **R3** Hub 升级不重启或改动 GitBroker；二者必须按同一已审核 SHA 分别重启，禁止跨版本运行。部署不配置、不重载入口。

验证：`test/release.test.js`、`test/release-source.test.js`、`test/ui.test.js`。

## 8. 日志、容量与性能基线

- **O1** 日志只记录固定格式的状态与标识符（仓库 key、执行器 ID、信号 ID、任务 ID、HTTP 状态码、Git 子命令名）。禁止记录请求正文、Issue/Review 文本、token、secret、租约、证明头和带凭据的 URL。
- **O2** 对外错误只返回固定的拒绝码，不回显上游响应正文。
- **O3** 容量假设：单主机、低频事件（标签与 Review），信号与审计记录不自动清理。WebSocket 最多 32 个同时连接，单帧 2 KiB，每 20 秒心跳；空队列扫描在同一轮内共享空结果。基准方法与数据见 [bench/README.md](../bench/README.md)。超出这些假设（多主机、高频事件、长期保留策略）须先修订本契约。
- **O4** SQLite 使用 WAL、`synchronous=FULL`、`busy_timeout` 3 秒；所有状态变更在 `BEGIN IMMEDIATE` 事务内完成。

## 9. 接口版本与变更规则

| 接口 | 当前版本 | 位置 |
| --- | --- | --- |
| Webhook 路由与信号格式 | `issue-ready-signal`、`review-signal` | `src/hub.js` |
| 执行器 HTTP（回环） | v1：`/v1/workers/<id>/claim\|ack` | `src/hub.js` |
| 执行器 WebSocket | protocol 1 | `src/worker-socket.js`、[WORKER-WEBSOCKET.md](WORKER-WEBSOCKET.md) |
| 设备证明 | `hgc-v1` | `src/delivery-proof.js`、`agent/hgc.mjs` |
| GitBroker API | v1：`/v1/broker/<op>` | `broker/server.js` |
| Hub 状态格式 | state-format 1 | `deploy/state-format`、`src/store.js` |
| Broker 数据库 | `user_version` 1 | `broker/state.js` |
| hgc 日志与失败码 | 码表 1 | `agent/hgc.mjs`、[AUTOMATION.md](../agent/AUTOMATION.md) 第 4 步 |

- **V1** 不兼容的改动必须提升对应版本号，并在 PR 中写明兼容性、迁移、回滚和运维影响。兼容的扩展（新增可选字段、新拒绝码）不提升版本号，但同样写入 PR；Broker 新增拒绝码须同时加入 `agent/hgc.mjs` 的客户端白名单，由 `test/failure-codes.test.js` 核对。hgc 已有失败码的改名、拆分或删除属于不兼容改动，PR 须写明受影响的告警规则。
- **V2** 部署工具拒绝不认识的状态格式；本仓库不提供跨状态格式的自动迁移。
- **V3** 本契约的修订提升标题中的版本号，并列出与上一版的差异。

## 附：v5 相对 v4 的变化

- **D6** B2 写明 Review 修订只接受 Broker 向 GitHub 复核为 `CHANGES_REQUESTED` 的 Review；H2 注明 `commented` 的 `review-signal` 只供通知。这是把既有实现写进契约，代码行为不变；由 `test/broker.test.js` 验证。其余条款不变。

## 附：v4 相对 v3 的变化

- **D5** 第 9 节新增“hgc 日志与失败码”一行，V1 写明客户端白名单须与 Broker 拒绝码同步，已有失败码的改名、拆分或删除按不兼容改动处理。其余条款不变。

## 附：v3 相对 v2 的变化

- **D1** 改为编号条款，每节标明验证所用的测试；新增组件表（第 0 节）、日志与容量基线（第 8 节）、接口版本表（第 9 节）。
- **D2** 新增协议级请求体硬上限（H4）：v2 规定应用不做请求大小限制，但 Hub 必须先读完正文才能验签，入口配置失误时一个超大请求即可耗尽内存。25 MiB 是 GitHub 自身的投递上限，不是站点策略；站点级限制仍由入口负责。
- **D3** 明确 `agent/` 分支 CI 为不可信代码（B6），作为启用 `start` 的前提。
- **D4** 明确信号与审计记录不自动清理，以及触发修订的容量边界（O3）。
- 部署、凭据、监听、发布的既有要求不变。
