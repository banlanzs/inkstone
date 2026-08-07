# Oh My PI (omp) 集成

## 概述

支持读取 Oh My PI（omp，`can1357/oh-my-pi`，Pi 的 fork）的对话历史数据，与 Claude Code / Codex / OpenCode / Reasonix 的数据并行展示。侧边栏项目列表按数据源分组（新增 `OMP` 分组），omp 会话按工作目录（cwd）归属到项目。

## 关联功能

- [技术架构](architecture.md) - 多数据源架构
- [数据存储](data-storage.md) - omp JSONL 格式说明
- [API 参考](api-reference.md) - API 返回的 `source` 字段
- [浏览与导航](browse-and-navigate.md) - 项目列表中的 OMP 标识
- [统计面板](stats.md) - 统计数据包含 OMP 用量

## 功能细节

### omp 数据目录

```
~/.omp/
  agent/
    sessions/                     # 会话根目录
      <cwd编码目录>/               # 每个项目（cwd）一个子目录
        <ISO时间戳(冒号/点→-)>_<uuidv7>.jsonl   # 单个会话文件
      session-meta/               # 本工具的 sidecar 元数据（自定义目录）
    history.db                    # SQLite 提示词历史（非完整对话，本工具不读取）
    blobs/                        # 大图片等外部化内容（本工具不读取）
    terminal-sessions/            # 终端面包屑（resume 定位用）
```

项目目录名由 cwd 编码生成（`computeDefaultSessionDir`）：
- home 内路径：`-<相对路径>`（如 `-Documents-foo`）
- Windows 绝对路径：`--<路径，/ \ : 全换成 ->--`（如 `D:\Documents\Dev-Repo\axonhub` → `--D--Documents-Dev-Repo-axonhub--`）
- 旧版哈希目录名（17.2.5–17.2.8）：`abs-<name>-<sha256hex>`，无法解码，项目路径取 session header 的 `cwd`

> profile（`OMP_PROFILE`）生效时会话在 `~/.omp/profiles/<name>/agent/sessions`，本工具只支持默认 profile。

### 会话文件结构（JSONL，CURRENT_SESSION_VERSION = 3）

```
第1行  title slot（定宽 256 字节，可原地覆写标题）：
{"type":"title","v":1,"title":"Update TODO.md per analysis","source":"auto","updatedAt":"ISO","pad":"..."}

第2行  session header：
{"type":"session","version":3,"id":"<uuidv7>","timestamp":"ISO","cwd":"D:\\...","title":"...","titleSource":"auto"}

第3行起  entry 流（公共字段 {"type","id","parentId","timestamp"}）：
{"type":"message","id":"39ebeed9","parentId":"...","timestamp":"ISO","message":{...}}
{"type":"model_change","id":"...","parentId":"...","timestamp":"ISO","model":"deepseek/deepseek-v4-flash"}
{"type":"custom","customType":"tool_execution_start","data":{...}}
```

### message entry 的 message 字段（AgentMessage）

```json
{"role":"user","content":[{"type":"text","text":"..."}],"attribution":"user","timestamp":1786090351790}
{"role":"assistant","content":[
    {"type":"thinking","thinking":"...","thinkingSignature":"reasoning_content"},
    {"type":"text","text":"..."},
    {"type":"toolCall","id":"call_00_x","name":"read","arguments":"{\"path\":\"...\"}"}
  ],
  "usage":{"input":123,"output":45,"cacheRead":67,"cacheWrite":0,"totalTokens":235,"cost":{...}},
  "timestamp":1786090351905}
{"role":"toolResult","toolCallId":"call_00_x","toolName":"read","content":[{"type":"text","text":"..."}],"isError":false}
```

- `timestamp` 为 Unix 毫秒；entry 的 `timestamp` 为 ISO 字符串
- 额外角色：`developer`、`bashExecution`（command/output/exitCode）、`pythonExecution`（code/output/exitCode）、`custom`、`fileMention`
- assistant 消息带 `usage`（input/output/cacheRead/cacheWrite/totalTokens）——**统计面板可用**
- 会话生命周期（complete/interrupted/aborted...）由尾窗消息的 stopReason 推导，本工具不展示

### 项目分组与会话标识

- 项目 ID 格式：`omp:` + cwd 编码目录名（如 `omp:--D--Documents-Dev-Repo-axonhub--`）
- 项目路径优先取 session header 的 `cwd`（最准确），否则解码目录名
- 会话 ID = 文件名 `_` 后的 UUIDv7（如 `019fdb47-7b64-7000-9063-f60be50ff549`）
- 会话标题：title slot / header 的 `title`（`source: auto|user`），用户可覆盖（sidecar customName 优先）
- 子代理会话存于 `<会话去后缀同名目录>/<agentId>.jsonl`（第三层），glob `*/*.jsonl` 天然排除

### 消息渲染（标准化适配方案）

**后端将 omp 消息标准化为内部格式**，前端直接复用默认渲染器：

| omp 消息 | 内部格式 |
|---------|---------|
| `role: user` / `developer` | `{ type: 'user', text }`（text 块拼接 + stripXmlTags） |
| `role: assistant` | `{ type: 'assistant', model, usage, blocks: [thinking, text, tool_use] }`（thinking 块、toolCall 块 → tool_use；**model 来自 `model_change` entry**，取该消息之前的最近一次） |
| `role: toolResult` | `{ type: 'tool', name: toolName, text, toolCallId, isError }` |
| `role: bashExecution` / `pythonExecution` | `{ type: 'tool', name: 'bash'\|'python', text: 命令/代码+输出, isError: !!exitCode }` |
| `custom` / `fileMention` 等 | 忽略 |

### 前端标识

- 侧边栏项目列表新增 `OMP` 分组（粉色圆点），状态通过 `localStorage`（`projectGroup_omp`）持久化
- 会话卡片 source 标签：`OMP`（粉色）

### 静默降级

如果 `~/.omp/agent/sessions` 目录不存在，所有 omp 相关功能静默跳过，不影响其他数据源。

## 涉及的代码

| 位置 | 文件 | 关键函数 |
|------|------|---------|
| 后端 | server.js | `isOmpProject()` - 判断项目来源（`omp:` 前缀） |
| 后端 | server.js | `findOmpJsonlFiles()` - 两层目录扫描（`<sessions>/<项目>/*.jsonl`） |
| 后端 | server.js | `ompSessionIdFromPath()` - 提取 UUIDv7 会话 ID |
| 后端 | server.js | `readOmpSessionHead()` - 读取 title slot + session header（带 mtime 缓存） |
| 后端 | server.js | `decodeOmpDirName()` - 项目目录名解码（`--D--...--` / `-Documents-...`） |
| 后端 | server.js | `ompMessageToInternal()` - 消息标准化 |
| 后端 | server.js | `readOmpSessionData()` - 完整数据（头 + entries + usage 聚合，带缓存） |
| 后端 | server.js | `extractOmpSessionMeta()` - 提取会话元数据 |
| 后端 | server.js | `parseOmpSession()` - 解析会话消息 |
| 后端 | server.js | `listOmpProjects()` / `getOmpProjects()` - 项目分组（30s TTL 缓存） |
| 后端 | server.js | `findOmpSessionFile()` - 查找会话文件 |
| 后端 | server.js | `buildOmpMarkdown()` - Markdown 导出 |
| 前端 | public/app.js | `SOURCE_LABELS` - `omp: 'OMP'` |
| 样式 | public/style.css | `.session-source.omp` / `.group-icon.omp` - 粉色标识 |

## API 变更

### GET /api/projects

响应新增 `source: "omp"` 字段：

```json
{
  "id": "omp:--D--Documents-Dev-Repo-axonhub--",
  "name": "D:\\Documents\\Dev-Repo\\axonhub",
  "shortName": "D:\\Documents\\Dev-Repo\\axonhub",
  "sessionCount": 3,
  "source": "omp"
}
```

### GET /api/projects/:pid/sessions/:sid

omp 会话响应包含：
- `source: "omp"`
- `messages`: 标准化内部格式消息数组（含 usage 映射的 token 统计）
- `customName` / `tags` / `isFavorite`: sidecar 元数据
- `fileChanges`: 空数组（omp 不记录文件变更，Diff 视图不适用）

### PUT /api/projects/:pid/sessions/:sid/meta 与 POST /api/sessions/batch-meta

omp 会话的 sidecar 元数据存储在 `~/.omp/agent/sessions/session-meta/{sessionId}.json`（自定义目录，不污染官方目录）。

### GET /api/resume-command / POST /api/open-terminal

omp 会话恢复命令：`omp --resume {sessionId}`（按 ID 前缀/路径匹配）。

### 其他 API

搜索（user/assistant 的 text + thinking 块）、统计（usage 聚合：input/output/cacheRead/cacheWrite，模型名统一为 `omp`）、时间线、Prompt Library、导出（JSON 原样 / Markdown）均已扩展。

## 性能考量

- **项目缓存**：`getOmpProjects()` 有 30 秒 TTL 缓存
- **头部轻量读取**：`readOmpSessionHead()` 只读文件前 64KB
- **数据缓存**：`readOmpSessionData()` 使用 `sessionCache`（`omp:` 前缀键），通过 JSONL mtime + sidecar mtime 联合失效，供 meta 提取与消息解析复用
- **只读访问**：不写入 omp 官方目录，sidecar 存于独立的 `sessions/session-meta/`

## 已知限制

- 不支持 profile（`OMP_PROFILE`）下的会话目录
- `custom` / `fileMention` 等扩展 entry 不渲染
- 图片内容（blob 外部化）不读取
- omp 不记录文件变更，Diff 视图对 omp 会话无效

## 修改指南

### 如果要解析 model_change entry 获取真实模型名

1. `readOmpSessionData()` 已在遍历 entries 时跟踪 `model_change`，记录到 `obj._model`（每条消息）与 `data.model`（会话级，最后一次）
2. `/api/stats` 已按 `data.model` 聚合模型明细
3. 若需要更精细的"同一 turn 内多个 block 使用不同模型"的展示，在 `ompMessageToInternal()` 中按 block 拆分

### 如果要支持 profile 目录

1. 读取 `OMP_PROFILE` 环境变量，会话根目录变为 `~/.omp/profiles/<name>/agent/sessions`
2. 在 `OMP_SESSIONS_DIR` 常量处追加 profile 探测
