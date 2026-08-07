# Reasonix CLI 集成

## 概述

支持读取 Reasonix（DeepSeek-Reasonix，Go v1.8.1+ 默认分支）的对话历史，与 Claude Code / Codex / OpenCode / OMP 并行展示。侧边栏新增 `REASONIX` 分组，会话按项目目录（`projects/<slug>/sessions`）或全局（`sessions/`）归属。关联文档：[技术架构](architecture.md) · [数据存储](data-storage.md) · [API 参考](api-reference.md) · [浏览与导航](browse-and-navigate.md) · [统计面板](stats.md)

## 数据目录

Reasonix Go 版 home（可用 `REASONIX_HOME` / `REASONIX_STATE_HOME` 覆盖）：

| 平台 | 路径 |
|------|------|
| Windows | `%APPDATA%\reasonix`（即 `C:\Users\<user>\AppData\Roaming\reasonix`） |
| macOS / Linux | `~/.reasonix` |

- `sessions/` — 全局平铺会话；`projects/<slug>/sessions/` — 项目级会话（slug = 路径分隔符替换为 `-`）
- `archive/` — compaction 存档（不纳入，避免重复计数）；`stats/YYYY-MM-DD.jsonl` — 请求级 token 用量（本工具未解析）
- legacy 0.x（TypeScript 版）旧路径为 `~/.reasonix`，v1.8.1 起自动迁移到新 home；本工具只读 Go 版目录

## 会话文件与旁车文件

- 主文件 `<YYYYMMDD-HHMMSS.mmm>[-<model>].jsonl` 可能仅为 0 字节 checkpoint；`<stem>.events.jsonl` 一旦存在即为**权威 transcript**（追加式事件日志），两者并存时解析 `.events.jsonl`
- **分支会话**：崩溃恢复 / 快照冲突生成 `<stem>-recovery-<hash>` fork，作为独立会话并列展示（`.meta` 中 `parent_id` 指向父会话、`name` 为 "Recovered unsaved changes from stale runtime"）
- 旁车文件（**全部排除**）：
  - `<stem>.jsonl.meta` — BranchMeta（**snake_case**）：`workspace_root` / `topic_title` / `preview` / `model` / `created_at` / `updated_at` / `turns` / `scope` / `name` / `parent_id` 等
  - `<stem>.conflicts.jsonl` — 分支冲突日志（文件名以 `.jsonl` 结尾但内容不是消息，必须排除）
  - `event-index.json` / `goal-state.json` / `recovery.json` / `telemetry.json` / `ckpt/` / `jobs/` / `subagents/`（子代理会话）

## JSONL 消息格式

主文件每行一条消息；`.events.jsonl` 每行一个批次 `{"schema_version":1,"type":"replace|append","revision":N,"messages":[...]}`。消息字段：`role`（user / assistant / tool）、`content`、`raw_content`、`reasoning_content`、`reasoning_status`、`tool_calls`、`tool_call_id`、`name`、`workDurationMs`、`createdAt`（Unix 毫秒时间戳）。

- **无 per-message token usage**（usage 是请求级聚合，在 `stats/` 每日文件里）
- 首条 user 消息可能带系统注入前缀（`<capability-route>` / `<reasoning-language>` / `<response-language>`），不作为标题 / 首条 prompt

## 项目分组与路径解析

项目 ID：`reasonix:<slug>`（项目级）或 `reasonix:global`（全局）；会话 ID = 文件名 stem。

项目路径解析优先级（`listReasonixProjects`）：
1. 会话 `.meta` 的 `workspace_root`（最准确）
2. `desktop-projects.json` 的 root → topic_id 映射（`.meta` 有 `topic_id` 时）
3. 内容路径探测 `detectReasonixProjectPath()`：JSON.parse 后递归收集字符串中的 Windows 绝对路径，取公共前缀（规避反斜杠转义干扰）
4. slug 近似解码（有损，最后兜底）

会话标题优先级：customName > `topic_title` > `name`（recovery 分支名）> `preview` > 首条用户消息 > "Untitled"。老格式会话 `.meta` 可能缺 `workspace_root` / `topic_id`，此时路径依赖内容探测（启发式，极端情况可能不准）。

## 消息标准化

后端将 Reasonix 消息标准化为内部格式（与 Claude 的 `parseSessionMessages()` 一致），前端直接复用默认渲染器：

| Reasonix 消息 | 内部格式 |
|--------------|---------|
| `user` | `{ type:'user', text }`（stripXmlTags 清理） |
| `assistant` | `{ type:'assistant', model, blocks:[thinking, text, tool_use] }`（`reasoning_content`→thinking、`tool_calls`→tool_use；**model 取自 `.meta`**，会话级） |
| `tool` | `{ type:'tool', name, text, toolCallId }` |

连续 assistant 消息合并为一个 turn（`mergeAssistantTurns()`）。

前端：侧边栏 `REASONIX` 分组（青色圆点）、会话卡片 source 标签 `Reasonix`（青色）、详情页模型名来自 `.meta` 的 `model`（如 `deepseek/deepseek-v4-flash`）；Reasonix home 不存在时所有功能静默跳过，不影响其他数据源。

## API 与恢复

- `GET /api/projects`：响应新增 `source: "reasonix"`
- 会话详情：标准化 `messages`、`model`（来自 `.meta`）、sidecar 元数据；`fileChanges` 恒为空（不记录文件变更，Diff 视图不适用）
- sidecar 元数据存于 `<Reasonix home>/session-meta/{sessionId}.json`（自定义目录，不污染官方目录）
- 恢复命令：`reasonix --resume {sessionId}`（按 ID 前缀匹配）
- 搜索 / 统计（仅会话数与消息数，无 token）/ 时间线 / Prompt Library / 导出均支持

## 性能与扩展指南

- 缓存：`getReasonixProjects()` 30s TTL；`extractReasonixSessionMeta()` 以 JSONL mtime + `.meta` mtime + sidecar mtime 联合失效；只读访问官方目录
- 关键函数（server.js）：`findReasonixJsonlFiles()`（排除旁车，events 优先）、`collectReasonixMessageObjs()`（兼容单消息与批次）、`reasonixMessageToInternal()`（标准化）
- 若解析 `stats/YYYY-MM-DD.jsonl`（每行 `{ts,model,prompt,completion,reasoning,cache_hit,cache_miss,total,requests}`）：在 `/api/stats` 按 `ts` / `model` 聚合（无项目字段，只能全局）；若支持 `REASONIX_STATE_HOME`：在 `server.js` 常量处读环境变量并回退默认路径

其他限制：`archive/` 与 `subagents/` 不纳入（避免重复计数 / 噪声）；legacy 0.x 不读取；Reasonix 不记录文件变更。
