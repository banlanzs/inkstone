# Reasonix CLI 集成

## 概述

支持读取 Reasonix（DeepSeek-Reasonix，Go v1.8.1+ 默认分支）的对话历史数据，与 Claude Code / Codex / OpenCode / OMP 的数据并行展示。侧边栏项目列表按数据源分组（新增 `REASONIX` 分组），Reasonix 会话按项目目录（`projects/<slug>/sessions`）或全局（`sessions/`）归属。

## 关联功能

- [技术架构](architecture.md) - 多数据源架构
- [数据存储](data-storage.md) - Reasonix JSONL 格式说明
- [API 参考](api-reference.md) - API 返回的 `source` 字段
- [浏览与导航](browse-and-navigate.md) - 项目列表中的 Reasonix 标识
- [统计面板](stats.md) - 统计数据包含 Reasonix 会话数

## 功能细节

### Reasonix 数据目录

Reasonix Go 版（v1.8.1+）的会话存储位置（可通过 `REASONIX_HOME` / `REASONIX_STATE_HOME` 覆盖）：

| 平台 | Reasonix home |
|------|--------------|
| Windows | `%APPDATA%\reasonix`（即 `C:\Users\<user>\AppData\Roaming\reasonix`） |
| macOS / Linux | `~/.reasonix` |

```
<Reasonix home>/
  sessions/                     # 全局平铺会话
  projects/<slug>/sessions/     # 项目级会话（slug = 路径分隔符替换为 -）
  archive/                      # compaction 存档（本工具不纳入，避免重复计数）
  stats/YYYY-MM-DD.jsonl        # 请求级 token 用量（本工具未解析）
```

> legacy 0.x（TypeScript 版）目录为 `~/.reasonix`（含 `config.json`、`sessions/<name>.events.jsonl`），v1.8.1 起自动迁移到新 home。本工具只读取 Go 版目录。

### 会话文件与旁车文件

- 主文件：`<YYYYMMDD-HHMMSS.mmm>[-<model>].jsonl`，例如 `20260807-110405.123456789-deepseek-v4-flash.jsonl`
- **注意**：主 `.jsonl` 可能只是 0 字节的兼容 checkpoint；`<stem>.events.jsonl` 一旦存在即为**权威 transcript**（追加式事件日志）。本工具在两者都存在时解析 `.events.jsonl`。
- **分支会话**：崩溃恢复/快照冲突会产生 `<stem>-recovery-<hash>` 前缀的 fork（`-recovery-` 出现在文件名中），与主会话并列显示为独立会话（`.meta` 中 `parent_id` 指向父会话、`name` 为 "Recovered unsaved changes from stale runtime"）
- 旁车文件（**全部不纳入**）：
  - `<stem>.jsonl.meta` — BranchMeta（**snake_case** 字段）：`workspace_root` / `topic_title` / `preview` / `created_at` / `updated_at` / `model` / `turns` / `scope` / `name`（recovery 分支名）/ `parent_id` 等
  - `<stem>.conflicts.jsonl` — 分支冲突日志（**重要：文件名以 `.jsonl` 结尾，但内容不是消息，必须排除**）
  - `<stem>.event-index.json` / `<stem>.goal-state.json` / `<stem>.recovery.json` / `<stem>.telemetry.json` / `<stem>.ckpt/` / `<stem>.jobs/` / `subagents/`（子代理会话）

### JSONL 消息格式

主文件每行一个消息；`.events.jsonl` 每行是一个批次 `{"schema_version":1,"type":"replace|append","revision":N,"messages":[...]}`。两种格式均兼容，消息对象字段：

```json
{"role":"user","content":"...","raw_content":"...","createdAt":1754380800000}
{"role":"assistant","content":"...","reasoning_content":"...","reasoning_status":"completed",
 "tool_calls":[{"id":"call_1","name":"read_file","arguments":"{\"path\":\"x\"}"}],"workDurationMs":20474,"createdAt":1754380801000}
{"role":"tool","content":"...","tool_call_id":"call_1","name":"read_file","createdAt":1754380802000}
```

- `createdAt` 为 Unix 毫秒时间戳
- 无 per-message token usage（usage 是请求级聚合，在 `stats/` 每日文件里）
- 会话首条 user 消息可能包含系统注入文本（`<capability-route>` / `<reasoning-language>` / `<response-language>` 开头），不作为标题/首条 prompt

### 项目分组与会话标识

- 项目 ID 格式：`reasonix:<slug>`（项目级）或 `reasonix:global`（全局平铺）
- **项目路径解析优先级**（`listReasonixProjects`）：
  1. 任一会话 `.meta` 的 `workspace_root`（最准确）
  2. `desktop-projects.json` 的 root → topic_id 映射（`.meta` 有 `topic_id` 时）
  3. 会话内容路径探测（`detectReasonixProjectPath()`：JSON.parse 后递归收集字符串中的 Windows 绝对路径，取公共前缀；规避 JSON 反斜杠转义干扰）
  4. slug 近似解码（有损，仅最后兜底）
- 会话 ID = 文件名 stem（如 `20260807-104933.210431900-session`）
- 会话标题优先级：用户 customName（sidecar）> `topic_title` > `name`（recovery 分支名）> `preview` > 首条用户消息 > "Untitled"

### 消息渲染（标准化适配方案）

**后端将 Reasonix 消息标准化为内部格式**（与 Claude `parseSessionMessages()` 输出一致），前端直接复用默认渲染器，无需专用渲染分支：

| Reasonix 消息 | 内部格式 |
|--------------|---------|
| `role: user` | `{ type: 'user', text }`（stripXmlTags 清理） |
| `role: assistant` | `{ type: 'assistant', model, blocks: [thinking, text, tool_use] }`（`reasoning_content` → thinking 块、`tool_calls` → tool_use 块；**model 取自 `.meta` 的 `model` 字段**，会话级） |
| `role: tool` | `{ type: 'tool', name, text, toolCallId }` |

连续 assistant 消息合并为一个 turn（`mergeAssistantTurns()`）。

### 前端标识

- 侧边栏项目列表新增 `REASONIX` 分组（青色圆点），状态通过 `localStorage`（`projectGroup_reasonix`）持久化
- 会话卡片 source 标签：`Reasonix`（青色）
- 详情页模型名显示 `.meta` 中的 `model`（如 `deepseek/deepseek-v4-flash`）

### 静默降级

如果 Reasonix home 目录（Windows `%APPDATA%\reasonix`，macOS/Linux `~/.reasonix`）不存在，所有 Reasonix 相关功能静默跳过，不影响其他数据源。

## 涉及的代码

| 位置 | 文件 | 关键函数 |
|------|------|---------|
| 后端 | server.js | `isReasonixProject()` - 判断项目来源（`reasonix:` 前缀） |
| 后端 | server.js | `findReasonixJsonlFiles()` - 递归查找会话文件（排除 subagents/.ckpt/.jobs 目录与 .conflicts.jsonl 旁车，events 优先） |
| 后端 | server.js | `reasonixSessionIdFromPath()` - 从文件名提取会话 ID |
| 后端 | server.js | `readReasonixBranchMeta()` - 读取 `.jsonl.meta`（snake_case 兼容 PascalCase） |
| 后端 | server.js | `readReasonixDesktopProjects()` - 读取 desktop-projects.json（topic_id → root） |
| 后端 | server.js | `detectReasonixProjectPath()` - 会话内容路径探测（workspace_root 缺失时） |
| 后端 | server.js | `collectReasonixMessageObjs()` - 兼容单消息行与 events 批次格式 |
| 后端 | server.js | `reasonixMessageToInternal()` - 消息标准化 |
| 后端 | server.js | `parseReasonixMessages()` - 解析会话消息 |
| 后端 | server.js | `extractReasonixSessionMeta()` - 提取会话元数据（带 mtime + sidecar mtime 缓存） |
| 后端 | server.js | `listReasonixProjects()` / `getReasonixProjects()` - 项目分组（30s TTL 缓存） |
| 后端 | server.js | `findReasonixSessionFile()` - 查找会话文件 |
| 后端 | server.js | `buildReasonixMarkdown()` - Markdown 导出 |
| 前端 | public/app.js | `SOURCE_LABELS` - `reasonix: 'Reasonix'` |
| 样式 | public/style.css | `.session-source.reasonix` / `.group-icon.reasonix` - 青色标识 |

## API 变更

### GET /api/projects

响应新增 `source: "reasonix"` 字段：

```json
{
  "id": "reasonix:d--documents-dev-repo-cli-history-hub",
  "name": "D:\\Documents\\Dev-Repo\\cli-history-hub",
  "shortName": "D:\\Documents\\Dev-Repo\\cli-history-hub",
  "sessionCount": 3,
  "source": "reasonix"
}
```

### GET /api/projects/:pid/sessions/:sid

Reasonix 会话响应包含：
- `source: "reasonix"`
- `messages`: 标准化内部格式消息数组
- `model`: 来自 `.meta` 的模型名
- `customName` / `tags` / `isFavorite`: sidecar 元数据
- `fileChanges`: 空数组（Reasonix 不记录文件变更，Diff 视图不适用）

### PUT /api/projects/:pid/sessions/:sid/meta 与 POST /api/sessions/batch-meta

Reasonix 会话的 sidecar 元数据存储在 `<Reasonix home>/session-meta/{sessionId}.json`（自定义目录，不污染官方目录）。

### GET /api/resume-command / POST /api/open-terminal

Reasonix 会话恢复命令：`reasonix --resume {sessionId}`。

### 其他 API

搜索、统计（仅会话/消息计数，无 token）、时间线、Prompt Library、导出（JSON 原样 / Markdown）均已扩展。

## 性能考量

- **项目缓存**：`getReasonixProjects()` 有 30 秒 TTL 缓存
- **元数据缓存**：`extractReasonixSessionMeta()` 使用 `sessionCache`（`reasonix:` 前缀键），通过 JSONL mtime + `.jsonl.meta`（BranchMeta）mtime + sidecar mtime 三者联合失效
- **只读访问**：不写入 Reasonix 官方目录，sidecar 存于独立的 `session-meta/`

## 已知限制

- Reasonix 消息不记录 per-message token usage，统计面板中 Reasonix 只贡献会话数/消息数，不贡献 token（usage 在 `stats/*.jsonl` 请求级文件，未解析）
- `archive/` 目录（compaction 存档）不纳入，避免与主会话重复计数
- `subagents/` 子代理会话不单独展示（避免重复/噪声）
- 老格式会话（`<时间戳>-<模型>.jsonl`）的 `.meta` 可能缺少 `workspace_root`/`topic_id`，项目路径依赖内容探测（启发式），极端情况下可能不准确（正常场景由 `desktop-projects.json` 或内容路径兜底）
- legacy 0.x（TypeScript 版）会话不读取（Go 版迁移时已自动导入）
- Reasonix 不记录文件变更，Diff 视图对 Reasonix 会话无效
- 会话 ID 含文件名时间戳，可能较长；`--resume` 按 ID 前缀匹配可用

## 修改指南

### 如果要解析 Reasonix 的 stats 每日文件（token 统计）

1. `stats/YYYY-MM-DD.jsonl` 每行一个请求：`{"ts":"...","model":"...","prompt":N,"completion":N,"reasoning":N,"cache_hit":N,"cache_miss":N,"total":N,"requests":1}`
2. 在 `/api/stats` 中按 `ts` 聚合到 `dailyMap`，按 `model` 聚合到 `byModelMap`（无项目字段，只能全局聚合）

### 如果要支持 Reasonix profile / REASONIX_STATE_HOME

1. `REASONIX_STATE_HOME` 覆盖时会话在 `<state root>/sessions/` 与 `<state root>/projects/`
2. 可在 `server.js` 常量处读取环境变量并回退默认路径
