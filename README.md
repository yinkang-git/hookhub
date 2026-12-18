# HookHub

独立的 GitHub Webhook 转发中心：验签、去重、持久化，把“维护者给 Issue 加就绪标签”和“PR 收到修订型 Review”两类信号投递给已登记的执行器。收到信号不等于获准开工。可选的 GitBroker 在受控条件下代执行器读代码、推任务分支并开 PR，不合并。

**一切以 [HookHub 契约 v5](deploy/CONTRACT.md) 为准**：组件边界、监听、凭据、投递语义、发布规则和接口版本都在那里，本页和其他手册只讲怎么操作。

## 文档

| 我要… | 看这里 |
| --- | --- |
| 在服务器上第一次装好并日常用 `hh` | [快速开始](deploy/QUICKSTART.md)、[hh 管理台](deploy/TERMINAL.md) |
| 按 SHA 部署、回滚、发布 | [版本部署](deploy/RELEASES.md) |
| 配 HTTPS/WSS 入口 | [生产入口](deploy/PRODUCTION.md) |
| 管 GitHub App、Webhook secret、执行器 token | [凭证手册](deploy/AUTH.md) |
| 用命令行登记、查队列、手工领 Issue | [hookhubctl 操作](deploy/OPERATIONS.md) |
| 让开发机通过 WSS 收信号 | [WebSocket 执行器](deploy/WORKER-WEBSOCKET.md) |
| 启用自动开发 | [GitBroker](deploy/GITBROKER.md)、[hgc 客户端](agent/AUTOMATION.md) |
| 看性能基准 | [bench](bench/README.md) |

## 本地验收

需要 Node.js 24+ 和 Git；`ws` 已内置在 [vendor/ws](vendor/ws/UPSTREAM.md)，无需 `npm install`。

- Linux：`npm test` 跑全套。
- Windows：`node --test test/agent-receiver.test.js test/worker-socket.test.js`，覆盖收件、鉴权与重连；服务端管理、权限和发布测试依赖 Linux。

测试只用本机 HTTP、模拟签名、临时 SQLite 和测试身份，不访问公网。公网投递要在隔离仓库另行验收。

## 最小本地运行

在私有配置 `hub.json`（0600）登记，数字 ID 换成 GitHub 的仓库和维护者 ID：

```json
{
  "repositories": [
    { "id": 123, "key": "sandbox", "secret": "<64 lowercase hex>", "readyLabel": "可开发", "maintainers": [456] }
  ],
  "workers": [
    { "id": "sandbox-worker", "repo": "sandbox", "tokenHash": "<sha256 hex of the worker token>" }
  ]
}
```

secret 和 token 的生成与保存规则见契约 K1、K2；`tokenHash` 是 64 字符 token 原始 ASCII 文本（不含换行）的 SHA-256。禁止把真实配置、token 或状态库提交进仓库。

```sh
mkdir -m 700 state
HOOKHUB_CONFIG="$PWD/hub.json" HOOKHUB_STATE="$PWD/state/hub.sqlite" npm start
# 另开终端：令牌隐藏输入，不进命令历史
read -rsp 'Worker token: ' HOOKHUB_WORKER_TOKEN; echo; export HOOKHUB_WORKER_TOKEN
HOOKHUB_WORKER=sandbox-worker npm run demo-worker -- --once
```

示例执行器只打印信号类型并确认收件；省略 `--once` 持续轮询。生产凭据不要写进命令、终端历史或 Agent 环境。

## 服务器监听配置

复制 `deploy/service.env.example` 为 root 控制的 `/etc/hookhub/service.env`，只填需要的项（契约 L1–L3）：

| 配置 | 行为 |
| --- | --- |
| `HOOKHUB_NODE` | Node 24+ 的绝对路径，默认 `/usr/bin/node` |
| `HOOKHUB_PORT` | 回环端口（可选私网监听共用）；留空用默认值 3192 |
| `HOOKHUB_WEBHOOK_BIND` | 默认空。填一个本机 RFC 1918 IPv4 才增加只收 Webhook 的私网监听 |

WebSocket 监听用 `HOOKHUB_WS_PORT` / `HOOKHUB_WS_BIND`，只写在 systemd drop-in，见[生产入口](deploy/PRODUCTION.md#可选远程执行器-websocket)。
