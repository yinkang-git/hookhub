# HGC 自动开发客户端

只在具备独立执行环境、获授权的设备上启动；普通 `receive.mjs` 仍只收件。自动模式需要独立 Broker、设备配对和服务端策略（默认 `notify`）。不要让模型获得设备凭据、配对码、GitHub 凭据或控制账号的 shell。服务端与菜单入口见 [GitBroker](../deploy/GITBROKER.md) 与[hh 管理台 §菜单](../deploy/TERMINAL.md#菜单)（菜单 9）。

## 配对与常驻

1. 用 `hh → 9 → 5` 生成无凭据提示词，核验固定版本和全部文件；入口非 443 必须明确端口。控制端和构建端需 Node 24+、Git，均无需 `gh` 或 PAT。
2. 先用 `hh → 9 → 1` 生成配对码，在本机专用账户执行 `node agent/hgc.mjs pair HTTPS_BROKER WSS_WORKER_URL`，按提示依次隐藏输入原 Worker token 与配对码（五分钟一次有效）。勿与原 `listen` 抢同一个连接。
3. Windows 用当前用户 DPAPI；Linux 依赖专用用户目录 0700 和文件 0600，未做额外磁盘加密。换机先撤销旧设备并轮换 Worker token，移走旧身份文件后重新配对。
4. 控制端准备私有 JSON 文件（Linux 0600）。可通过预配置 SSH 别名访问构建环境（关闭转发、固定主机密钥与远端强制命令），示例：

```json
{"launcher":"/usr/bin/ssh","args":["-T","-o","BatchMode=yes","-o","ForwardAgent=no","isolated-builder","/usr/bin/node /opt/hgc/agent/runner.mjs /etc/hgc/profile.json"]}
```

   Windows 可配置系统 OpenSSH 的绝对路径。`launcher` 是管理员受信任的隔离边界，禁止指向仓库脚本或直接在控制账户下运行构建程序。
5. 先验证隔离，再运行 `node agent/hgc.mjs serve /absolute/path/client.json`，保持前台或由用户级服务管理并等待 ready。仅在 WSS 发出 ready 后开始扫描；首次运行会处理该 WSS 地址下仍待处理的历史消息，启用前用 `inbox` 复核清单并标记过期项。不要并发运行同一身份的多个实例。

## 构建隔离

在独立、低权限构建账户或临时虚拟机安装相同文件。构建环境不得挂载控制账户目录，不得继承 GitHub 凭据、SSH agent、生产配置或宿主机管理权限。按仓库配置模型与测试程序（受信任的绝对路径和固定参数），示例（替换路径、仓库及 CLI 参数）：

```json
{"repositories":{"example/sample":{"agent":["/usr/local/bin/pi","-p","--no-session"],"test":["/usr/bin/node","--test"]}}}
```

模型程序从 stdin 获取任务，在当前目录提交 Git commit，退出 0 后运行器把基础包和候选提交包重建到新临时工作区再运行测试；测试不继承原工作区内未提交的文件、依赖目录和模型进程环境。需要安装依赖时在受控测试程序中独立准备；模型供应商身份仅配置在隔离执行环境，并限制费用和访问范围。固定测试命令不保证仓库代码可信，仍需隔离执行。配置文件置于工作区外、禁止模型修改。每次调用构建机执行 `node agent/runner.mjs /absolute/path/profile.json`，stdin 和 stdout 仅传输一份 JSON（含 Git pack），不传递控制端凭据；禁止输出启动横幅。构建账户必须有额外的进程组清理、磁盘、网络和时间限制。

## 运行与失败处理

- 无人值守路径在回执后取信号、复核当前授权，以任务 ID 保存本地阶段。构建失败或阶段不明时阻塞，不自动重复付费调用。提交包保存在控制端私有目录，提交成功删除；若 Broker 已进入 `publishing` 但提交包丢失，请人工核实任务分支与 PR，客户端不会重启模型。遇 `blocked` / `stale` 保留现场，维护者核查后移除并重新添加就绪标签产生新授权。Review 要求维护者用菜单 9 → 3 单独批准对应信号。服务端撤销能阻止后续 API，已开始的本机进程须单独停止。
- 日志每条失败输出 `{"id","code","failures","retryInSeconds"}`。`code` 是 Broker 固定拒绝码（如 `not-ready`、`wrong-base`、`forbidden-path`、`pr-mismatch`；`unavailable` 表示 Broker 内部失败，原因见 Broker journal）或本机码：
  - `build-blocked`：构建或测试失败、或上次运行中断导致阶段不明，任务已阻塞；
  - `blocked` / `stale` / `cancelled`：任务已终止；`inactive`：任务已过期或不在进行中（Broker 也返回同名码）；
  - `missing-tested-pack`：已进入 `publishing` 但本机没有测试通过的提交包；`not-submitted`：提交后 Broker 未确认；
  - `invalid-task` / `wrong-base`：Broker 返回的任务或基线不符；`broker-unavailable`：连不上 Broker、请求超时或入口返回非预期响应；
  - `check-task`：其他本机错误。
  拒绝码不含凭据。
- 重试按倍数退避：等待签收确认（`no-confirmed-delivery`）5 秒起、上限 1 分钟；等待维护者核准 Review 修订（`review-unconfirmed`）15 秒起、上限 5 分钟——该拒绝发生在 Broker 访问 GitHub 之前，也不写审计；5 分钟只是上限：客户端串行处理事件，正在运行的长任务会推迟其他信号重试，客户端离线时也不重试，错过时重启客户端即可清零退避并立即重试；`broker-unavailable` / `unavailable` 1 分钟起、上限 5 分钟；其他失败 1 分钟起、上限 1 小时。同一事件换了失败码重新计数，收到新的签收或重启客户端后重置。码表按[契约 §接口版本与变更规则](../deploy/CONTRACT.md#接口版本与变更规则) V1 管理，改名、拆分或删除已有码须在 PR 写明受影响的告警规则。客户端不会自动 mark 已终止的事件；维护者按上文核查后在收件箱 mark，之后不再轮询。Broker 端非预期失败写入 journal，只记录操作名与「GitHub HTTP 状态码」「Git 子命令 failed/timed out」这类固定信息。

## 手工路径

仅供可信操作员在隔离设备使用：停止常驻客户端，用 `node agent/hgc.mjs task checkout SIGNAL` 获取工作区，完成本地提交和测试后用 `task submit SIGNAL`，或 `task block SIGNAL`。不要在有凭据的控制账户上运行不可信代码；提交完成后在原收件箱 mark。此路径不代替 CI 或人工审核。
