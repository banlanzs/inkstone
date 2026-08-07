# 浏览与导航

## 概述

用户通过顶部导航栏、左侧统一会话列表（跨数据源）、源筛选、列表内搜索和 URL 路由来定位并打开目标会话。右侧详情面板展示欢迎页、对话详情、统计、时间线或 Prompt Library。

## 关联功能

- [搜索](search.md) - 搜索结果点击后跳转到会话详情
- [对话详情](conversation-detail.md) - 点击会话卡片在右侧面板打开对话详情
- [会话管理](session-management.md) - 收藏状态影响列表排序（收藏置顶）
- [统计面板](stats.md) - 通过顶部导航按钮或 URL 路由进入统计页
- [数据存储](data-storage.md) - 会话元数据的来源（JSONL + sidecar）
- [API 参考](api-reference.md) - 统一会话列表等 API 端点
- [技术架构](architecture.md) - 路由和双栏布局的整体设计

## 功能细节

### 整体布局

采用**顶部导航 + 双栏 Master-Detail** 布局：

| 区域 | DOM ID | 说明 |
|------|--------|------|
| 顶部导航 | `#topNav` | 品牌名、全局搜索、Prompts、Stats、Timeline、主题切换 |
| 主容器 | `#mainContainer` | 容纳左右双栏 |
| 左侧会话面板 | `#sessionPanel` | 统一会话列表 + 搜索 + 源筛选 |
| 分隔条 | `#splitter` | 可拖拽调整左侧宽度 |
| 右侧详情面板 | `#detailPanel` | 内嵌多个 `.detail-view`（欢迎 / 对话 / 统计 / 时间线 / Prompts） |

旧架构的 `#sidebar`（目录树）、独立 `#sessionListView` 已移除；不再先选项目再看会话列表。

### 返回首页

点击顶部导航品牌名（`#homeBtn`，文案 "CLI History Hub"）可返回 Welcome 首页（`#/`），清除当前选中会话，并取消所有 `.nav-btn` 高亮。

**涉及的代码：**
- `index.html`：`#homeBtn`（`.brand`）
- `app.js`：`goHome()`
- `style.css`：`#topNav` / `.brand` 相关样式

### 统一会话列表

左侧面板通过两阶段加载拉取跨 Claude / Codex / OpenCode / Reasonix / omp（含 WSL Claude）的全部会话，存入 `state.allSessions`，再经筛选后渲染。

**加载流程：**
```
App.loadAllSessions()
  → GET /api/sessions?lite=1 → applyFilters 渲染 + toast
  → GET /api/sessions → 替换 state → applyFilters（静默，无 toast）
```

- lite 失败时回退直接请求完整 `GET /api/sessions`
- 用 `_sessionsLoadGen` 防止并发刷新乱序覆盖

**会话卡片包含：**
- **收藏星标**：`.session-star`（收藏为空心/实心星）
- **标题**：`.session-name`（后端 `title` 字段，即 smart displayName）
- **CLI 来源标签**：`.session-source`，文案来自 `SOURCE_LABELS`（Claude Code / Codex / OpenCode / Gemini / Reasonix / OMP）
- **项目路径**：`.session-project`，`projectDir` 的短路径（`shortProjectPath()`），hover 显示完整路径
- **相对时间**：`.session-time`（`lastActiveAt` / `createdAt` 的相对时间）
- **标签列表**：`.session-tags`（若有）
- **选中态**：当前 `state.selectedSession` 匹配时卡片加 `.active`

**智能标题逻辑 (`smartTitle`)：**
1. 有 `customName` → 直接用
2. `displayName` / `title` 是通用词（hi/hello/test/untitled 等，或单词且 <= 6 字符）→ 尝试用 `firstPrompt`
3. `firstPrompt` 超过 10 字符 → 截断到 80 字符显示
4. 其他 → 用 `displayName`/`title`，兜底 "Untitled"

列表页卡片标题主要直接使用 API 返回的 `title`；`smartTitle` 仍用于详情头部等场景。

### 源筛选

会话面板 header 中的 `#sourceFilter` 下拉框：

| 选项 | 行为 |
|------|------|
| All Sources | 显示全部数据源 |
| Claude | 仅 `source === 'claude'` |
| Codex | 仅 `source === 'codex'` |
| OpenCode | 仅 `source === 'opencode'` |
| Reasonix | 仅 `source === 'reasonix'` |
| OMP | 仅 `source === 'omp'` |

选择后调用 `applyFilters()` 重新渲染列表，并更新 `#sessionCount` 徽章。

### 列表内搜索

`#sessionSearchInput` 实时过滤 `state.allSessions`（本地元数据匹配，无防抖 API 二次搜索）。

**搜索范围：** `title` + `projectDir` + `sessionId` + `tags`（`indexOf` 大小写不敏感）

源筛选与文本搜索可叠加。

### 左侧面板可拖拽调整宽度

`#sessionPanel` 与 `#detailPanel` 之间有 `#splitter`，用户可拖动调整会话列表宽度。

**行为：**
- 鼠标悬停分隔条时变蓝色高亮，光标变为 `col-resize`
- 宽度保存到 `localStorage`（key: `sessionPanelWidth`），下次打开自动恢复

**涉及的代码：**
| 位置 | 文件 | 说明 |
|------|------|------|
| 前端 | public/index.html | `#splitter`（`#sessionPanel` 与 `#detailPanel` 之间） |
| 前端 | public/app.js | `initSplitter()` 拖拽逻辑 + localStorage 持久化 |
| 前端 | public/style.css | `.splitter` 样式 |

### 时间分组

后端 `GET /api/sessions` 已按收藏优先、再按 `lastActiveAt` 降序排序。前端列表当前为**扁平列表**渲染（不再按 Today/Yesterday 等时间分组展示）。收藏会话仍带星标，后端排序保证收藏靠前。

### Prompts 按钮

顶部导航 `#promptsBtn` 与对话头部 `#sessionPromptsBtn`：
- 顶栏：进入全局 Prompt Library 视图
- 对话头部：Toggle 模式，仅显示当前会话的 USER 消息

### URL 路由

使用 hash 路由，支持浏览器前进/后退和直接访问。

| 路由 | 视图 |
|------|------|
| `#/` | 欢迎页（右侧 `#welcomeView`） |
| `#/session/{source}/{projectId}/{sessionId}` | 对话详情（右侧 `#chatView`） |
| `#/project/{pid}/session/{sid}` | 旧格式，向后兼容解析为 session 路由（`source` 可缺省，默认 `claude`） |
| `#/stats` | 统计面板（全部项目） |
| `#/stats/{pid}` | 统计面板（特定项目） |
| `#/timeline` | 时间线热力图 |
| `#/prompts` | Prompt Library |
| `#/prompts/project/{projectId}` | Prompt Library（按项目筛选） |
| `#/prompts/session/{projectId}/{sessionId}` | Prompt Library（按会话筛选） |

**路由机制：**
- `Router.parseHash()` 解析 hash 为 `{ view, source, projectId, sessionId }`
- `Router.handleRoute()` 调用对应的 `App.*` 方法
- `App` 的操作反过来调用 `Router.navigate()` 设置 hash
- 用 `_routerDriven` 和 `_navigating` 双标志防止循环调用
- 深链接时若 `allSessions` 中尚无匹配项，会构造最小 session 对象再 `openSession`

**页面加载时：** 先 `loadAllSessions()`，再由 `Router.init()` 解析 hash 并导航。

### 数据刷新

两种方式确保用户看到最新数据：

**自动刷新：** 利用浏览器的 `visibilitychange` 事件，当用户从其他标签页切回 Viewer 时，自动重新请求当前视图的数据。零轮询、零 WebSocket。

**手动刷新：** 左侧会话面板 header 有刷新按钮（`#refreshSessionsBtn`），对话详情头部有 `#refreshChatBtn`。

## 涉及的代码

| 位置 | 文件 | 关键函数 |
|------|------|----------|
| 前端 | public/app.js | `loadAllSessions()`（lite→full 两阶段）、`applyFilters()`, `renderSessionList()`, `createSessionCard()` |
| 前端 | public/app.js | `smartTitle()`, `SOURCE_LABELS`, `formatRelativeTime()`, `shortProjectPath()` |
| 前端 | public/app.js | `openSession()`, `goHome()`, `showView()`, `VIEW_IDS` |
| 前端 | public/app.js | `refreshCurrentView()`, `setupVisibilityRefresh()`, `initSplitter()` |
| 前端 | public/modules/router.js | `Router` 模块全部 |
| 前端 | public/index.html | `#topNav`, `#mainContainer`, `#sessionPanel`, `#splitter`, `#detailPanel` |
| 后端 | server.js | `GET /api/sessions`（支持 `?lite=1`） |
| 后端 | server.js | `buildUnifiedSessions()`, `scanProjectSessionsLite()`, `scanProjectSessions()` |
| 后端 | server.js | `GET /api/projects`（仍保留，供统计等场景） |
| 后端 | server.js | `GET /api/projects/:pid/sessions-full`（仍保留） |

## API 接口

- `GET /api/sessions` → [API 参考](api-reference.md#sessions)
- `GET /api/projects` → [API 参考](api-reference.md#projects)
- `GET /api/projects/:pid/sessions-full` → [API 参考](api-reference.md#sessions-full)

## 修改指南

### 如果要修改会话列表排序

1. 排序逻辑在后端 `GET /api/sessions`（收藏优先，再按 `lastActiveAt` 降序）
2. 前端目前按 API 返回顺序扁平渲染；若要再分组，在 `renderSessionList()` 中处理

### 如果要增加新的时间分组

1. 当前列表为扁平渲染；若恢复分组，可在 `app.js` 增加 `getTimeGroup()` 与分组渲染
2. 在分组顺序数组中添加新分组名

### 如果要增加新的路由

1. 修改 `router.js` 的 `parseHash()` 添加新的 segment 解析
2. 修改 `handleRoute()` 添加新的 case 处理
3. 在 `app.js` 的 `VIEW_IDS` 中添加新视图映射
4. 在 `index.html` 的 `#detailPanel` 中添加对应的 `<div class="detail-view">` 容器

### 如果要改会话列表显示

1. 修改 `server.js` 的 `GET /api/sessions` 返回更多字段
2. 修改 `app.js` 的 `createSessionCard()` 渲染新内容

## 已知问题 / TODO

- [ ] 会话列表不支持按项目树分组浏览（旧目录树已移除）
- [ ] 会话列表不支持多选操作
- [ ] 路由不支持 query 参数（如保持筛选状态）
- [ ] 相对时间基于浏览器本地时间
