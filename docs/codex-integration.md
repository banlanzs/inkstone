# Codex CLI 集成

## 概述

Inkstone 读取 OpenAI Codex CLI 的本地 JSONL 会话日志，与 Claude Code 等数据源并行展示。会话按工作目录（cwd）归属项目，侧边栏按数据源分组（🟢 CODEX CLI）。关联文档：[技术架构](architecture.md) · [数据存储](data-storage.md) · [API 参考](api-reference.md) · [浏览与导航](browse-and-navigate.md) · [统计面板](stats.md)。

## 数据目录

```
~/.codex/
  session_index.jsonl                # 会话索引（id → thread_name 映射）
  sessions/<year>/<month>/<day>/     # 按日期归档
    rollout-<timestamp>-<uuid>.jsonl # 单个会话文件
```

## JSONL 行格式

| type | payload.type | 说明 |
|------|-------------|------|
| `session_meta` | — | 会话元数据：`id`、`cwd`、`model_provider`、`cli_version`、`model` |
| `event_msg` | `user_message` / `agent_message` | 用户 / AI 消息（`message` 字段） |
| `event_msg` | `agent_reasoning` | 思考过程（`text` 字段） |
| `event_msg` | `token_count` | Token 用量（`info.total_token_usage` 为累计快照，`info.last_token_usage` 为单次用量） |
| `turn_context` | — | 轮次上下文：`cwd`、`model`、`effort` |
| `response_item` | — | 原始消息，透传到前端渲染（现代格式主要内容载体） |

## 会话与项目标识

- 会话 ID：从 `rollout-<timestamp>-<uuid>` 去掉 `rollout-` 前缀及时间戳段提取 UUID；`thread_name` 作为 `displayName`
- 项目 ID：`codex:` + cwd 路径（`/` → `-`），与 Claude Code 目录重叠也独立显示

## 消息透传（rawEvents）

后端不做格式转换，`parseCodexMessages()` 返回 `{ source: 'codex', sessionMeta, rawEvents }`，`rawEvents` 原样透传所有 `event_msg` 与 `turn_context` 行。前端按 `source` 走 `renderCodex()`（chat-view.js）专用渲染分支，保留 `reasoning_output_tokens`、`effort`、`cached_input_tokens` 等 Codex 独有字段。

| event_msg 类型 | 前端渲染 |
|---------------|---------|
| `user_message` | User turn（同 Claude） |
| `agent_message` | Assistant turn，模型名取自 `turn_context.model` |
| `agent_reasoning` | 可折叠 Reasoning block |
| `token_count` | 显示上一个助手轮次的用量，优先用 `last_token_usage`，也可取相邻累计快照的增量 |

详情与 Stats 共用整会话用量规则。存在有效累计快照时取最后一条，纯旧格式累加 `last_token_usage`。每日统计使用可归属到各 UTC 日期的增量。

## 关键函数（server.js）

| 函数 | 说明 |
|------|------|
| `readCodexSessionIndex()` / `findCodexJsonlFiles()` | 读取会话索引 / 递归查找 JSONL 文件 |
| `codexSessionIdFromPath()` | 从文件名提取会话 ID（去 `rollout-` 前缀） |
| `readCodexSessionHead()` | 读前 256KB 提取 cwd/model/cli_version（mtime 缓存） |
| `listCodexProjects()` / `getCodexProjects()` | 按 cwd 分组项目（30 秒 TTL 缓存） |
| `extractCodexSessionMeta()` | 提取元数据 + sidecar（mtime + sidecar 联合失效） |
| `parseCodexMessages()` | 透传原始事件，不做格式转换 |
| `isCodexProject()` / `findCodexSessionFile()` | 项目判断 / 会话文件定位 |

## API 变更

- `GET /api/projects` 与会话详情新增 `source: "codex"`；会话 `fileChanges` 固定为空数组（Codex 不记录文件变更）
- 搜索、统计、时间线、Prompt Library 均已遍历 Codex 数据

## 已知限制

- Codex 不记录 `gitBranch`（分支筛选不适用）与文件变更（Diff 视图无效）
- `response_item` 行透传到前端（现代格式主要内容载体；`event_msg.user_message`/`agent_message` 在 `response_item` 存在时被跳过，避免重复计数）
- sidecar 已支持：`~/.codex/sessions/session-meta/{sessionId}.json`（重命名 / 标签 / 收藏）；`~/.codex` 不存在时相关功能静默降级，不影响其他数据源
