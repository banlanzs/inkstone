# Inkstone · 统计面板

## 概述

统计面板汇总各数据源（Claude Code / Codex CLI / Reasonix / OMP）的会话与 Token 用量，由汇总卡片、近 30 天每日柱状图、按项目 / 按模型明细（甜甜圈图）三部分组成；默认全量统计，可按项目筛选。

## 进入方式

- 侧边栏 **Stats** 按钮
- 直接访问 `#/stats` 或 `#/stats/{projectId}`

## API 端点

`GET /api/stats?project=projectId`（`project` 省略时为全量汇总）

| 返回字段 | 说明 |
|---|---|
| `totalTokens` | `{ input, output, cacheCreation, cacheRead }` 四类 Token 汇总 |
| `totalSessions` / `totalMessages` | 会话数 / 消息数 |
| `daily` | 近 30 天每日 `{ date, input, output }`，按日期升序 |
| `byProject` | 按项目 `{ projectId, projectName, input, output, source }`，按总 Token 降序 |
| `byModel` | 按模型 `{ model, count, input, output }`，按消息数降序 |

## 面板组成

### 汇总卡片

4 张指标卡片：Total Input / Output Tokens、Total Sessions、Total Messages。普通数字千分位格式化；Token 大于等于 1,000,000 时显示为 `M`（如 1.5M）。

### 每日 Token 柱状图

Canvas 2D 自绘，展示近 30 天每日 **output tokens**（蓝色 `#58a6ff`）：

- Y 轴向上取到 1/2/5/10 的"漂亮"刻度，标签用 K/M 缩写
- X 轴 MM-DD 日期，拥挤时自动间隔；5 条水平网格线
- 高 DPI 适配（devicePixelRatio 缩放）；无数据时显示占位文案

### 分类明细

- **按项目**：项目名 + Input / Output Token，按总 Token 降序；行可点击跳转回该项目会话列表
- **按模型**：Canvas 甜甜圈图 + 交互式 hover 图例，可在 `Cost($)` 与 `Tokens` 视图间切换（前端内置定价表），右侧同步模型明细表

## Token 统计口径

各数据源覆盖程度不同，汇总规则如下：

| 数据源 | Token 统计 | 来源 |
|---|---|---|
| Claude Code | ✅ | `assistant.message.usage` → `input_tokens` / `output_tokens` / `cache_creation_input_tokens` / `cache_read_input_tokens` |
| Codex CLI | ✅ | `event_msg.payload.info.total_token_usage` → `input_tokens` / `output_tokens` / `cached_input_tokens` |
| Reasonix | ❌ | 消息无 per-message usage，仅计入会话数与消息数 |
| OMP | ✅ | 聚合会话内 assistant 消息 usage（input / output / cacheRead / cacheWrite→cacheCreation）；模型名取会话内最后一次 `model_change` |

## 已知限制

- `/api/stats` 无缓存，每次请求全量扫描会话文件
- 柱状图仅显示 output tokens，无 input 对比；cache_creation / cache_read 无独立可视化
- 图表无 tooltip、无数据导出、每日图表固定 30 天
