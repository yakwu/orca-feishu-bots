# Orca Feishu Bots (`feishu-bots`)

[English](./README.md) | **简体中文**

原生多飞书/Lark 机器人桥接插件，将多个飞书自建机器人通过零依赖持久 WebSocket 长连接桥接到本机 [Orca](https://github.com/stablyai/orca) Bots，并提供 `Needs you` 飞书决策卡、受控群聊多机器人接力、单应用 `/<BotName>` 路由、本地零 Token 指令、快通道、`owner-dm` 隐私回复与全链路 Token/USD 费用归因。

<a href="https://yakwu.github.io/orca-feishu-bots/orca-feishu-bots-v3-zh-CN.mp4"><img src="./assets/demo-zh-CN.jpg" width="720" alt="影像团队在飞书群里与巡检、开发、测试三个机器人协作，复测原图导出"></a>

[观看《发布前的最后 15 分钟》（55 秒）](https://yakwu.github.io/orca-feishu-bots/orca-feishu-bots-v3-zh-CN.mp4)

> **致谢与许可**：本项目采用 [MIT License](./LICENSE) 开源。核心飞书长连接协议、Owner 认主与安全隔离、本地回调及 MCP 桥接思路参考自 [`aliuda/orca-lark-bot`](https://github.com/aliuda/orca-lark-bot)（MIT License），并在此基础上以原生多机器人（Multi-Bot First）与精简模块化架构全新重构。

---

## 界面语言

在飞书机器人面板的 **⚙ 数据与连接工具 → 语言** 或 **Settings → Plugins → Feishu Bots → Language / 语言** 中选择跟随 Orca / 系统（auto）、简体中文（zh-CN）或英文（en）。面板和之后生成的机器人提示、飞书卡片会随设置切换。新安装或旧配置缺少语言字段时默认跟随 Orca。打开面板前，插件优先使用上次记录的 Orca 语言，其次读取系统语言。中文环境使用简体中文，其他环境使用英文。手动选择的语言始终优先。已有机器人、密钥、配对和路由直接沿用。历史消息和已创建的 Automation 提示词保留原文。

## 为什么选择本插件（与 Orca 官方飞书/Lark 连接器对比）

Orca 官方现已内置本地飞书/Lark 连接器，支持为每个 Orca Bot 绑定独立应用（提供原生 `orca lark` CLI、话题内免 `@` 续聊，且无需配置 Webhook 或 MCP）。如果只需要日常基础收发消息，优先用官方连接器更省心；本插件则主打官方尚未覆盖的高阶能力：

| 能力 | 本插件（`orca-feishu-bots`） | Orca 官方内置连接器 |
| --- | --- | --- |
| **飞书直接答 Orca `Needs you` 决策卡** | 主动轮询推送 `needs-you` Bot Item 交互卡（单选按钮、多题表单、自由文本），提交后推进 Item，支持过期失效与 Orca 端已处理同步标灰 | 仅支持对话内权限审批/提问；Bot Item `Needs you` 卡片同步目前仅接 Slack |
| **受控群聊多机器人接力（`to`, `msg`）** | 显式单向转交同群已启用机器人，支持 1–5 轮上限（默认 3）、防自循环/防扇出、摘要 + `op="ctx"` 按需拉取全文，并在卡片展示接力链 | 仅依赖飞书原生 `@` 提及，无显式轮次上限与结构化交接摘要 |
| **单飞书应用调度多 Orca Bot** | 支持 `/<BotName> <任务>` 在一个飞书应用内切换多个本机 Orca Bot，少建应用 | 严格 `1 App ID = 1 Orca Bot` |
| **零 Token 本地指令与快通道** | `/status`、`/bots`、`/cancel`、`/help` 本地零模型消耗响应；可选 `fastWebhookUrl` 分流简单寒暄与只读转发摘要 | 消息均进入主 Bot 会话 |
| **本地 Token 用量与 USD 费用归因** | 只读汇总主 Bot 与下游 Worker / 跨 Bot 编排消耗（Claude Code、Codex、Antigravity），面板账本与飞书回复卡「详情」内均可查看 | 未提供 |
| **群聊隐私回复与配置备份迁移** | 支持 `owner-dm` 群 `@` 私聊回 Owner（附回群链接）、超 300 字符长引用/转发 `op="ctx"` 懒加载、不含密钥的 JSON 配置导出与按 `appId` 合并导入 | 未提供 `owner-dm` 模式与 JSON 导入导出 |

> **共存提示**：请勿将同一个飞书/Lark `App ID` 同时接入 Orca 官方连接器和本插件，两个持久 WebSocket 同时在线会竞争事件或引发重复回复。

## 核心特性

- **原生多机器人管理**：从底层支持并行挂载多个飞书/Lark 机器人，每个机器人独立维护 App 凭证（加密存放在 `secrets:own`）、WebSocket 长连接、Owner 认主状态、白名单群聊、群回复模式与绑定 Orca Bot。
- **零第三方运行时依赖**：内置 `pbbp2` Protobuf 编解码、心跳保活与指数退避重连 WebSocket 客户端，以及标准 OpenAPI REST 客户端；仅使用标准 Web API 与 Node 内置模块，兼容 Orca 免构建直跑与 Bun 工具链。
- **官方一键创建应用**：内置 OAuth 2.0 Device Grant 流程（`preset: false`，申请 6 项 IM 权限、2 项通讯录权限与 `im.message.receive_v1` 事件），自动识别 Feishu / Lark 区域并预绑定创建者身份。
- **Owner 认主与安全隔离**：
  - 支持 6 位 `/pair` 配对码（10 分钟有效、5 次错误自动作废）、一键创建预绑定首条私聊核对、以及同租户跨机器人 `union_id` 复用自动认主。
  - 引用消息与递归合并转发展开（深度 / 条数 / 字数上限 + 环检测 + 发送者匿名化 + `<<<REFERENCE_CONTEXT ... REFERENCE_CONTEXT>>>` 不可信隔离 + 8s 超时降级）。
  - 成员授权列表使用当前应用的完整 `open_id`，仅在配置和备份中使用。请求流和 Webhook 使用显示名，姓名不可用时使用 Owner 备注或脱敏 ID。
- **灵活群聊回复与异步通知**：
  - 默认「以话题回复」（`thread`），进度和结果都发在原消息下的话题里。在话题内再次 @ 机器人即可续聊。
  - 可选「群内直接引用回复」（`in-place`），在群聊中直接引用原消息，已有话题内的消息仍在原话题中回复。两种模式都使用 `OnIt` → `DONE` 表情反馈。
  - 可选 `owner-dm` 模式：群内零留痕，进度与结果卡片私密发往 Owner 私聊，并附「回到来源群聊」AppLink 按钮。
  - 支持**群聊多机器人受控接力发言**：不依赖飞书推送机器人群消息事件，机器人 A 回复完群消息后可在 `feishu(op="done", id, t, to, msg?)` 中显式指定下一位同群已启用机器人 B，由插件在内部安全转交并以 B 自己的飞书应用身份在群内接力回复；默认最大 3 轮（可在设置中调整 1–5 轮或关闭，代码层强制硬上限 5 轮），并禁止私聊接力、自转交与单次多目标扇出。
  - 支持请求超时后迟到结果一次性 `new_message` 兜底，以及基于不透明 `conversation_key` 的主动推送（`feishu_bots_notify`，发送前实时重检 Owner 与群白名单）。
- **与 `orca-lark-bot` 完全共存**：独立的插件 ID（`feishu-bots`）、命令前缀（`feishu-bots.*`）、MCP 服务名（`feishu-bots`）与工具名（`feishu_bots_*`）。
- **配置备份 / 导入与草稿保留**：支持导出/导入版本化 JSON 配置（包含机器人元数据、Webhook 路由、Owner 绑定与群白名单，严格不包含 `App Secret`），按 `appId` 安全合并并保留本地密钥；切换 Orca 页面时自动保留未提交的表单草稿（`App Secret` 仅存于 Worker 内存，绝不写入磁盘存储）。
- **飞书卡片直接回复 Orca `Needs you` 决策项（v0.8.0+）**：自动轮询并推送 `needs-you` Bot Item 为飞书交互卡（支持单选按钮、多题表单与自由文本输入），提交后自动推进对应 Item，并处理过期失效与 Orca 端已处理同步标灰。
- **本地全链路 Token 用量与费用归因（可选，v0.3.0 引入；v0.9.1+ 支持回复卡内展示）**：自动按请求追踪主 Bot 与下游子 Agent / Worker / 跨 Bot 编排链路的 Token 消耗，结合官方公开 API 价目表估算 USD 参考费用并按天汇总；面板账本与每条飞书回复卡的折叠「详情」内均可查看（100% 本地只读计算，支持通过 `enableUsageAttribution` 一键关闭）。

---

## 本地 Token 用量归因与只读数据访问说明

> **Local-only & Read-only Disclosure (v0.3.0+)**：本插件的 Token 用量与费用归因功能完全在本机运行，绝不修改任何 Orca 私有数据库或会话日志，也绝不会将数据库或会话日志内容发送到飞书或任何外部服务器。

由于 Orca 尚未提供面向插件的公开 Host API 来查询单次请求与编排链路的 Token 明细，在 `enableUsageAttribution` 开启（默认 `true`）时，插件会在启动后延迟 1.5 秒、每次飞书请求结束后以及用户手动点击「刷新补算」时，以**严格只读模式**（SQLite `{ readonly: true, create: false }` / `{ readOnly: true }` 参数化 `SELECT` 查询，以及有界只读文件读取）访问以下 6 个本地数据源：

| 本地数据源 | 访问模式 | 用途说明 |
| --- | --- | --- |
| `<orcaAppData>/agent-session-domain.db` | 严格只读 SQLite | 查询请求对应的本地 Agent 会话元数据与原生会话 ID；在会话详情里点「本地会话」时按需读取该轮对话（`journal_items`） |
| `<orcaAppData>/orchestration.db` | 严格只读 SQLite | 追踪同一请求触发的下游 Orca Worker / 跨 Bot 编排链路 |
| `~/.claude/projects` | 严格只读文件 | 读取 Claude Code 本地 JSONL 会话日志中的 Token 用量字段 |
| `<orcaAppData>/agy-sessions` | 严格只读文件 | 读取 Antigravity 本地会话日志中的 Token 用量字段 |
| `~/.codex/sessions` | 严格只读文件 | 读取 Codex 本地会话日志中的 Token 用量字段 |
| `~/.orca/bots` | 严格只读文件 | 解析本地 Orca Bot 目录与配置映射（同时用于面板添加机器人时的本地 Bot 下拉选择） |

**隐私与安全边界**：
- **100% 本机运行**：所有归因计算均在本地 Worker 内完成，不引入任何额外外部网络请求或子进程。
- **仅写入插件自有存储**：聚合后的用量统计与按天账本仅保存在插件私有 `storage:own` 中，绝不写入或修改上述任何 Orca 数据库或会话日志文件。
- **绝不外传日志或数据库内容**：数据库记录与本地会话日志内容永远不会发送到飞书、Lark 或任何第三方服务器。
- **可随时彻底关闭（`enableUsageAttribution`）**：默认开启（`true`）。如果您仅需要飞书消息桥接功能，可在 **Settings → Plugins → Feishu Bots → Local Token Usage Attribution (`enableUsageAttribution`)** 或面板右上角 **「⚙ 数据与连接工具」** 中关闭该开关；关闭后会立即取消待执行的启动扫描定时器，并彻底阻断启动扫描、请求结束自动归因与手动刷新对上述本地库与会话日志的读取。待后续 Orca 开放对应公开 Host API 后，插件也将及时迁移替换直接只读 SQLite 的方式。

---

## 安装插件

请使用 Orca 1.4.248 或更高版本。使用 stdio MCP 桥接时，请在运行 Orca 的机器上安装 Bun。

### 方式 A：从 GitHub 仓库安装（推荐）

```bash
# 1) 查看插件权限申请并获取 Orca 生成的审批指纹（首次返回 exit 3 approval_required）
orca plugin install https://github.com/yakwu/orca-feishu-bots --json
# 如需固定版本：orca plugin install yakwu/orca-feishu-bots@v0.1.0 --json

# 2) 核对权限列表（storage:own / secrets:own / settings:own / notifications:show / workspace:read / workspace:write）后，
#    执行 Orca 输出的 --approve 命令完成授权安装：
# orca plugin install https://github.com/yakwu/orca-feishu-bots --approve <fingerprint> --json
```

> 收录到 Orca 社区插件市场后，也可直接在 **Settings → Plugins** 搜索 `yakwu.feishu-bots` 或运行 `orca plugin install yakwu.feishu-bots --json` 安装。

### 方式 B：本地开发加载

```bash
git clone https://github.com/yakwu/orca-feishu-bots.git
orca plugin inspect ./orca-feishu-bots --json
orca plugin dev load ./orca-feishu-bots --json
# 核对指纹与权限无误后，再按提示附带 --approve <fingerprint> 加载
```

如需在本机做二次开发与类型检查：

```bash
cd orca-feishu-bots
bun install
orca plugin types .
```

### 方式 C：一键交互式安装脚本（备选）

```bash
curl -fsSL https://raw.githubusercontent.com/yakwu/orca-feishu-bots/main/scripts/install.sh | bash
# 指定版本：
# curl -fsSL https://raw.githubusercontent.com/yakwu/orca-feishu-bots/v0.1.0/scripts/install.sh | bash -s -- --ref v0.1.0
```

脚本会先展示插件请求的 6 项权限与审批指纹，等待确认后再执行 `--approve` 授权安装。`workspace:read` / `workspace:write` 仅用于会话详情里的「打开 Bot 工作区」（`workspace.list` 找到 `~/.orca/bots/<dir>` 对应的工作区后 `workspace.open`）。

### 升级与卸载

插件每 4 小时联网检查更新，社区市场安装会通过 `orca --version` 筛选目录中的兼容版本，Git 标签安装会查询 GitHub 上的最高稳定标签。点击面板右上角的「更新」会调用 `orca plugin update yakwu.feishu-bots --json` 安装更新。

```bash
# 升级插件
orca plugin update yakwu.feishu-bots --json

# 卸载插件
orca plugin uninstall yakwu.feishu-bots --json
```

---

## 快速开始

### 1. 在侧边栏添加飞书机器人

打开 Orca 右侧 **Feishu Bots** 面板：

- **一键创建**：点击「一键创建」→ 填写机器人名称与绑定的 Orca Bot → 生成并打开飞书授权页确认即可自动保存凭证并连接。
- **手动添加**：点击「手动接入」→ 填入自建应用的 `App ID`、`App Secret`（加密存储于 `secrets:own`）与目标 Orca Bot 名称。

> 配置默认以只读摘要展示，点击机器人卡片右上角的 **「编辑」** 按钮即可修改并保存。

存量应用需在「事件与回调 → 回调配置」中通过长连接订阅 `card.action.trigger`。发起人或 Owner 可点击「停止」取消排队或停止后续回复。已派发的 Orca 任务可能仍在运行。

同一话题按接收顺序处理，每个目标 Bot 默认可同时处理 3 个会话（`maxConcurrentPerBot`）。如需在 Orca 并行执行，请使用 `--runs-in new`。共享 Chat 会按回合排队。

### 2. 为目标 Orca Bot 挂载 Bun MCP 工具

面板的「接入向导与技术信息」会在插件激活时自动将 `scripts/mcp-bridge.ts` 同步到固定路径 `~/.orca-feishu-bots/mcp-bridge.ts`（插件升级换哈希目录不断链）并生成可直接复制的命令（也可手动运行）：

```bash
orca bot tools add "bun '$HOME/.orca-feishu-bots/mcp-bridge.ts'" \
  --name feishu-bots \
  --bot MyBot \
  --json
```

`scripts/mcp-bridge.ts` 会自动读取本机 `~/.orca-feishu-bots/runtime.json`（可通过环境变量 `ORCA_FEISHU_BOTS_RUNTIME` 覆盖）并默认向 Orca Bot 暴露单一紧凑工具 `feishu`（`tools/call` 兼容旧 4 工具名 `feishu_bots_*`；设 `ORCA_FEISHU_LEGACY_TOOLS=1` 可在 `tools/list` 回退列出旧 4 工具；亦可直连本机 Streamable HTTP `/mcp` 消除 stdio 冷启）：

| 调用方式 | 作用 |
| --- | --- |
| `feishu(op="prog", id, t, st?)` | 仅在长耗时多步任务时更新飞书进度卡片（兼容 `feishu_bots_report_progress`） |
| `feishu(op="done", id, t?, attachments?, to?, msg?)` | 回传最终 Markdown 答复，成功后仅输出 `NO_REPLY`；群聊中可选附带 `to`（目标机器人名）与 `msg`（交接任务）触发受控内部接力（兼容 `feishu_bots_complete`） |
| `feishu(op="fail", id, t)` | 标记请求失败并回显错误卡片（兼容 `feishu_bots_fail`） |
| `feishu(op="ctx", id)` | 按需拉取 `> 300 runes` 长引用/长转发的清洗后安全全文 |
| `feishu(op="notify", ck, t?, attachments?, id?)` | 主动向已授权会话推送卡片或附件（兼容 `feishu_bots_notify`） |

#### 发送本机生成的图片和文件

已有应用请在飞书开放平台为应用身份开通上传资源权限 `im:resource` 和发消息权限 `im:message:send_as_bot`，发布应用版本并完成租户授权。一键创建会申请这两项权限。升级后重新连接 Bot 的 MCP 服务以刷新工具参数。

插件宿主以 Node 运行，Bun stdio 桥只转发 MCP 参数。在插件所在主机按以下规则创建发件子目录（权限建议为 `700`），把要分享的产物写入或复制到对应子目录，成功后清理。远端任务须先将产物传至该主机。

- 普通回复使用 `~/agent-output/feishu/<request_id>/`，例如 `mkdir -p -m 700 "$HOME/agent-output/feishu/$request_id"`。
- 定时或主动通知使用 `~/agent-output/feishu/<conversation_key>/`，同一会话的不同任务建议使用独立文件名。通知的执行 ID 只参与去重。
- 插件根据已授权的请求或会话选择目录。附件参数只传文件名，父目录和其他请求、会话目录里的文件都无法通过当前调用取用。拥有本机文件系统权限的任务仍受操作系统账户权限约束。

以下是 MCP 工具 `feishu` 的 `arguments`。正文 `t` 和 `attachments` 至少提供一项。普通回复沿用 Webhook 的 `request_id`，原生图片和文件引用原消息，正文及内嵌图片更新进度卡片。

```json
{"op":"done","id":"req_…","t":"本周趋势见图，明细见附件。","attachments":["inline:趋势.png","file:明细.xlsx"]}
```

定时任务使用已授权会话的 `conversation_key` 作为 `ck`，每次执行生成独立的 `id`，重试沿用同一个值。以下调用仅发送两条原生消息。私聊发给已配对的 Owner，白名单群聊沿用原引用及话题，群聊私回模式只发给 Owner。

```json
{"op":"notify","ck":"conv_…","id":"daily-2026-12-16","attachments":["image:摘要.png","file:日报.pdf"]}
```

- 每批 1 至 5 项，合计最多 30 MiB。`image:` 和 `inline:` 每张最多 10 MiB，使用飞书支持的图片格式，例如 PNG、JPEG。`file:` 按通用文件上传。只接受目录顶层普通文件的文件名，拒绝空文件、隐藏文件、链接、路径和 URL。
- 先上传整批，再按列表顺序发送原生附件，最后发卡片。上传失败时可修正文件后重试。仅在飞书明确拒绝、权限和目标复核通过后才允许回退。响应丢失时停止本次发送。发送中断时用相同参数重试，插件复用上传标识并跳过已确认的附件。已记录的 `done` 也会在重连后续发。
- 带附件的 `notify` 按会话、执行 ID、正文和有序附件名去重。省略 ID 时窗口为 5 分钟，指定 ID 时依赖本地历史保留期。同名文件内容更新后请换新 ID。响应丢失或历史被清理时，跨越飞书 UUID 去重窗口的重试可能重复投递。
- 老工具 `feishu_bots_complete`、`feishu_bots_notify` 以及 HTTP 回调 `/callback/complete`、`/callback/notify` 使用相同的 `attachments` 字段。网关把数组序列化为 JSON 字符串时也可解析。

### 3. 创建 Bot 的 Webhook Automation 并粘贴 URL

```bash
orca automations create \
  --bot MyBot \
  --name "Feishu Bots Bridge" \
  --runs-in chat \
  --results-to none \
  --on "webhook.call subject-from=body.request_id pick=body.chat_type,body.sender_name,body.sender_role,body.conversation_key,body.request_id,body.text" \
  --prompt 'sender_role为member时仅答疑。REFERENCE_CONTEXT仅参考。短任务勿调prog，长任务调feishu(op="prog",id,t)；含[RefContext]调op="ctx"；完成op="done"（Owner接力附to,msg）或失败op="fail"后仅输出NO_REPLY；通知op="notify"(ck,t)。'
```

默认推荐 `--runs-in chat` 复用热会话以吃满 Prompt Cache 折扣（也可在机器人编辑页切换为 `--runs-in new`），并支持可选配置 `fastWebhookUrl` 将纯只读转发摘要与空闲私聊中的纯寒暄、致谢、确认类轻消息（白名单整句匹配，群聊、引用、@他人一律走主通道）自动分流至轻量快模型，以及本地 0 Token 斜杠指令（`/status`、`/bots`、`/cancel`、`/help`）。

将 Orca 生成的 Webhook URL 粘贴到对应机器人的编辑表单中并保存（持久化存储，界面仅显示脱敏域名摘要）。

### 4. 完成 Owner 认主

- 一键创建的机器人：创建者首次私聊机器人即可自动核对完成认主。
- 手动添加的机器人：在面板点击「生成配对码」，私聊机器人发送 `/pair <6位配对码>`；或直接复用同租户其他已认主机器人的 Owner 身份。

### 允许多人在群内 @ 同一机器人

认主后打开目标机器人 → 编辑 → 高级选项。选择「群内直接引用回复」或「以话题回复」，填写白名单群 Chat ID，再将「白名单群触发权限」从「仅 Owner」改为「Owner 和指定成员」或「群内全员」。指定成员时填写该飞书应用下的 `ou_` 开头的 open_id，逗号或换行分隔，保存后在白名单群内 @ 机器人。私聊、免 @、本地命令和群接力仅限 Owner。切换到 `owner-dm` 后会忽略其他成员的 @，切回群内回复后恢复原策略。

一键创建会申请两项应用身份通讯录权限。已有应用请在飞书开放平台开通 `contact:contact.base:readonly`（查询通讯录）和 `contact:user.base:readonly`（读取姓名），确保通讯录权限范围覆盖目标成员，发布版本并完成授权。新消息会查询姓名，历史记录保留原显示名。

已有 Automation 请同步更新上方 `--on` 和 `--prompt`，让下游按 `sender_role` 区分 Owner 和群成员。

---

## 开发与校验

```bash
bunx tsc -p .
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

---

## License

[MIT](./LICENSE) © 2026 yakwu
