# API 接口参考

## 概述

Inkstone 后端在 `server.js` 中提供 14 个 RESTful API 端点。除导出接口外均返回 JSON，错误统一为 `{ error: string }`（HTTP 400/404/500）。

- 数据源 `source` 取值：`claude` / `codex` / `opencode` / `reasonix` / `omp` / `pi` / `pidesk` / `dsh` / `workbuddy`
- 相关文档：[数据存储](data-storage.md) · [浏览与导航](browse-and-navigate.md) · [会话管理](session-management.md) · [搜索](search.md) · [统计](stats.md) · [时间线](timeline.md) · [Prompt 库](prompts.md)

## 端点总览

| # | 方法 | 路径 | 说明 |
|---|------|------|------|
| 1 | GET | `/api/projects` | 项目列表 |
| 2 | GET | `/api/sessions` | 统一会话列表（跨数据源，含 lite 模式） |
| 3 | GET | `/api/projects/:pid/sessions-full` | 项目下全部会话元数据 |
| 4 | GET | `/api/projects/:pid/sessions/:sid` | 单个会话完整消息（含分页） |
| 5 | PUT | `/api/projects/:pid/sessions/:sid/meta` | 更新会话元数据 |
| 6 | POST | `/api/sessions/batch-meta` | 批量更新元数据（软删除等） |
| 7 | GET | `/api/search` | 全局全文搜索 |
| 8 | GET | `/api/stats` | Token 与 WorkBuddy 积分用量统计 |
| 9 | GET | `/api/tags` | 全部标签（去重） |
| 10 | GET | `/api/timeline` | 时间线热力图数据 |
| 11 | GET | `/api/prompts` | 用户 Prompt 列表（分页） |
| 12 | GET | `/api/resume-command` | 恢复会话的 CLI 命令 |
| 13 | POST | `/api/open-terminal` | 打开终端恢复会话 |
| 14 | GET | `/api/projects/:pid/export` | 导出项目全部会话（zip） |

---

## 1. GET /api/projects

获取所有含会话的项目列表（八数据源聚合）。

**请求**：无参数。

**响应字段**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | string | 项目 ID（Claude 为目录名；Codex 前缀 `codex:`；Reasonix 为 `reasonix:<slug>`；omp 前缀 `omp:`） |
| `name` | string | 项目真实路径（从 cwd / header / BranchMeta 提取，找不到时从目录名反推） |
| `shortName` | string | 路径最后两段，如 `username/myproject` |
| `sessionCount` | number | 有消息的会话数 |
| `source` | string | 数据源 |

**排序**：按 `sessionCount` 降序。

**实现**：`getMergedProjects()` 扫描 `~/.claude/projects/`、`~/.codex/sessions/`、OpenCode SQLite、Reasonix `sessions/`、`~/.omp/...`，过滤隐藏目录与空项目；同一目录的不同数据源作为独立条目。

---

## 2. GET /api/sessions

统一会话列表，聚合全部数据源（含 WSL 中各发行版的 Claude/Codex/OpenCode/Reasonix/OMP/Pi/PI-Desktop/dsh/WorkBuddy 会话），供双栏布局左栏。

**请求**：

| 参数 | 位置 | 说明 |
|------|------|------|
| `source` | Query | 可选，按数据源过滤 |
| `lite` | Query | `1` / `true` 启用轻量扫描（仅 stat + sidecar，不完整解析 JSONL）；缺省为完整模式 |

**响应字段**（扁平数组）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `sessionId` | string | 会话 ID |
| `title` | string | 显示名（displayName） |
| `projectId` / `projectDir` | string | 项目 ID / 项目真实路径 |
| `source` | string | 数据源 |
| `createdAt` / `lastActiveAt` | string\|null | 最早 / 最晚时间戳 |
| `messageCount` | number | 消息数（lite 占位可能为 0） |
| `tags` | string[] | 标签（sidecar） |
| `isFavorite` | boolean | 是否收藏 |
| `resumeCommand` | string | 恢复命令，如 `claude --resume <id>` |
| `sourcePath` | string\|null | JSONL 文件路径（OpenCode 为 null，因使用 SQLite） |
| `wslDistro` | string\|undefined | WSL 会话存在（值为发行版名） |
| `lite` | boolean\|undefined | `true` 表示 lite 占位；cache 命中时返回完整质量不标注 |

**排序**：`isFavorite` 优先，再按 `lastActiveAt` 降序。

**实现**：`buildUnifiedSessions({ lite, sourceFilter })` 按数据源分别扫描；lite 模式跳过完整解析（Claude 用 `scanProjectSessionsLite()`、其余用 sidecar + 文件头），占位结果不写入缓存；过滤已删除会话。前端先请求 `?lite=1` 渲染首屏，再静默替换为完整列表。

```json
[{ "sessionId": "abc123", "title": "排序项目", "source": "claude", "messageCount": 24, "resumeCommand": "claude --resume abc123", "sourcePath": "/Users/u/.claude/projects/-x/abc123.jsonl" }]
```

---

## 3. GET /api/projects/:pid/sessions-full

获取指定项目下所有会话的元数据列表。

**请求**：`pid`（URL 路径）= 项目 ID。

**响应字段**（数组项）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `sessionId` | string | 会话 ID（jsonl 文件名去扩展名） |
| `displayName` | string | customName > firstPrompt 前 100 字符 > "Untitled" |
| `firstPrompt` | string | 第一条用户消息（已清理 XML 标签） |
| `customName` | string\|null | 用户自定义名（优先 sidecar） |
| `messageCount` | number | 用户 + 助手消息数 |
| `created` / `modified` | string\|null | 最早 / 最晚时间戳 |
| `gitBranch` | string\|null | git 分支（JSONL `gitBranch` 字段） |
| `projectPath` | string\|null | 项目路径（JSONL `cwd` 字段） |
| `tags` / `isFavorite` | — | 标签 / 收藏（sidecar） |

**排序**：按 `modified` 降序。

**实现**：`scanProjectSessions()` 按数据源分支处理；mtime 缓存（仅文件或 sidecar 变更时重解析）；跳过 `messageCount === 0` 的空会话。

---

## 4. GET /api/projects/:pid/sessions/:sid

获取单个会话的完整消息，Claude 支持分页；Codex / OpenCode / Reasonix / omp 为透传格式。

**请求**：

| 参数 | 位置 | 说明 |
|------|------|------|
| `pid` / `sid` | URL 路径 | 项目 ID / 会话 ID |
| `page` | Query | 可选，页码；`page=1` 为最新消息，缺省返回全部 |
| `pageSize` | Query | 可选，每页条数，默认 30 |

**响应字段**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `messages` | array | 消息数组（见下） |
| `usageTotals` | object | 整会话的 `{ input, output, cacheRead, cacheWrite }`，独立于消息分页 |
| `credits` | number | WorkBuddy 整会话积分消耗，最多两位小数；其他数据源为 0 或省略 |
| `fileChanges` | array | 全部消息中 Edit/Write 操作按文件分组；Codex / OpenCode / Reasonix / omp 为空数组 |
| `customName` / `tags` / `isFavorite` | — | 元数据（sidecar） |
| `totalMessages` / `page` / `pageSize` / `totalPages` | — | 分页信息 |

**消息格式**：
- 用户消息：`{ type:"user", uuid, timestamp, text }`
- 助手消息：`{ type:"assistant", uuid, timestamp, model, usage, gitBranch, blocks[] }`
- `usage` 可包含 `credits`：WorkBuddy 将每个 assistant step 的 `rawUsage.credit` 写入对应消息，供会话详情逐条展示
- `blocks` 类型：`text`（text）、`thinking`（thinking）、`tool_use`（name, input）、`tool_result`（content）
- 连续 assistant 合并为一个 turn：blocks 拼接、usage 各字段累加、取较晚 timestamp 与最后一个 model

**分页逻辑**：`page=1` 最新、`page=N` 最旧，从数组尾部切片 `endIdx = total - (page-1)*pageSize`；`fileChanges` 不受分页影响。

**Codex / 其他数据源**：不转换格式——Codex 返回 `source:"codex"` + `rawEvents`（原始事件），OpenCode / Reasonix / omp 返回透传 `messages`，均固定 `page:1, totalPages:1`；sidecar 元数据照常读取。

**实现**：Claude 走 `parseSessionMessages()` + `extractFileChanges()`；分页仅 Claude 分支生效。

---

## 5. PUT /api/projects/:pid/sessions/:sid/meta

更新会话的 sidecar 元数据。

**请求**：`pid` / `sid`（URL 路径）；请求体字段均可选。

| 字段 | 类型 | 说明 |
|------|------|------|
| `customName` | string | 自定义名称 |
| `tags` | string[] | 标签 |
| `isFavorite` | boolean | 收藏 |
| `isDeleted` | boolean | 软删除 |

**响应**：`{ "ok": true, "meta": { 已更新字段..., "updatedAt": "<ISO>" } }`

**实现**：只更新请求体提供的字段；写入后删除该会话 `sessionCache` 条目。Claude sidecar 路径 `~/.claude/projects/{pid}/session-meta/{sid}.json`，Codex 为 `~/.codex/sessions/session-meta/{sid}.json`；`session-meta` 目录不存在时自动创建。

---

## 6. POST /api/sessions/batch-meta

批量更新多个会话元数据（跨数据源，常用于多选软删除）。

**请求体**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `items` | array | `[{ projectId, sessionId }]`，必填，最多 200 条 |
| `patch` | object | 批量应用的字段：`{ customName?, tags?, isFavorite?, isDeleted? }` |

**响应**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `results` | array | 逐条结果 `{ projectId, sessionId, success, error? }` |
| `successCount` / `failCount` | number | 成功 / 失败条数 |

**实现**：逐条按数据源分支读写 sidecar 并失效缓存；`items` 为空或超 200 条返回 400；`sessionId` 须匹配白名单 `/^[a-zA-Z0-9\-_.]+$/`。

---

## 7. GET /api/search

全局全文搜索，匹配用户与助手消息文本。

**请求**：

| 参数 | 位置 | 说明 |
|------|------|------|
| `q` | Query | **必填**，关键词（大小写不敏感，不支持正则） |
| `project` | Query | 可选，限定项目 ID |

**响应字段**（`results[]`）：`projectId`、`projectName`、`sessionId`、`sessionName`（customName > JSONL rename > sessionId 前 8 位）、`matchContext`（前后各 50 字符）、`timestamp`。

**限制**：最多 50 条（`MAX_RESULTS = 50`）；用 `String.toLowerCase().indexOf()` 匹配；用户消息先清理 XML 标签。

---

## 8. GET /api/stats

Token 与 WorkBuddy 积分用量统计。

**请求**：`project`（Query，可选，限定项目）。

**响应字段**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `totalTokens` | object | input / output / cacheRead / cacheWrite 汇总；`cacheCreation` 保留为 `cacheWrite` 的兼容别名 |
| `totalCredits` | number | WorkBuddy 实际积分消耗汇总，四舍五入到两位小数 |
| `totalSessions` / `totalMessages` | number | 会话和消息总数，计数规则依来源而定。OpenCode 会话数含消息数为 0 的可见会话，消息数取 SQLite `message` 行数 |
| `daily` | array | 近 30 天每日用量 `{ date, input, output, cacheRead, cacheWrite, credits }`，日期升序 |
| `byProject` | array | `{ projectId, projectName, source, input, output, cacheRead, cacheWrite, credits }`，按输入与输出之和降序 |
| `byModel` | array | `{ model, count, input, output, cacheRead, cacheWrite, credits }`，按 `count` 降序。Codex 的 `count` 取有效用量事件数，OpenCode 取会话数 |
| `byAgent` | object | 以 `source` 为键，值为 `{ totalSessions, totalMessages, input, output, cacheRead, cacheWrite, credits }` |

**实现**：各来源使用与会话详情相同的 `input` / `output` / `cacheRead` / `cacheWrite` 映射。Codex 整会话采用最后一条有效累计快照，纯旧格式回退到 `last_token_usage`，混合格式优先累计快照；OpenCode 使用 SQLite `session` 的整会话累计列并单独统计 `message` 数量。WorkBuddy 扫描全部 JSONL 记录并累加 `providerData.rawUsage.credit`，按记录中的实际模型生成 `byModel.credits`；仅有 `original_credit` 时不计积分。接口不使用统计缓存，每次请求扫描可用来源。

前端项目下拉使用 `GET /api/projects` 的 `id` 和合并项目的 `ids`，并补入会话列表或统计结果中的项目 ID。统计中的可跳转项目通过 `projectId` 和 `source` 筛选左侧会话列表。旧响应缺少 `cacheWrite` 时，前端以 `cacheCreation` 作为兼容回退。

---

## 9. GET /api/tags

获取所有已使用的标签（跨项目去重）。

**请求**：无参数。

**响应**：`{ "tags": ["算法", "bug修复"] }`

**实现**：扫描各项目 `session-meta/*.json` 提取 `tags` 数组，去重后按字母排序，供标签弹窗"建议标签"。

---

## 10. GET /api/timeline

时间线热力图数据，按天聚合会话活跃度。

**请求**：

| 参数 | 位置 | 说明 |
|------|------|------|
| `months` | Query | 可选，回溯月数，默认 3，范围 1-12 |

**响应**：`{ days: [{ date, sessionCount, messageCount, totalTokens, sessions[] }], startDate, endDate }`；`days` 仅包含有活跃数据的日期，按日期升序。

**实现**：复用 `scanProjectSessions()` 缓存获取会话元数据，按会话 `created` 归天；Token 扫描 assistant 消息 `usage` 聚合。

---

## 11. GET /api/prompts

用户 Prompt 列表，支持按项目 / 会话筛选与分页。

**请求**：

| 参数 | 位置 | 说明 |
|------|------|------|
| `project` | Query | 可选，限定项目 ID |
| `session` | Query | 可选，限定会话 ID |
| `page` | Query | 页码，默认 1 |
| `pageSize` | Query | 每页条数，默认 50 |

**响应**：`{ prompts: [{ projectId, projectName, sessionId, sessionName, text, timestamp }], total, page, pageSize, totalPages }`

**实现**：遍历 JSONL 提取用户消息（清理 XML 标签、跳过 meta 与内部内容），结果按时间倒序。

---

## 12. GET /api/resume-command

返回恢复指定会话的 CLI 命令字符串（不打开终端）。

**请求**：`projectId`、`sessionId`（Query，均必填）。

**响应**：成功 `{ "command": "claude --resume abc123" }`；缺少参数或项目不存在时返回 400 / 404 `{ error }`。

**实现**：按数据源拼接命令——Claude `claude --resume <id>`、Codex `codex resume <id>`（读 JSONL 首行取真实 id）、OpenCode `opencode -s <id>`、Reasonix `reasonix --resume <id>`、omp `omp --resume <id>`（后两者按 ID 前缀 / 路径匹配）。

---

## 13. POST /api/open-terminal

打开系统终端并恢复 CLI 会话。

**请求体**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `projectId` | string | **必填**，项目 ID |
| `sessionId` | string | **必填**，会话 ID（须匹配 `/^[a-zA-Z0-9\-_.]+$/`） |

**响应**：成功 `{ "ok": true }`；失败 `{ "error": "..." }`（如项目路径不存在）。

**实现**：Claude 项目执行 `claude --resume <id>`，Codex 项目执行 `codex resume <id>`；跨平台启动终端——Windows `cmd.exe /c start`、macOS `osascript` 调 Terminal.app、Linux `x-terminal-emulator`；子进程 `{ detached: true, stdio: 'ignore' }` + `.unref()` 独立于服务。

---

## 14. GET /api/projects/:pid/export

将项目内全部会话打包为 zip 下载。

**请求**：

| 参数 | 位置 | 说明 |
|------|------|------|
| `pid` | URL 路径 | 项目 ID |
| `format` | Query | 可选，`json`（默认，透传原始文件）或 `markdown` |

**响应**：`Content-Type: application/zip`，`Content-Disposition: attachment; filename="{project}-sessions.zip"`；项目不存在或无会话时返回 404。

**实现**：AdmZip 打包；JSON 格式原样透传原始文件（Claude / Codex / Reasonix / omp 直接读文件，OpenCode 从 SQLite 取数），Markdown 格式逐会话调用对应的 `build*Markdown()`。
