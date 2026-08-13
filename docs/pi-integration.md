# Pi (pi coding agent) 集成

## 概述

Inkstone 直接读取 pi coding agent（`earendil-works/pi-mono`，npm 包 `@earendil-works/pi-coding-agent`）的对话历史，与 Claude Code / Codex / OpenCode / Reasonix / OMP 并行展示。侧边栏新增 `Pi` 分组（黄色圆点），pi 会话按工作目录（cwd）归属项目。若 `~/.pi/agent/sessions` 不存在，pi 功能静默跳过，不影响其他数据源。

## 数据目录

```
~/.pi/agent/
  sessions/                    # 会话根目录
    <cwd编码目录>/              # 每个项目（cwd）一个子目录
      <ISO时间戳>_<uuid>.jsonl  # 单个会话文件（文件名以 UUID 结尾）
    session-meta/              # 本工具 sidecar 元数据（自定义目录）
  settings.json · models.json · state/ ...   # 配置与状态（本工具不读取）
```

目录名编码与 omp 完全一致（`--D--Documents-Dev-Repo-x--` 表示 `D:\Documents\Dev-Repo\x`），项目路径优先取 session header 的 `cwd`，否则复用 `decodeOmpDirName` 解码。

> 通过环境变量 `PI_CODING_AGENT_SESSION_DIR` 自定义会话目录时不支持（同 OMP_PROFILE 限制），只支持默认 `~/.pi/agent/sessions`。

## 会话文件结构（JSONL，version 3）

```
第1行  session header：
{"type":"session","version":3,"id":"<uuid>","timestamp":"ISO","cwd":"D:\\..."}
        （pi 无 title slot；显示名由 session_info entry 提供）

后续 entry 流（公共字段 {"type","id","parentId","timestamp"}）：
{"type":"model_change","id":"...","parentId":"...","timestamp":"ISO","provider":"...","modelId":"deepseek-v4-flash"}
{"type":"thinking_level_change","id":"...","parentId":"...","timestamp":"ISO","thinkingLevel":"high"}
{"type":"session_info","id":"...","parentId":"...","timestamp":"ISO","name":"Refactor auth module"}
{"type":"message","id":"39ebeed9","parentId":"...","timestamp":"ISO","message":{...}}
{"type":"compaction","id":"...","parentId":"...","timestamp":"ISO","summary":"...","tokensBefore":N,"retainedTail":[...]}
{"type":"custom","customType":"plan-mode-state","data":{...}}
```

### 与 omp 的差异（解析要点）

| 项 | omp | pi |
|----|-----|-----|
| 显示名 | 首行 title slot / header `title` | `session_info` entry 的 `name`（最后一个生效，与 pi `getSessionName()` 一致） |
| model_change 字段 | `model` | `modelId`（另有 `provider`；解析兼容 `model` 兜底） |
| assistant 消息 | 无自带模型名（用 model_change） | 自带 `provider` / `model` / `api`；消息级 model 优先 |
| usage | `{input, output, cacheRead, cacheWrite, totalTokens}` | 另有 `reasoning` / `totalTokens` / `cost`（本工具只聚合前四项） |
| 特殊 entry | `custom` / `fileMention` | `compaction` / `branch_summary` / `label` / `custom_message` / `thinking_level_change`（均不渲染） |
| user content | 恒为 blocks 数组 | 可为 string 或 blocks 数组（两种形态均支持） |

## 项目分组与会话标识

- 项目 ID：`pi:` + cwd 编码目录名（如 `pi:--D--Documents-Dev-Repo-inkstone--`）；项目路径优先取 session header 的 `cwd`
- 会话 ID = 文件名 `_` 后的 UUID；标题取 sidecar customName > session_info name > 首条用户 prompt
- 分支（parentId 树）按文件顺序线性展示（与 omp 一致），含压缩摘要的 compaction entry 不渲染

## 消息标准化

后端将 pi 消息标准化为内部格式，前端直接复用默认渲染器：

| pi 消息 | 内部格式 |
|---------|---------|
| `user` / `developer` | `{ type: 'user', text }`（string 或 text 块拼接 + stripXmlTags） |
| `assistant` | `{ type: 'assistant', model, usage, blocks: [thinking, text, tool_use] }`（toolCall → tool_use；model 取消息自带 `model`，否则最近 `model_change` 的 `modelId`） |
| `toolResult` | `{ type: 'tool', name: toolName, text, toolCallId, isError }` |
| `bashExecution` / `pythonExecution` | `{ type: 'tool', name: 'bash'\|'python', text: 命令/代码+输出, isError: !!exitCode }` |
| `compaction` / `branch_summary` / `label` / `custom` 等 | 忽略 |

## API 与统计

- 会话响应含 `source: "pi"`、标准化 messages、sidecar 元数据（customName / tags / isFavorite）；`fileChanges` 恒为空数组（Diff 视图不适用）
- sidecar 存于 `~/.pi/agent/sessions/session-meta/{sessionId}.json`；恢复命令 `pi --session {sessionId}`（pi 支持全局按 ID 解析，走 `SessionManager.listAll`）
- 搜索（text + thinking）、统计（usage 聚合 input/output/cacheRead/cacheWrite，模型名缺省 `pi`）、时间线、Prompt Library、导出（JSON 原样 / Markdown）、标签、终端恢复均已扩展

## 性能与限制

`getPiProjects()` 30 秒 TTL 缓存；`readPiSessionHead()` 只读文件前 64KB（可能错过深层 session_info，列表标题以全量读取的 meta 兜底）；`readPiSessionData()` 经 sessionCache 以 JSONL + sidecar mtime 联合失效，缓存持久化时剥离完整 entries（同 omp）。全程只读，不写入 pi 官方目录；限制：不支持自定义 session 目录、compaction / branch_summary / label 不渲染、blob 图片不读取、Diff 视图无效。
