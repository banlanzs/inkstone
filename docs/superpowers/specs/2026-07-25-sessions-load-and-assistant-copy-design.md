# 设计：会话列表首屏加速 + AI 回复复制 Markdown

**日期：** 2026-07-25  
**状态：** 待用户审阅  
**范围：** 启动后 `load sessions` 体感优化；全数据源 assistant 消息复制原始 Markdown

## 背景与问题

### 1. 启动后列表加载慢

页面 `App.init()` → `loadAllSessions()` → `GET /api/sessions`。

当前聚合路径对 Claude（含 WSL）会调用 `scanProjectSessions` → `extractSessionMeta`：对每个 `.jsonl` **整文件** `readFileSync` + 逐行 `JSON.parse`，用于 `firstPrompt`、`messageCount`、时间戳等。会话数量大时，冷启动首次请求会长时间阻塞，浏览器打开后左侧列表空白。

Codex 的 `extractCodexSessionMeta` 同样整文件解析；OpenCode 对每个 session 额外 `COUNT(*)`，也有开销，但通常小于 Claude 全量 JSONL。

已有 `sessionCache`（按 mtime + sidecar mtime）使**第二次**请求变快，但**首次**打开仍慢。

### 2. AI 回复缺少一致的复制能力

- 文档写明：仅 User turn 有复制按钮。
- Claude：`createAssistantTurn` 代码中已有 `btn-copy-msg`，复制 text blocks 拼接结果。
- Codex：`agent_message` 无复制按钮。
- OpenCode：仅 user 有复制按钮，assistant 无。

用户需要：所有来源的 AI 回复均可复制**渲染前的 Markdown 源文**。

## 目标与非目标

### 目标

1. **首屏尽快有列表**：浏览器打开后尽快渲染左侧会话列表，不必等完整元数据解析结束。
2. **后台补全**：完整字段（标题、messageCount、projectDir 等）在后台拉取后合并更新，列表不闪崩。
3. **全源 AI 复制**：Claude / Codex / OpenCode 的 assistant 消息均可复制 text 的原始 Markdown。
4. **同步文档**：api / browse / conversation-detail 等受影响文档更新。

### 非目标

- 不改 JSONL/SQLite 只读原则；不写用户 CLI 数据文件。
- 不引入新 npm 依赖。
- 不做虚拟列表 / 无限滚动（本次仅加速数据获取）。
- 不改变会话详情消息分页策略。
- 不把 thinking / tool 内容并入「复制 AI 回复」。

## 方案选型

| 方案 | 说明 | 结论 |
|------|------|------|
| A. 两阶段 API（lite → full） | 先轻量列表，再完整元数据 | **采用** |
| B. 流式 NDJSON | 边扫边推 | 前端与 Express 复杂度高，否 |
| C. 仅加速解析 / 启动预热 | 仍一次返回完整列表 | 不满足「首屏尽快」优先，否 |

## 架构

```
App.init / refresh
  │
  ├─1─ GET /api/sessions?lite=1
  │      目录/stat/sidecar/index/DB 轻量投影
  │      → state.allSessions → applyFilters → 立即渲染
  │
  └─2─ GET /api/sessions  (full，默认)
         现有 extract* 路径 + sessionCache
         → mergeByKey → applyFilters → 静默刷新列表
```

合并键：`source + '\0' + projectId + '\0' + sessionId`。

## 功能设计

### A. 后端：`GET /api/sessions?lite=1`

#### 查询参数

| 参数 | 说明 |
|------|------|
| `lite` | `1` / `true` 启用轻量模式；缺省或 `0` 为现有完整行为 |
| `source` | 与现网一致：可选 `claude` / `codex` / `opencode` |

#### 响应形状

与 full **同一数组元素字段集**，便于前端复用 `renderSessionList`，差异仅体现在字段完整度与可选标记：

| 字段 | lite | full |
|------|------|------|
| `sessionId` | 必有 | 必有 |
| `title` | 见标题策略 | smart displayName |
| `projectId` | 必有 | 必有 |
| `projectDir` | 尽量有；Claude 可能 null | 尽量有 |
| `source` | 必有 | 必有 |
| `createdAt` | 可 null | 尽量有 |
| `lastActiveAt` | file mtime / index / DB | 解析或 mtime |
| `messageCount` | 可 0 或省略语义上的「未知」用 `null` 或 `0` | 准确 |
| `tags` | sidecar | sidecar |
| `isFavorite` | sidecar | sidecar |
| `resumeCommand` | 可构造 | 可构造 |
| `sourcePath` | 有则填 | 有则填 |
| `wslDistro` | WSL 时填 | WSL 时填 |
| `lite` | **`true`** | 不返回或 `false` |

前端可用 `session.lite === true` 判断是否仍为占位（可选 UI，非必须）。

#### 各源 lite 策略

**Claude（本地 + WSL）**

- 使用 `listProjectDirs()` / `listWslProjectDirs()` + 各目录 `readdir` 过滤 `.jsonl`。
- **禁止** lite 路径调用 `extractSessionMeta`（整文件读）。
- 对每个文件：`stat` → `lastActiveAt = mtime` ISO；`createdAt` 可用 `birthtime` 或 null。
- 读 sidecar：`customName` / `tags` / `isFavorite` / `isDeleted`；`isDeleted` 则跳过。
- **不**在 lite 阶段判定 `isInternal`（无法可靠得 firstPrompt）；full 阶段再过滤内部会话。可能短暂多出少量内部会话，full 后消失——可接受。
- 若 `sessionCache` 已有且 mtime/sidecar 命中：直接复用缓存 meta 映射为列表项（等同 full 质量，仍可标 `lite: false` 或省略 lite）。

**标题（lite）**

1. sidecar `customName` → 用  
2. 否则 sessionId 前 8 字符（小写 UUID 友好展示）  
3. full 后替换为现有 `displayName` / smart title

**Codex**

- 复用 `getCodexProjects()` / `listCodexProjects` 已有路径：index 的 `thread_name` / `updated_at` + `readCodexSessionHead`（最多 256KB，已缓存）。
- lite **不要**调用 `extractCodexSessionMeta`（整文件）。
- 读 Codex sidecar：删除/收藏/标签/customName。
- `title`：customName → index `thread_name` → sessionId 前 8 位。
- `projectDir`：head.cwd 或 project 的 `projectPath`。

**OpenCode**

- 复用 `listOpenCodeProjects` 的 session 行（已有 title / directory / time）。
- lite **不要**对每个 session 做 `COUNT(*)`（`extractOpenCodeSessionMeta` 中的 count）。
- sidecar：`readOpenCodeSidecarMeta`；过滤 `isDeleted`。
- `title`：customName → DB `title` → sessionId 前 8 位。
- `messageCount`：lite 可为 `0` 或省略；full 再 count。
- `projectDir`：`directory`。

#### 排序

lite 与 full 相同：

1. `isFavorite` 优先  
2. `lastActiveAt`（或 `createdAt`）降序

#### 实现建议（server.js）

- 抽取 `buildUnifiedSessions({ lite, sourceFilter })`，供 `GET /api/sessions` 调用。
- 新增 `scanProjectSessionsLite(projectDir)`（或内联），仅 stat + sidecar。
- Codex / OpenCode 分支在 lite 时跳过 `extract*SessionMeta` 重路径。
- full 路径保持现有逻辑与缓存行为不变。

### B. 前端：两阶段加载

**文件：** `public/app.js` — `loadAllSessions`

```
async function loadAllSessions(opts) {
  // opts.fullOnly: 刷新时可选只拉 full（默认仍 lite→full）
  1. sessions = await api('/api/sessions?lite=1')
  2. state.allSessions = sessions
  3. applyFilters()
  4. showToast('Loaded N sessions')  // 仅首屏/手动刷新提示一次
  5. full = await api('/api/sessions')
  6. state.allSessions = mergeSessions(state.allSessions, full)
  7. applyFilters()  // 静默，不再 toast（避免打断）
}
```

**合并规则 `mergeSessions(prev, next)`**

- 以 full 列表为权威顺序与权威集合（full 会去掉 isInternal / isDeleted）。
- 若用户在 full 返回前改了本地筛选条件，仅 `applyFilters` 重算，无特殊冲突处理。
- 若 full 失败：保留 lite 列表，`console.error` + 可选 toast「完整信息加载失败」。

**并发**

- 用递增 `loadGen`：若用户连点刷新，忽略过期的 lite/full 响应。

**刷新按钮**

- 与 init 同一路径：lite → full（保证体感一致）。

**路由深链**

- 不阻塞：列表可先 lite；打开会话详情仍走独立 session API，与列表无关。

### C. AI 回复复制（全源）

**文件：** `public/modules/chat-view.js`（样式已有 `.btn-copy-msg`）

| 路径 | 行为 |
|------|------|
| Claude `createAssistantTurn` | 已有按钮；仅当 `plainText`（text blocks 用 `\n` 拼接）非空时渲染按钮；复制 `plainText` |
| Codex `agent_message` | header 增加与 user 相同的 copy 按钮；复制原始 `message` 字符串（Markdown 源） |
| OpenCode assistant | 与 user 一样加按钮；拼接 `parts` 中 `type === 'text'` 的 `text`；无 text 则不显示按钮 |

**共同规则**

- 不复制 thinking / reasoning / tool 内容。
- 使用现有 `copyToClipboard` / `fallbackCopy` + Toast `Copied!`。
- hover 显示样式不改（`.message-turn:hover .btn-copy-msg`）。

**文档修正**

- `conversation-detail.md`：从「仅用户消息」改为「用户与助手 text 均可复制；助手复制原始 Markdown」。

## 错误处理

| 场景 | 行为 |
|------|------|
| lite 失败 | toast 失败；不发起 full 或仍尝试 full（实现选：仍尝试 full 作为兜底） |
| full 失败 | 保留 lite；console + 轻提示 |
| 单源目录不存在 | 与现网一致跳过 |
| 剪贴板 API 失败 | fallback `execCommand` |

## 测试要点

1. 冷启动（清进程后首次打开）：列表应在明显短于当前全量解析时间出现（人工计时）。
2. full 返回后：标题从短 id 变为 firstPrompt/customName；内部会话若 lite 曾出现应消失。
3. 收藏排序在 lite 与 full 均正确。
4. 源筛选 / 列表搜索在两阶段间可用。
5. 连点刷新无错乱（loadGen）。
6. Claude / Codex / OpenCode 各打开一条含 Markdown 的 AI 回复，复制内容为源 Markdown（含代码围栏等），非 HTML。
7. tool-only assistant 无复制按钮。

## 涉及文件

| 文件 | 变更 |
|------|------|
| `server.js` | lite 扫描；`/api/sessions` 支持 `lite` |
| `public/app.js` | 两阶段 `loadAllSessions` + merge + loadGen |
| `public/modules/chat-view.js` | Codex/OpenCode assistant 复制；Claude 空 text 隐藏按钮 |
| `docs/api-reference.md` | `lite` 参数与字段说明 |
| `docs/browse-and-navigate.md` | 加载流程 |
| `docs/conversation-detail.md` | 复制行为 |
| `docs/data-storage.md` | lite 不走整文件解析 / 缓存复用说明 |
| `docs/architecture.md` | 数据流 lite→full |

## 风险与权衡

1. **lite 标题简陋**：无 customName 时显示 sessionId 前 8 位，full 后跳变——已接受。
2. **lite 可能含 isInternal 会话**：full 后移除——已接受。
3. **full 仍可能慢**：不阻塞首屏；可后续再优化 extract（head/tail），本规格不强制。
4. **Codex lite 仍可能读 head 256KB**：相对整文件已显著更轻；与现有 project 列表一致。

## 成功标准

- 冷启动后用户可在完整解析完成前看到可用会话列表并点击打开详情。
- 三源 AI 文本回复均可一键复制原始 Markdown。
- 文档与实现一致。
