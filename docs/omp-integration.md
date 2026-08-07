# OMP 集成

## 概述

Inkstone 直接读取 Oh My PI（omp，`can1357/oh-my-pi`）的对话历史，与 Claude Code / Codex / OpenCode / Reasonix 并行展示。侧边栏新增 `OMP` 分组（粉色圆点），omp 会话按工作目录（cwd）归属项目。若 `~/.omp/agent/sessions` 不存在，omp 功能静默跳过，不影响其他数据源。

## 数据目录

```
~/.omp/agent/
  sessions/                    # 会话根目录
    <cwd编码目录>/              # 每个项目（cwd）一个子目录
      <ISO时间戳(冒号/点→-)>_<uuidv7>.jsonl   # 单个会话文件
    session-meta/              # 本工具 sidecar 元数据（自定义目录）
  history.db · blobs/ · terminal-sessions/   # 提示词历史 / 图片 / 终端面包屑（本工具不读取）
```

项目目录名由 cwd 编码（`computeDefaultSessionDir`）：
- home 内路径：`-<相对路径>`（如 `-Documents-foo`）
- Windows 绝对路径：`--<路径，/ \ : 全换成 ->--`（如 `D:\Documents\Dev-Repo\axonhub` → `--D--Documents-Dev-Repo-axonhub--`）
- 旧版哈希目录名（17.2.5–17.2.8）：`abs-<name>-<sha256hex>`，无法解码，项目路径取 session header 的 `cwd`

> 设置 `OMP_PROFILE` 时会话目录变为 `~/.omp/profiles/<name>/agent/sessions`，本工具只支持默认 profile。

## 会话文件结构（JSONL，CURRENT_SESSION_VERSION = 3）

```
第1行  title slot（定宽 256 字节，可原地覆写标题）：
{"type":"title","v":1,"title":"Update TODO.md","source":"auto","updatedAt":"ISO","pad":"..."}
第2行  session header：
{"type":"session","version":3,"id":"<uuidv7>","timestamp":"ISO","cwd":"D:\\...","title":"...","titleSource":"auto"}
第3行起  entry 流（公共字段 {"type","id","parentId","timestamp"}）：
{"type":"message","id":"39ebeed9","parentId":"...","timestamp":"ISO","message":{...}}
{"type":"model_change","id":"...","parentId":"...","timestamp":"ISO","model":"deepseek/deepseek-v4-flash"}
{"type":"custom","customType":"tool_execution_start","data":{...}}
```

### message entry 的 message 字段（AgentMessage）

```json
{"role":"user","content":[{"type":"text","text":"..."}],"timestamp":1786090351790}
{"role":"assistant","content":[
    {"type":"thinking","thinking":"...","thinkingSignature":"reasoning_content"},
    {"type":"text","text":"..."},
    {"type":"toolCall","id":"call_00_x","name":"read","arguments":"{\"path\":\"...\"}"}],
  "usage":{"input":123,"output":45,"cacheRead":67,"cacheWrite":0,"totalTokens":235},
  "timestamp":1786090351905}
{"role":"toolResult","toolCallId":"call_00_x","toolName":"read","content":[{"type":"text","text":"..."}],"isError":false}
```

- `timestamp` 为 Unix 毫秒；entry 的 `timestamp` 为 ISO 字符串
- 额外角色：`developer`、`bashExecution`、`pythonExecution`、`custom`、`fileMention`
- assistant 消息带 `usage`（input/output/cacheRead/cacheWrite/totalTokens），供统计面板聚合

## 项目分组与会话标识

- 项目 ID：`omp:` + cwd 编码目录名（如 `omp:--D--Documents-Dev-Repo-axonhub--`）；项目路径优先取 session header 的 `cwd`
- 会话 ID = 文件名 `_` 后的 UUIDv7；标题取 title slot / header 的 `title`（用户可覆盖，sidecar customName 优先）
- 子代理会话位于 `<会话同名目录>/<agentId>.jsonl`（第三层），glob `*/*.jsonl` 天然排除

## 消息标准化

后端将 omp 消息标准化为内部格式，前端直接复用默认渲染器：

| omp 消息 | 内部格式 |
|---------|---------|
| `user` / `developer` | `{ type: 'user', text }`（text 块拼接 + stripXmlTags） |
| `assistant` | `{ type: 'assistant', model, usage, blocks: [thinking, text, tool_use] }`（toolCall → tool_use；model 取自最近的 `model_change` entry） |
| `toolResult` | `{ type: 'tool', name: toolName, text, toolCallId, isError }` |
| `bashExecution` / `pythonExecution` | `{ type: 'tool', name: 'bash'\|'python', text: 命令/代码+输出, isError: !!exitCode }` |
| `custom` / `fileMention` | 忽略 |

## API 与统计

- 会话响应含 `source: "omp"`、标准化 messages、sidecar 元数据（customName / tags / isFavorite）；`fileChanges` 恒为空数组（Diff 视图不适用）
- sidecar 存于 `~/.omp/agent/sessions/session-meta/{sessionId}.json`；恢复命令 `omp --resume {sessionId}`
- 搜索（text + thinking）、统计（usage 聚合 input/output/cacheRead/cacheWrite，模型名统一为 `omp`）、时间线、Prompt Library、导出均已扩展

## 性能与限制

`getOmpProjects()` 30 秒 TTL 缓存；`readOmpSessionHead()` 只读文件前 64KB；`readOmpSessionData()` 经 sessionCache 以 JSONL + sidecar mtime 联合失效。全程只读，不写入 omp 官方目录；限制：不支持 profile、`custom`/`fileMention` 不渲染、blob 图片不读取、Diff 视图无效。
