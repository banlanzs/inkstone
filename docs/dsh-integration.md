# DeepSeek Harness (dsh) 集成

## 概述

Inkstone 直接读取 DeepSeek Harness（`dsh`，npm 包 `@deepseek-ai/dsh`）的对话历史，与 Claude Code / Codex / OpenCode / Reasonix / OMP / Pi 并行展示。侧边栏新增 `DSH` 分组（绿色圆点），dsh 会话按工作目录（cwd）归属项目。若 `~/.dsh/sessions` 不存在，dsh 功能静默跳过，不影响其他数据源。

> **运行时要求**：dsh 会话文件为 Zstandard 压缩（`node:zlib` zstd API），需要 **Node.js ≥ 22.2**；旧版本下该数据源自动停用（列表为空，不影响其他数据源）。

## 数据目录

```
~/.dsh/
  sessions/                    # 会话根目录
    <projectKey>/              # 每个项目（cwd）一个子目录（有损编码：分隔符/盘符 -> -）
      <sessionId>/             # 单个会话目录（UUID）
        session.jsonl.zstd     # 会话日志（zstd 多帧串联容器）
    session-meta/              # 本工具 sidecar 元数据（自定义目录）
  profiles/ · storages/ · settings.yaml ...   # 配置与状态（本工具不读取）
```

projectKey 是 cwd 的有损编码（如 `--D-Documents-Dev-Repo-inkstone--` 表示 `D:\Documents\Dev-Repo\inkstone`），项目路径优先取 session header 的 `cwd`（最准确），否则回退 `unknown`。

## 会话文件结构（JSONL + zstd）

`session.jsonl.zstd` 是 Zstandard **多帧串联容器**：每次写入批次生成一个独立完整帧（带校验和），尾部可能存在正在写入的未完成帧。解码后为 JSONL：

```
第1行  session header：
{"type":"session","version":0,"id":"<uuid>","createdAt":<ms>,"cwd":"D:\\...","delegationDepth":0}

后续事件流（公共字段 {"type","seq","time"}，seq 单调递增、time 为毫秒时间戳）：
{"type":"user/message","seq":7,"time":...,"data":{"content":[{"type":"text","text":"..."}],"source":{"kind":"user"},"role":"user","id":"..."},"surfaceOp":"append"}
{"type":"assistant/message","seq":...,"time":...,"data":{"message":{"content":[{"type":"reasoning","text":"..."},{"type":"text","text":"..."},{"type":"tool-call","name":"grep","arguments":"{...}"}],"source":{"kind":"model","model":"deepseek-v4-pro"}},"usage":{"inputTokens":N,"outputTokens":N,"cacheReadTokens":N,"reasoningTokens":N}}}
{"type":"tool/result","seq":...,"time":...,"data":{"message":{"source":{"kind":"tool","callId":"..."},"content":[{"type":"tool-result","toolCallId":"...","content":[{"type":"text","text":"..."}],"isError":false}]}}}
{"type":"session/title","seq":...,"time":...,"data":{"title":"...","source":{"kind":"provider"}}}
{"type":"request/header","seq":...,"time":...,"data":{"header":{"config":{"provider":"deepseek-official","model":"deepseek-v4-pro"}}}}
{"type":"turn/start"|"turn/end"|"step/start"|"step/end"|"session/end-seed"|"todo/write"|"assistant/chunk"|"reasoning-chunks"|...}
```

### 解析要点

| 项 | 说明 |
|----|------|
| 用户输入 | 仅 `source.kind === 'user'` 的 `user/message` 计入；`plugin` / `skill-catalog` 等为系统注入（runtime context、skill 目录等），过滤不展示 |
| 会话标题 | `session/title` 事件（`provider` LLM 生成优先，`fallback` 截断次之，最后写入生效） |
| 模型名 | 最后写入的 `request/header` / `request/context` 的 `provider` + `model`；assistant 消息自带 `source.model` 覆盖 |
| usage | `assistant/message` 的 `inputTokens` / `outputTokens` / `cacheReadTokens` / `reasoningTokens`（聚合前四项，`cacheWriteTokens` 兜底计入 cacheCreation） |
| fork 会话 | `session/end-seed` 之前的为继承历史，一并展示 |
| 尾部未完成帧 | 活跃会话的最后一帧可能未写完（flush 未 finish），同步解码时跳过——会话结束写入后帧即完整，仅活跃会话可能缺失最后一批增量 |

## 项目分组与会话标识

- 项目 ID：`dsh:` + projectKey 目录名（如 `dsh:--D-Documents-Dev-Repo-inkstone--`）；项目路径优先取 session header 的 `cwd`
- 会话 ID = 会话目录名（UUID）；标题取 sidecar customName > `session/title` > 首条真实用户 prompt
- 恢复命令：优先 `dsh --profile tui --resume {sessionId}`（tui profile 支持 `--resume`），检测到无 tui profile 时退回 `dsh --profile web`（打开 Web GUI 后在界面中选择会话）

## 消息标准化

后端将 dsh 事件标准化为内部格式，前端直接复用默认渲染器：

| dsh 事件 | 内部格式 |
|---------|---------|
| `user/message`（kind=user） | `{ type: 'user', text }`（text 块拼接 + stripXmlTags） |
| `assistant/message` | `{ type: 'assistant', model, usage, blocks: [thinking, text, tool_use] }`（`reasoning` → thinking、`tool-call` → tool_use、arguments JSON 解析） |
| `tool/result` | `{ type: 'tool', name, text, toolCallId, isError }`（嵌套 tool-result 块递归取文本） |
| `user/message`（插件/系统注入）、`assistant/chunk`、`tool/call`、`turn/*`、`step/*`、`request/*` 等 | 忽略（tool/call 已随 assistant 的 tool-call 块展示） |

## API 与统计

- 会话响应含 `source: "dsh"`、标准化 messages、sidecar 元数据（customName / tags / isFavorite）；`fileChanges` 恒为空数组（Diff 视图不适用）
- sidecar 存于 `~/.dsh/sessions/session-meta/{sessionId}.json`；列表 / 详情 / 软删除 / 重命名 / 收藏 / 标签 / 搜索 / 统计（usage 聚合，模型名缺省 `dsh`）/ 标签聚合 / 导出（JSON 解码为明文 JSONL / Markdown）/ 终端恢复均已扩展
- `lite` 列表模式只解码第一帧（header），标题以短 ID 回退，全量 meta 由非 lite 读取兜底

## 性能与限制

`getDshProjects()` 30 秒 TTL 缓存；`readDshSessionHead()` 只读文件前 64KB 并解码第一帧；`readDshSessionData()` 全量解码（zstd 同步解码 + JSON 逐行解析），经 sessionCache 以文件 + sidecar mtime 联合失效。全程只读，不写入 dsh 官方目录；限制：需要 Node ≥ 22.2、活跃会话尾部未完成帧可能缺失最后一批增量、不渲染 reasoning-chunks 流式中间态（以 assistant/message 的 reasoning 块为准）、Diff 视图无效。