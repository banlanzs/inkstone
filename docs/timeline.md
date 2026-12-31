# 时间线热力图

## 功能概述

GitHub 风格的活跃度热力图，以日历格子展示每天的会话活跃程度：横轴为周、纵轴为周一到周日，颜色深浅代表当日活跃度，默认展示最近 3 个月数据。覆盖数据源（Claude Code / Codex / OpenCode / Reasonix / OMP / Pi / DSH / WorkBuddy），按会话创建日期归入对应日期；Token 用量由 JSONL 中 assistant 消息的 `usage` 字段聚合。

## 热力图与交互

- 每个格子代表一天，颜色分 5 级：无活跃（`bg-tertiary`）→ `#0e4429` → `#006d32` → `#26a641` → `#39d353`，级别由该日 `sessionCount` 与最大值之比决定
- 布局：顶部月份标签、左侧星期标签（Mon/Wed/Fri）、底部颜色图例；日历自适应面板尺寸——格子按可用宽度等分并保持正方形（`aspect-ratio: 1`），整块日历在面板中垂直居中，无固定像素尺寸
- **Hover**：tooltip 显示日期、会话数与消息数；**点击某天**在下方展开当日会话列表，点击条目跳转到对应项目的对话详情
- 入口：侧边栏 "Timeline" 按钮、URL 路由 `#/timeline`

## API：`GET /api/timeline`

- 参数：`months`（可选，默认 3，范围 1-12）；响应含 `startDate` / `endDate`
- 按天分组：`sessionCount` / `messageCount` / `totalTokens` / `sessions[]`；只返回范围内有活跃数据的日期，按日期升序
- 详见 [API 参考](api-reference.md#timeline)

## 涉及代码

- `server.js`：`GET /api/timeline` 路由 — 聚合各数据源会话与 Token 用量
- `public/modules/timeline.js`：`window.Timeline` — 热力图渲染、tooltip、当日会话列表
- `public/index.html` · `style.css` · `app.js` · `router.js`：视图、样式、模块挂载与 `#/timeline` 路由

## 修改指南与已知问题

- **颜色分级**：改 `timeline.js` 中 `COLORS` 数组与 `getColorLevel()`
- **时间范围**：改 API 调用参数 `?months=N`（最大 12），后端限制在 timeline 路由
- TODO：颜色可基于 `messageCount` / `totalTokens` 切换；支持选择时间范围（1/3/6/12 个月）；暂不支持按项目筛选

## 关联功能

- [浏览与导航](browse-and-navigate.md) — 从热力图跳转对话详情
- [技术架构](architecture.md) — 前端模块结构
