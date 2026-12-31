# WorkBuddy 集成

## 概述

Inkstone 直接读取 WorkBuddy（CodeBuddy 系桌面 / CLI 助手）的对话历史，与 Claude Code / Codex / OpenCode / Reasonix / OMP / Pi / DSH 并行展示。侧边栏数据源筛选新增 `WorkBuddy` 选项，会话卡片标签为 `WorkBuddy`（橙色圆点），WorkBuddy 会话按工作目录（cwd）归属项目。若 `~/.workbuddy/projects` 不存在，该数据源静默跳过，不影响其他数据源。

## 数据目录

```
~/.workbuddy/
  projects/                          # 会话根目录
    <projectSlug>/                   # 每个项目（cwd）一个子目录（有损编码：分隔符/冒号 → '-'）
      <sessionId>.jsonl              # 会话日志（JSONL，逐行一条记录）
      <sessionId>.acp-session.json   # 旁车：ACP 会话映射（本工具不读取）
      <sessionId>.file-rollback.ndjson  # 旁车：回滚记录（本工具不读取）
      <sessionId>/tool-results/      # 旁车：工具结果落盘目录（本工具不读取）
      session-meta/                  # 本工具 sidecar 元数据（自定义目录）
  blobs/ · clipboard-images/ · sessions/ · workbuddy.db ...   # 其他状态（本工具不读取）
```

`<projectSlug>` 是 cwd 的有损编码（如 `D-Documents-Dev-Repo-inkstone` 表示 `D:\Documents\Dev-Repo\inkstone`）。项目路径优先取记录中的 `cwd`（最准确），否则回退 `unknown`。

## 会话文件结构（JSONL）

每行一条记录，公共字段：`timestamp`（毫秒时间戳）、`id`、`parentId`、`sessionId`、`cwd`，以及挂在 `providerData` 下的 `conversationRequestId` / `messageId` / `stepSeq` / `model` / `usage` 等。

```
{"id":"...","timestamp":...,"type":"message","role":"user",
 "content":[{"type":"input_text","text":"<system-reminder ...>...</system-reminder>"},
            {"type":"input_text","text":"<user_query>真实提问</user_query>"},
            {"type":"image_blob_ref","original_filename":"a.png","mime":"image/png"}]}

{"type":"message","role":"assistant","status":"completed",
 "content":[{"type":"output_text","text":"..."}],
 "providerData":{"messageId":"...","stepSeq":1,"model":"deepseek-v4.1-flash",
   "usage":{"requests":1,"inputTokens":N,"outputTokens":N,"totalTokens":N,
            "inputTokensDetails":[{"cached_tokens":N}]},
   "rawUsage":{"prompt_tokens":N,"completion_tokens":N,"cache_read_input_tokens":N,
               "credit":0.42,"original_credit":1.05, ...}}}

{"type":"function_call","callId":"call_...","name":"Bash","arguments":"{\"command\":\"...\"}",
 "providerData":{"messageId":"...","stepSeq":1,"model":"deepseek-v4.1-flash",
   "usage":{"inputTokens":N,"outputTokens":N},
   "rawUsage":{"credit":0.18,"original_credit":0.45}}}

{"type":"reasoning","providerData":{"messageId":"...","stepSeq":1,"model":"..."},
 "rawContent":[{"type":"reasoning_text","text":"..."}]}

{"type":"function_call_result","callId":"call_...","name":"Bash","status":"completed",
 "output":{"type":"text","text":"..."}}   // 也可见 [{type:"input_text",text}] 数组形式

{"type":"ai-title","aiTitle":"LLM 生成的会话标题"}
```

其他记录类型（`session-meta`、`context-usage`、`file-history-snapshot`、`acp-terminal-state`、`resend-fork-notice`）仅用于状态统计，不参与消息渲染。

### 解析要点

| 项 | 说明 |
|----|------|
| 用户输入 | 仅 `type=message && role=user` 且 `providerData.isMeta !== true` 的记录计入；`isMeta=true` 为系统注入（`<system-reminder>`、`<task-notification>`），过滤不展示 |
| 提问文本 | 取出 `<user_query>...</user_query>` 内文作为展示文本，并清理注入的 `<system-reminder>` / `<image_local_path>` 标签；带 `image_blob_ref` 时追加 `[Image: 文件名]` 占位 |
| 会话标题 | `ai-title` 记录的 `aiTitle`（最后一条生效）；无 ai-title 的会话回退首条真实用户提问前 100 字 |
| 模型名 | assistant 消息 `providerData.model`（随 step 更新，取会话内最后一次） |
| usage | `providerData.usage`：`inputTokens` / `outputTokens`；缓存读取取 `inputTokensDetails[].cached_tokens` 之和，回退 `rawUsage.cache_read_input_tokens`；缓存写入取 `rawUsage.cache_creation_input_tokens` / `prompt_cache_write_tokens` |
| 积分 | 扫描全部记录并累加 `providerData.rawUsage.credit`；assistant message 与 `function_call` 都可能携带积分，并写入对应 step 的 `usage.credits` 供消息徽标展示。仅有 `original_credit` 时不计入实际消耗 |
| 工具调用与结果 | `function_call` → assistant 的 `tool_use` 块（`arguments` JSON 解析）；`function_call_result` → 独立 `{ type:'tool' }` 消息（`output.text` / `output[].text` 提取，`status=incomplete` 或文本以 `Error:` 开头标记 `isError`） |
| 同一 step 归并 | `reasoning` / assistant `message` / `function_call` 共享 `providerData.messageId`，按 messageId 归拢为一条 assistant turn（reasoning → `thinking` 块、text → `text` 块、function_call → `tool_use` 块），与记录写入顺序无关 |
| 中断 step | 被中断的 assistant step（无文本 / 无工具块，如错误返回的空消息）会被丢弃；有文本的错误返回仍展示 |

## 项目分组与会话标识

- 项目 ID：`workbuddy:` + cwd 规范化 slug（如 `workbuddy:D--Documents-Dev-Repo-inkstone`）；项目路径优先取记录 `cwd`
- 会话 ID = 文件名（UUID，去 `.jsonl`）；标题取 sidecar `customName` > `ai-title` > 首条真实用户提问
- 恢复命令：WorkBuddy 为桌面应用（无公开 CLI resume），`resumeCommand` 为 `null`，终端恢复按钮提示“WorkBuddy 桌面应用不支持命令行恢复会话”；`/api/resume-command` 返回 `{ command: null, note }`
- sidecar 存于各项目目录下 `session-meta/{sessionId}.json`（与 Claude 相同的项目级 sidecar 布局）

## 消息标准化

后端将 WorkBuddy 记录流标准化为内部格式，前端直接复用默认渲染器：

| WorkBuddy 记录 | 内部格式 |
|---------|---------|
| `message`（role=user，非 isMeta） | `{ type: 'user', text, timestamp }`（`<user_query>` 取内文 + 清理注入标签 + 图片占位） |
| `message`（role=assistant） | `{ type: 'assistant', model, usage, blocks: [thinking, text, tool_use] }` |
| `reasoning` | 同一 step 的 `thinking` 块（`rawContent[].text` 拼接） |
| `function_call` | 同一 step 的 `tool_use` 块（`arguments` JSON 解析为 input） |
| `function_call_result` | `{ type: 'tool', name, toolCallId, text, isError }` |
| `ai-title` / `session-meta` / `context-usage` / `file-history-snapshot` / `acp-terminal-state` | 不进入消息流（标题 / 统计 / 忽略） |

## API 与统计

- 会话响应含 `source: "workbuddy"`、标准化 messages（每个 assistant step 的 `usage.credits` 为该消息积分）、`credits`、sidecar 元数据（customName / tags / isFavorite）；`fileChanges` 恒为空数组（Diff 视图不适用）
- 统计接口新增 `totalCredits`，并在 `daily`、`byProject`、`byModel`、`byAgent` 中返回 `credits`。积分按记录中的实际模型归属，汇总结果四舍五入到两位小数；无积分的数据源默认 0
- 统一列表 / 项目列表 / 会话详情 / 批量元数据 / 重命名·标签·收藏·软删除 / 全局搜索 / 统计（usage 聚合，模型名缺省 `workbuddy`）/ 时间线 / 标签聚合 / Prompt Library / 导出（JSON 为原始 JSONL 明文，Markdown 由 `buildWorkbuddyMarkdown` 生成）均已扩展
- lite 列表模式只读文件前 64KB 取 `cwd` 与 `ai-title`，标题以短 ID 回退，全量 meta 由非 lite 读取兜底

## 性能与限制

`getWorkbuddyProjects()` 30 秒 TTL 缓存；`readWorkbuddySessionHead()` 只读文件前 64KB；`readWorkbuddySessionData()` 全量读取 JSONL，经 sessionCache 以文件 + sidecar mtime 联合失效；全程只读，不写入 WorkBuddy 官方目录（仅 sidecar 目录为 Inkstone 创建）；限制：Diff 视图无效（工具记录不含文件变更内容）、无 CLI 恢复命令、会话文件被外部压缩/改写时仅按 mtime 失效。
