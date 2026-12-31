# 对话详情

## 概述

点击左侧会话卡片（或搜索结果 / URL 深链）后，右侧 `#chatView` 面板加载并渲染该会话的完整消息：用户提问、助手回复（文本 / 思考 / 工具调用）、Token 用量，并附带 `fileChanges`（文件变更）供 Diff 视图使用。左侧列表始终可见，无返回按钮；打开会话后自动滚动到底部（最新消息）。

## URL 路由

对话详情使用 hash 路由，支持刷新 / 分享 / 直接打开：

- 当前格式：`#/session/{source}/{projectId}/{sessionId}`
- 兼容旧格式：`#/project/{projectId}/session/{sessionId}`
- 深链时若会话不在已加载列表，按路由参数构造最小对象后拉取详情
- 打开会话时 `Router.navigate()` 同步更新 URL hash

## 消息渲染

每条消息渲染为一个 turn：

**用户轮 (User)**：角色标签、时间戳、Markdown 文本（marked.js）；`text` 为空或纯空白时不渲染。

**助手轮 (Assistant)**：模型名标签、时间戳、当前消息可用的 Token 用量（包括输出与缓存读写），内容按 block 渲染：

| Block | 渲染方式 |
|-------|---------|
| `text` | Markdown 渲染（marked.js） |
| `thinking` | 可折叠，默认收起，显示前 100 字符预览 |
| `tool_use` | 可折叠，显示工具名，展开显示 JSON 格式的输入参数 |

折叠交互：点击标题行切换 `show` 类控制内容区，箭头图标旋转（`arrow` + `open`）指示状态。

## 会话用量

详情头部使用接口返回的整会话 `usageTotals`，包含输入、输出、缓存读取和缓存写入。分页只影响消息列表。Codex 消息徽标使用当轮用量，取 `last_token_usage` 或相邻累计快照的增量。详细统计口径见 [统计面板](stats.md)。

## 连续 assistant 合并

后端 `parseSessionMessages()` 在解析 JSONL 时，将连续的 assistant 消息合并为一个 turn —— Claude Code 的一条回复常拆成多条 JSONL 行（文本 + 工具调用 + 续答），逻辑上属于同一轮：

- 条件：当前与上一条均为 `type === 'assistant'`
- `blocks` 数组拼接；`timestamp` 取较晚者；`model` 取后者
- `usage` 各字段累加（input / output / cache_creation_input / cache_read tokens）
- `gitBranch` 取第一个非空值

## 分页加载

- 默认一次返回全部消息；指定 `page` 参数时启用分页，`pageSize` 默认 30
- `page=1` 为最新，`page=N` 为最旧
- 顶部 "Load earlier messages" 按钮请求 `GET /api/projects/{pid}/sessions/{sid}?page={nextPage}&pageSize=30`
- 旧消息 prepend 到容器顶部，并保持滚动位置（`scrollTop = newScrollHeight - prevScrollHeight`）
- 到达最后一页后隐藏按钮

## 会话内搜索

`Ctrl+F` / `Cmd+F`（chatView 可见时）打开可收起的搜索条，也可经 `ChatView.openSearch()` 调用：

- 输入 300ms 防抖；支持区分大小写（Aa）、全字匹配（`\b`）、正则（`.*`）三种模式
- 遍历 `.turn-body` 文本节点，用 `<mark class="chat-search-match">` 安全包裹高亮（规避正则切分破坏 HTML），当前项加 `chat-search-active` 并 `scrollIntoView`
- 匹配计数如 "3/12"；Enter / Shift+Enter 或上 / 下按钮循环跳转
- Escape 或关闭按钮退出，清除所有 `<mark>` 恢复原始 DOM

## 恢复会话

头部 Resume 按钮：请求 `/api/resume-command` 生成恢复命令，点击调用 `POST /api/open-terminal` 跨平台打开系统终端执行；另有 "复制恢复命令" 按钮可直接复制命令。相关逻辑在 `app.js:resumeSession()` 与后端 `openTerminalWithCommand()`。

## 空状态与错误处理

- 空消息（无文本内容）不渲染
- 加载会话失败：toast 提示 "Failed to load conversation"，不中断当前视图
- 分页加载更多失败：仅 `console.error`，不阻塞已有消息
- 无 ChatView 模块时降级用 `renderMessagesFallback()` 简单渲染
- 搜索高亮失败静默捕获，不影响 DOM

## 其他功能

- **文件变更 Diff**：头部 Files 按钮（角标显示数量）打开全屏 Modal，LCS 逐行对齐的 Side-by-Side Diff、变更块 ▲▼ 导航、`←` / `→` 切换文件、`Go to message` 跳转对应消息
- **消息复制**：User 复制原文、Assistant 复制 Markdown（仅 text block，不含 thinking / tool），hover 显示按钮，成功 toast "Copied!"
- **Hide Tools**：隐藏纯 tool_use、无文本的 assistant 消息，状态存 `localStorage`（`hideToolOnly`）
- **头部操作**：收藏、重命名、标签、导出、删除；元信息含日期、消息数、git 分支

## 关联文档

- [浏览与导航](browse-and-navigate.md) — 从会话列表点击进入详情
- [搜索](search.md) — 搜索结果跳转详情、会话内搜索
- [导出](export.md) / [会话管理](session-management.md) / [Diff 视图](diff-viewer.md)
- [数据存储](data-storage.md) — JSONL 解析与消息合并
- [API 参考](api-reference.md#session-detail) — 会话详情接口（分页、fileChanges）

## API

- `GET /api/projects/:pid/sessions/:sid?page=1&pageSize=30` — 消息列表 + 分页元信息 + `fileChanges`
- `GET /api/resume-command` / `POST /api/open-terminal` — 恢复会话

## 涉及的代码

| 位置 | 关键函数 |
|------|----------|
| public/modules/chat-view.js | `render()` / `loadMore()` / `openSearch()` 等渲染、分页、搜索逻辑 |
| public/app.js | `openSession()` / `setupChatHeader()` / `resumeSession()` |
| public/modules/router.js | `parseHash()` / `handleRoute()` — hash 路由 |
| server.js | `parseSessionMessages()`（合并）/ `extractFileChanges()` / 详情 API |
