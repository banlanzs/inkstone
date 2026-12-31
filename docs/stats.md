# Inkstone · 统计面板

## 概述

统计面板汇总各数据源（Claude Code / Codex CLI / OpenCode / Gemini / Reasonix / OMP / Pi / PI-Desktop / DSH / WorkBuddy）的会话、Token 与可用的积分用量，由汇总卡片、近 30 天每日柱状图、按项目 / 按模型 / 按 Agent 明细三部分组成；默认全量统计，可按项目筛选。

## 进入方式

- 顶部导航栏的 **Stats** 按钮
- 直接访问 `#/stats` 或 `#/stats/{projectId}`。带前缀、路径分隔符等字符的项目 ID 需进行 URL 编码

## API 端点

`GET /api/stats?project=projectId`（`project` 省略时为全量汇总）

| 返回字段 | 说明 |
|---|---|
| `totalTokens` | `{ input, output, cacheRead, cacheWrite, cacheCreation }` 汇总；`cacheCreation` 是 `cacheWrite` 的兼容别名 |
| `totalCredits` | WorkBuddy 实际积分消耗汇总；没有积分数据时为 0 |
| `totalSessions` / `totalMessages` | 会话数 / 消息数 |
| `daily` | 近 30 天每日 `{ date, input, output, cacheRead, cacheWrite, credits }`，按日期升序 |
| `byProject` | 按项目 `{ projectId, projectName, source, input, output, cacheRead, cacheWrite, credits }`，按输入与输出之和降序 |
| `byModel` | 按模型 `{ model, count, input, output, cacheRead, cacheWrite, credits }`，按 `count` 降序 |
| `byAgent` | 按数据源键控的 `{ totalSessions, totalMessages, input, output, cacheRead, cacheWrite, credits }` |

## 面板组成

### 汇总卡片

默认显示 6 张指标卡片：Total Input / Output Tokens、Cache Read / Cache Write Tokens、Total Sessions、Total Messages。存在积分数据时额外显示 Total Credits。普通数字千分位格式化；Token 大于等于 1,000,000 时显示为 `M`（如 1.5M）。缺失缓存字段按 0 展示，旧 API 的 `cacheCreation` 会回退为 Cache Write。

### 每日 Token 柱状图

Canvas 2D 自绘，展示近 30 天每日 **output tokens**（蓝色 `#58a6ff`）：

- Y 轴向上取到 1/2/5/10 的"漂亮"刻度，标签用 K/M 缩写
- X 轴 MM-DD 日期，拥挤时自动间隔；5 条水平网格线
- 高 DPI 适配（devicePixelRatio 缩放）；无数据时显示占位文案

### 分类明细

- **按项目**显示项目名、Agent 和四类 Token；当前统计中存在积分时增加 Credits 列。点击项目名按 `projectId` 和 `source` 精确筛选左侧会话列表，并保留当前搜索词和来源筛选。使用 **Clear project** 取消项目筛选。Gemini 项目目前仅提供统计。
- **按模型**提供甜甜圈图及悬停图例。`Tokens` 使用输入与输出之和，`Cost ($)` 依据前端内置定价表估算。
- **按 Agent**展示每个数据源的会话数、消息数和四类 Token；存在积分时增加 Credits 列。Reasonix 的 Token 显示为 0。

会话详情顶部显示整会话的 `usageTotals`，WorkBuddy 会话有积分时同时显示 `credits`。消息徽标显示当轮可用的用量，包括缓存读写；WorkBuddy 每条 assistant 消息或 `function_call` step 的 `rawUsage.credit` 会显示为对应消息的 credits。Codex 优先显示事件的 `last_token_usage`，也可以从相邻累计快照计算新增用量。缓存和推理用量可能已计入输入或输出，具体取决于来源。

## Token 统计口径

各数据源覆盖程度不同，汇总规则如下：

| 数据源 | Token 统计 | 来源 |
|---|---|---|
| Claude Code | ✅ | `assistant.message.usage` → `input_tokens` / `output_tokens` / `cache_creation_input_tokens` / `cache_read_input_tokens` |
| Codex CLI | ✅ | 最后一条有效累计 `event_msg.payload.info.total_token_usage`；纯旧格式回退为 `last_token_usage` 增量，重复快照不重复计数 |
| OpenCode | ✅ | SQLite `session` 的整会话累计列 `tokens_input` / `tokens_output` / `tokens_cache_read` / `tokens_cache_write`；消息数单独统计 |
| Gemini | ✅ | 会话消息中的 `tokens.input` / `tokens.output` / `tokens.cached` |
| Reasonix | 计数 | 消息无 per-message usage，仅计入会话数与消息数 |
| OMP / Pi / PI-Desktop / DSH | ✅ | 各详情读取器返回的整会话 `usageTotals` |
| WorkBuddy | ✅ | assistant 消息 `providerData.usage`（inputTokens / outputTokens；缓存读取 `inputTokensDetails[].cached_tokens` 之和 / `rawUsage` 回退，缓存写取 `rawUsage.cache_creation_input_tokens`）；模型名取会话内最后一个可用 `providerData.model` |

每日用量以 UTC 日期归属。Codex 累计格式按事件增量归属，模型使用会话模型。OpenCode、OMP、Pi、PI-Desktop、DSH 和 WorkBuddy 的日统计取会话最近活动日期。模型统计取会话模型；WorkBuddy 的积分按每一步记录中的实际模型归属，避免跨模型会话全部归到最终模型。

## Credits 统计口径

- WorkBuddy 将每条 JSONL 记录中的 `providerData.rawUsage.credit` 视为该步骤实际消耗的积分增量，逐条累加。带积分的记录主要位于 `function_call`，因此不能只扫描 assistant message。
- 只使用 `credit`。仅有 `original_credit` 时不计积分，避免把原价或折算值当作实际扣除。
- `creditsByModel` 使用该记录的实际 `providerData.model`；记录缺模型时回退到当前会话模型，再回退为 `unknown`。
- 每次累计和接口返回均四舍五入到两位小数，避免浮点尾差。其他数据源暂不提供积分字段，相关聚合值默认为 0。

## 已知限制

- `/api/stats` 无缓存，每次请求全量扫描会话文件；OpenCode 仅查询会话累计列和消息计数，不加载 part 内容
- 每日柱状图显示输出 Token。缓存读写可在总览、项目和 Agent 明细中查看
- 积分列仅在当前统计结果存在非零积分时显示；其他数据源的积分口径尚未接入
- 图表无 tooltip、无数据导出、每日图表固定 30 天
