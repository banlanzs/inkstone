# PI-Desktop (pidesk) 集成

## 概述

Inkstone 直接读取 PI-Desktop 桌面端（Electron 桌面版 pi coding agent）的会话历史，与 Claude Code / Codex / OpenCode / Reasonix / OMP / Pi / DSH 并行展示。侧边栏数据源筛选新增 `PI-Desktop` 选项，会话卡片标签为 `PI-Desktop`（紫色圆点）。若 `~/.pi-desktop/sessions` 不存在，pidesk 数据源静默跳过，不影响其他数据源。

## 数据目录

```
~/.pi-desktop/
  sessions/                    # 会话目录（扁平结构，无 cwd 编码子目录）
    <uuid>.jsonl               # 单个会话文件（文件名即 sessionId）
    <uuid>.inflight.json       # 流式中的末条消息（写入中）
    session-meta/              # 本工具 sidecar 元数据（自定义目录）
  pi.sqlite                    # 会话归属数据库（只读）
  cache/ · logs/ · plugins/ ... # 其他目录（本工具不读取）
```

与 pi / omp 的关键差异：**会话文件不按 cwd 编码目录分层**（扁平目录），项目归属与标题统一存在 `pi.sqlite`：

| 表 | 用途 |
|----|------|
| `sessions(id, title, project_id, model_id, created_at, updated_at, ...)` | 会话标题、模型、时间戳 |
| `projects(id, path, name, ...)` | 项目绝对路径（如 `D:/Documents/Dev-Repo/inkstone`） |

sqlite 访问：优先 Node 内置 `node:sqlite`（`DatabaseSync`，`readOnly: true`，Node ≥ 22.5，无原生编译依赖），加载失败时回退 `better-sqlite3`（可能因 `NODE_MODULE_VERSION` 不匹配而不可用）。两者均不可用时（或表缺失），会话归入 `pidesk:unknown` 项目并继续展示，仅缺失标题/模型。数据库句柄按路径缓存（不缓存打开失败）。全程只读，不写入 PI-Desktop 官方目录。

## 会话文件结构（JSONL，schema 1）

```
第1行  session header：
{"type":"session","createdAt":"ISO","schema":1,"sessionId":"<uuid>"}

后续 message 行（公共字段 {"type":"message","role","blocks","createdAt","id","meta"}）：
{"type":"message","role":"user","blocks":[{"text":"...","type":"text"}],"meta":{"status":"complete"}}
{"type":"message","role":"assistant","blocks":[{"text":"...","type":"thinking"},{"text":"...","type":"text"}],
 "meta":{"modelId":"z-ai/glm-5.3","providerId":"<uuid>","status":"streaming",
         "usage":{"inputTokens":N,"outputTokens":N,"cacheReadTokens":N,"cacheWriteTokens":N,"reasoningTokens":N,"totalTokens":N}}}
{"type":"message","role":"tool","blocks":[{"type":"tool_call","name":"Read","callId":"call_xxx",
 "args":{...},"result":{...},"text":"...","status":"success|error"}],"meta":{"status"}}
```

### 与 pi 的差异（解析要点）

| 项 | pi | pidesk |
|----|----|--------|
| 目录布局 | `<cwd编码目录>/<ISO时间戳>_<uuid>.jsonl`（两层） | `<uuid>.jsonl`（扁平一层） |
| 项目归属 | session header 的 `cwd` + 目录名解码 | `pi.sqlite` 的 `sessions.project_id → projects.path` |
| 显示名 | `session_info` entry 的 `name` | `pi.sqlite` 的 `sessions.title` |
| 消息载体 | `obj.message.{role,content,usage,...}` | 行本体 `obj.{role,blocks,meta,...}` |
| usage 字段 | `input/output/cacheRead/cacheWrite` | `inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens` |
| tool 消息 | 独立 `toolResult` / `bashExecution` 消息 | `role:"tool"` 行，调用参数与结果合并在 `tool_call` block 内 |
| 流式消息 | 无 | `<uuid>.inflight.json`（读取时合并为末条 assistant 消息） |

## 项目分组与会话标识

- 项目 ID：`pidesk:` + 项目路径 slug（如 `pidesk:D--Documents-Dev-Repo-inkstone`）；数据库中无对应 project 时归入 `pidesk:unknown`
- 会话 ID = 文件名（UUID）；标题取 sidecar customName > `pi.sqlite` title > 首条用户 prompt
- 消息按文件顺序线性展示；`inflight.json` 存在时作为最后一条 assistant 消息合并（仅统计与展示，不参与缓存失效判断）

## 消息标准化

后端将 pidesk 消息标准化为内部格式，前端复用默认渲染器：

| pidesk 消息 | 内部格式 |
|-------------|---------|
| `user` | `{ type: 'user', text }`（text 块拼接 + stripXmlTags） |
| `assistant` | `{ type: 'assistant', model, usage, blocks: [thinking, text] }`（model 取 `meta.modelId`；usage 映射四个 token 字段） |
| `tool` 行的每个 `tool_call` block | `{ type: 'tool', name, toolCallId, text, isError }`（text 取 block.text 中 JSON 的 `.text`，否则 `result` 对象 JSON 截断 4000 字符；isError 依 `status === 'error'`） |

一个 `role:"tool"` 行含多个 `tool_call` block 时展开为多条内部消息（与渲染层一一对应）。

## API 与统计

- 会话响应含 `source: "pidesk"`、标准化 messages、sidecar 元数据（customName / tags / isFavorite）；`fileChanges` 恒为空数组（Diff 视图不适用）
- sidecar 存于 `~/.pi-desktop/sessions/session-meta/{sessionId}.json`；重命名/标签/收藏/软删除均已支持（batch-meta 与单会话 meta 端点）
- 搜索（text + thinking）、统计（usage 聚合 input/output/cacheRead/cacheWrite，模型名缺省 `pidesk`）、时间线、Prompt Library、导出（JSON 原样 / Markdown）均已扩展
- **Resume 不可用**：PI-Desktop 为 GUI 桌面应用（无 CLI）。`/api/resume-command` 返回 `command: null` 与提示；`/api/open-terminal` 返回 400 错误；会话卡片 resumeCommand 为 null

## 性能与限制

`getPideskProjects()` 30 秒 TTL 缓存；`readPideskSessionData()` 经 sessionCache 以 JSONL + sidecar mtime 联合失效（inflight 每次读取实时合并）。sqlite 只读打开（WAL 活跃库安全）。限制：不支持自定义 session 目录；`inflight.json` 中的 user 行不合并（只有 assistant）；部分 tool 结果若仅有 `args` 无 `result/text` 时文本为空；`pi.sqlite` 不可读时会话归入 unknown 项目（无标题/模型）。
