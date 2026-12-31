# OpenCode CLI 集成

Inkstone 支持浏览、搜索和管理 OpenCode CLI 的对话历史。与 Claude Code / Codex 使用 JSONL 文件不同，OpenCode 将数据存储在 SQLite 数据库中，因此后端采用只读方式打开数据库，并直接透传原始数据供前端渲染。

## 数据目录与存储结构

数据目录：

```
~/.local/share/opencode/
  opencode.db                  # SQLite 数据库（主要数据源）
  storage/session-meta/        # Sidecar 元数据目录
    {session-id}.json          # 自定义元数据：customName / tags / isFavorite
```

主要表结构：

| 表名 | 说明 | 关键字段 |
|------|------|---------|
| `project` | 项目信息 | `id`, `worktree`, `name` |
| `session` | 会话信息 | `id`, `project_id`, `title`, `directory`, `model`, `tokens_*`, `cost` |
| `message` | 消息 | `id`, `session_id`, `data` (JSON) |
| `part` | 消息部分 | `id`, `message_id`, `session_id`, `data` (JSON) |

`message.data` 为 JSON，含 `role`、`tokens`（input / output / reasoning / cache）、`modelID`、`providerID`、`cost`、`time`。`part.data` 按 `type` 区分，前端渲染分支如下：

| part 类型 | 内容 | 前端渲染 |
|-----------|------|---------|
| `text` | 消息文本 | Markdown 渲染 |
| `reasoning` | 思考过程 | 可折叠 Reasoning block |
| `tool` | 工具调用 | 可折叠 Tool block（工具名 + 状态） |
| `step-start` / `step-finish` | 内部状态 | 忽略 |

## 数据读取与透传

### 只读连接与降级

- `getOpenCodeDb()` 使用 `better-sqlite3` 只读模式打开 `~/.local/share/opencode/opencode.db`，不影响 OpenCode 正常运行。
- 数据库文件不存在时所有 OpenCode 功能静默跳过，不影响 Claude Code / Codex 数据。

### 透传方案

- 后端不做格式转换：`getOpenCodeSessionMessages()` 直接读取并返回完整 `parts` 数组，字段名保持 OpenCode 原始格式；响应含 `source: "opencode"`、`model`、`tokens`、`cost`。
- `extractOpenCodeSessionMeta()` 提取会话标题、模型、Token 统计等元数据；sidecar 中的 `customName` 优先级最高。
- 前端 `chat-view.js:renderOpenCode()` 按 `source` 走独立渲染分支；侧边栏项目列表按数据源分组（`🔵 OPENCODE`），分组收起状态经 `localStorage` 持久化。

### 项目归属与 Sidecar

- 项目按 `session.directory` 归属，项目 ID 格式为 `opencode:` + `project.id`；目录与 Claude Code / Codex 重叠时仍独立显示。
- Sidecar 元数据存于 `~/.local/share/opencode/storage/session-meta/{sessionId}.json`，由 `readOpenCodeSidecarMeta()` / `writeOpenCodeSidecarMeta()` 读写（带文件系统缓存），`PUT /meta` 路由经 `isOpenCodeProject()` 分支处理。

## API 变更

- `GET /api/projects`：项目响应新增 `source: "opencode"`，ID 如 `opencode:2bf83a6f1318c9a75851ce22014d2185af939cf3`。
- `GET /api/projects/:pid/sessions/:sid`：返回 `source: "opencode"`、完整 `messages`（含 `parts`）、`model`、Token 统计、`cost`；`fileChanges` 为空数组（OpenCode 不记录文件变更）。
- `GET /api/stats`：使用 SQLite `session` 的累计用量列，与会话详情的 `usageTotals` 口径一致。消息数单独统计，日和模型用量按会话最近活动日期与会话模型归属。
- `POST /api/open-terminal`：会话恢复命令为 `opencode -s {sessionId}`。

## 性能与已知限制

- 普通项目列表使用 `getOpenCodeProjects()` 的 30 秒缓存。Stats 直接查询会话累计列和消息数，缺失的用量列按零处理。
- 搜索需遍历所有消息的 `part.data`，性能可能不如 JSONL 文件扫描。
- `step-start` / `step-finish` 事件当前被忽略；Diff 视图对 OpenCode 会话无效。

## 涉及代码

| 位置 | 文件 | 关键函数 |
|------|------|---------|
| 后端 | server.js | `getOpenCodeDb()` / `listOpenCodeProjects()` / `getOpenCodeProjects()` / `isOpenCodeProject()` |
| 后端 | server.js | `readOpenCodeSidecarMeta()` / `writeOpenCodeSidecarMeta()` / `extractOpenCodeSessionMeta()` / `getOpenCodeSessionMessages()` |
| 前端 | public/modules/chat-view.js | `renderOpenCode()` |
| 前端 | public/app.js | `renderProjectList()` 中的 OpenCode 标识 |
| 样式 | public/style.css | `.project-group-header.opencode` 蓝色圆点 |
