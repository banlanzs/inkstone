# 数据存储

## 概述

Inkstone 不使用数据库，直接读写文件系统，数据分为三层：

1. **JSONL 会话文件** — 各 CLI 工具原生生成，Inkstone 只读不修改（OpenCode 为 SQLite）
2. **Sidecar 元数据** — Inkstone 自建的 JSON 文件，存重命名 / 标签 / 收藏 / 软删除
3. **内存缓存** — 复用已解析的会话元数据，避免重复整文件读取

## 五数据源目录结构

| 数据源 | 会话文件位置 | 格式 |
|--------|------------|------|
| Claude Code | `~/.claude/projects/{项目目录}/{会话id}.jsonl` | JSONL |
| Codex CLI | `~/.codex/sessions/{年}/{月}/{日}/rollout-{ts}-{uuid}.jsonl` | JSONL |
| OpenCode | OpenCode 的 SQLite 数据库 | SQLite |
| Reasonix | `%APPDATA%\reasonix`（Windows）/ `~/.reasonix`（macOS/Linux） | JSONL + sidecar |
| OMP | `~/.omp/agent/sessions/{cwd编码}/{时间戳}-{uuidv7}.jsonl` | JSONL |
| DSH | `~/.dsh/sessions/{projectKey}/{会话id}/session.jsonl.zstd` | zstd 压缩 JSONL |
| WorkBuddy | `~/.workbuddy/projects/{项目slug}/{会话id}.jsonl` | JSONL |

### Claude Code

```
~/.claude/projects/
  -Users-username-myproject/       # 项目目录（路径转为目录名）
    abc123-def456.jsonl            # 会话文件（Claude Code 生成）
    session-meta/                  # Inkstone 创建的 sidecar 目录
      abc123-def456.json
```

### Codex CLI

```
~/.codex/
  session_index.jsonl              # 会话索引：{ id, thread_name, updated_at }
  sessions/2026/03/20/rollout-1234-abcd.jsonl
```

### OpenCode

直接读取 OpenCode 的 SQLite 数据库，无 JSONL 文件，`sourcePath` 为 `null`。

### Reasonix

```
%APPDATA%\reasonix（Windows）/ ~/.reasonix（macOS/Linux）
  sessions/
    <YYYYMMDD-HHMMSS.mmm>[-model].jsonl   # 主 .jsonl（可能为 0 字节 checkpoint）
    <stem>.events.jsonl                  # 权威 transcript（replace/append 批次格式）
    <stem>.jsonl.meta                    # BranchMeta（workspace_root / topic_title / preview）
  projects/<slug>/sessions/              # 项目级会话（slug = 路径分隔符 → -）
  archive/                               # compaction 存档，不纳入
```

### OMP

```
~/.omp/agent/sessions/
  --D--Documents-Dev-Repo-myproj/    # 项目目录（cwd 编码）
    <ISO时间戳(冒号/点→-)>_<uuidv7>.jsonl   # title slot + session header + entry 流
```

### WSL

服务器会枚举 `\wsl.localhost` 下所有发行版，并为每个发行版扫描 `/home/*` 与 `/root` 用户目录（`wsl.exe -l -q` + UNC 直读兜底，根目录列表 5 分钟 TTL 缓存）。所有数据源都基于这些数据根目录动态拼接，不再硬编码某个发行版：

- Claude Code：`//wsl.localhost/{发行版}{linuxHome}/.claude/projects/`
- Codex：`//wsl.localhost/{发行版}{linuxHome}/.codex/{sessions,archived_sessions,session_index.jsonl}`
- OpenCode：`//wsl.localhost/{发行版}{linuxHome}/.local/share/opencode/`（SQLite 先同步到 `~/.inkstone/wsl-opencode/` 本地影子副本再只读打开，9P UNC 直接打开会 SQLITE_BUSY）
- Reasonix：`//wsl.localhost/{发行版}{linuxHome}/.reasonix/`
- OMP / Pi：`//wsl.localhost/{发行版}{linuxHome}/.{omp,pi}/agent/sessions/`
- dsh：`//wsl.localhost/{发行版}{linuxHome}/.dsh/sessions/`
- WorkBuddy：`//wsl.localhost/{发行版}{linuxHome}/.workbuddy/projects/`
- Gemini（统计）：`//wsl.localhost/{发行版}{linuxHome}/.gemini/tmp/`

WSL 内的 Linux `cwd` 会规范化为 `//wsl.localhost/{发行版}...` 用于展示与跨发行版去重，同时保留原始 Linux 路径供终端恢复使用；恢复会话时用 `wsl.exe -d "{distro}" --cd "{linuxCwd}" -- <agent resume command>`。

## Sidecar 元数据

路径规则：各数据源下均有 Inkstone 创建的 `session-meta/` 目录，文件为 `{会话id}.json`。

```json
{
  "customName": "用户自定义会话名",
  "tags": ["tag1", "tag2"],
  "isFavorite": true,
  "isDeleted": false,
  "updatedAt": "2026-03-19T12:00:00Z"
}
```

- **读取时机**：会话列表（`GET /api/sessions`）、按项目列表（`scanProjectSessions`）、会话详情、搜索时
- **写入时机**：`PUT /api/projects/:pid/sessions/:sid/meta`（重命名 / 加标签 / 收藏），写入后主动失效缓存
- **智能标题**：显示名称优先级为 sidecar `customName` > JSONL 中解析的 rename 记录 > `firstPrompt` 前 100 字 > `Untitled`（前端 `smartTitle()` 同逻辑）

## JSONL 会话文件解析

### Claude JSONL 行类型

| type | 含义 | 关键字段 |
|------|------|---------|
| `user` | 用户消息 | `message.content`（string 或 blocks）、`isMeta`（true 为系统元信息）、`timestamp` |
| `assistant` | 助手消息 | `message.content`（`text` / `thinking` / `tool_use` / `tool_result`）、`message.usage`、`gitBranch` |
| `system` | 系统消息 | `subtype`（如 `local_command`）、`content` |

### 提取的元数据

- `firstPrompt` — 第一条非 meta 用户消息的文本（已清理 XML 标签）
- `customName` — 从 `system/local_command` 解析 `Session renamed to: xxx`
- `created` / `modified` — 所有行中最早 / 最晚 timestamp；`projectPath` — 首个 `cwd`
- `messageCount` — 合并连续 assistant 消息后的 turn 数

### Codex JSONL 差异

- 嵌套结构：`type`（`session_meta` / `event_msg` / `turn_context`）+ `payload`
- `event_msg` 的 `payload.type`：`user_message` / `agent_message` / `agent_reasoning` / `token_count`
- token 用量在独立 `token_count` 行（Claude 内嵌在 assistant `usage` 中）；不记录 `gitBranch` / `isMeta`，无 `system/local_command` 类型

### XML 标签清理

用户消息可能含 Claude Code 注入的 XML 标签，`stripXmlTags()` 会去除 `local-command-caveat`、`command-name`、`command-args`、`local-command-stdout`、`system-reminder` 等标签及其内容，再作为标题与搜索文本。

### 内部会话过滤

`firstPrompt` 为 `warmup`（不区分大小写）或以 `Context: This summary will be shown in a list` 开头的会话判定为内部会话，在列表 / 搜索 / 统计 / 时间线 / Prompt 所有端点中过滤（`isInternalFirstPrompt()` / `checkInternalContent()`）。

## 内存缓存

`sessionCache` 结构：`Map<JSONL绝对路径, { mtime, sidecarMtime, data }>`。

- **失效条件**：JSONL 或对应 sidecar 文件的 `mtimeMs` 变化；`PUT /meta` 写入后主动 `delete(cacheKey)`
- **读取流程**：`stat` 两个文件的 `mtimeMs`，与缓存一致则直接返回，不一致则重新解析 JSONL + sidecar 并更新
- **lite 路径**：`scanProjectSessionsLite()` 只用 `stat` + sidecar 构造占位 meta（不整文件解析）；缓存命中则直接复用完整 meta，且 lite 占位结果不写入缓存，避免污染
- **TTL 缓存**：Codex/OpenCode/Reasonix/omp/pi/dsh/WorkBuddy 项目列表均为 30 秒 TTL；WSL 数据根目录列表为 5 分钟 TTL 并持久化到 `~/.inkstone/wsl-roots.json`；Codex 会话首行只读 256KB（`readCodexSessionHead()`）

**注意**：统计（`/api/stats`）与搜索（`/api/search`）不走此缓存，每次请求全量扫描。

## 已知问题 / TODO

- 统计与搜索 API 无缓存，数据量大时性能差；大 JSONL 全量读取占用内存
- 无文件锁，并发写 sidecar 可能冲突（单用户场景影响不大）；缓存无容量上限与 LRU 淘汰
