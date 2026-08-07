# Prompt Library（Prompt 武器库）

## 概述

Inkstone 的 Prompt 武器库：从五个数据源（Claude Code / Codex / OpenCode / Reasonix / OMP）的会话中提取全部 user 消息，按全局、项目、会话三级作用域浏览，支持复制复用、定位历史记忆锚点、复盘提问技巧演进。

## 入口

| 入口 | 作用域 / 路由 | 说明 |
|------|--------------|------|
| 侧边栏 "Prompts" 按钮 | 全局 `#/prompts` | 所有项目、所有会话的 Prompt |
| 会话列表 header "Prompts" 按钮 | 项目级 `#/prompts/project/{pid}` | 指定项目下所有会话的 Prompt |
| 聊天详情 header "Prompts" 按钮 | 会话级（Toggle 模式） | 不跳转页面，隐藏 AI 回复、只显示 USER 消息，再次点击恢复 |

## 筛选与分页

- **项目筛选**：`/api/projects` 填充下拉框，选择后联动会话筛选并重新加载
- **会话筛选**：联动项目（`/api/projects/:pid/sessions-full`），未选项目时禁用
- **分页**：前端请求 `pageSize=30`（后端默认 50），"Load more prompts..." 按钮追加下一页，加载第一页时滚动回顶部，末页自动隐藏按钮

## Prompt 卡片

每条 Prompt 渲染为一张卡片（CSS Grid `repeat(auto-fill, minmax(320px, 1fr))` 响应式布局）：

- **来源**：项目名（路径最后两段，hover 显示完整路径）+ 会话名，点击跳转到对应项目 / 会话
- **文本**：Markdown 渲染（`marked.parse()`，不可用时降级纯文本）
- **时间**：`App.formatTime()` 格式化
- **复制**：Copy 按钮复制原始文本，优先 Clipboard API，失败降级 `execCommand('copy')`

## API：GET /api/prompts

遍历全部会话 JSONL，提取 `type === 'user'` 且非 meta 的消息文本（`stripXmlTags()` 清理注入标签），按时间倒序分页返回。

| 参数 | 类型 | 必填 | 默认 | 说明 |
|------|------|------|------|------|
| project | string | 否 | - | 项目 dirName，限定项目（session 需配合使用） |
| session | string | 否 | - | 会话 ID，限定会话，须配合 project |
| page | number | 否 | 1 | 页码 |
| pageSize | number | 否 | 50 | 每页条数 |

**响应格式：**

```json
{
  "prompts": [{ "projectId": "dirName", "projectName": "...", "sessionId": "...", "sessionName": "...", "text": "...", "timestamp": "..." }],
  "total": 150,
  "page": 1,
  "pageSize": 50,
  "totalPages": 3
}
```

**处理流程**：列出项目目录（按 project 过滤）→ 遍历 .jsonl（按 session 过滤）→ 提取 user 消息文本 → 收集会话名（优先 sidecar customName）→ 按 timestamp 降序排序 → 分页。

## 涉及的代码

| 位置 | 文件 | 说明 |
|------|------|------|
| 前端 | public/modules/prompts.js | init / activate / loadFilters / loadPrompts / createPromptCard / copyToClipboard 等 |
| 前端 | public/modules/router.js | 解析 `#/prompts` 三种作用域路由 |
| 前端 | public/app.js + index.html | 三个入口按钮的绑定与 `#promptsView` 视图结构 |
| 前端 | public/style.css | `.prompts-*` 样式 |
| 后端 | server.js `GET /api/prompts` | 遍历 JSONL 提取 user 消息、排序分页 |

## 已知限制

- 无内容搜索（仅项目 / 会话筛选）
- 无收藏 / 标记功能
- 卡片内容过长无折叠 / 展开
- 每次请求全量遍历 JSONL，无缓存，数据量大时较慢
