# 浏览与导航

## 双栏布局

Inkstone 采用**顶部导航 + 双栏（Master-Detail）布局**：左侧为跨数据源的统一会话列表，右侧详情面板展示欢迎页、对话详情、统计、时间线或 Prompt Library。

| 区域 | DOM ID | 说明 |
|------|--------|------|
| 顶部导航 | `#topNav` | 品牌名、全局搜索、Prompts、Stats、Timeline、主题切换 |
| 左侧会话面板 | `#sessionPanel` | 统一会话列表 + 搜索 + 源筛选 |
| 分隔条 | `#splitter` | 可拖拽调宽，宽度存 `localStorage`（`sessionPanelWidth`） |
| 右侧详情面板 | `#detailPanel` | 内嵌多个 `.detail-view`（欢迎/对话/统计/时间线/Prompts） |

- 点击顶部品牌名（`#homeBtn`）返回 Welcome 首页（`#/`），清除选中会话并取消导航高亮。
- 旧 `#sidebar` 项目目录树、独立 `#sessionListView` 已移除：不再先选项目再看会话；`GET /api/projects` 仍保留供统计等场景使用。

## 会话列表加载（含 lite 模式）

左侧面板分两阶段拉取全部数据源（Claude / Codex / OpenCode / Reasonix / OMP / Pi / dsh / WorkBuddy，含 WSL 发行版内会话）会话，存入 `state.allSessions` 后筛选渲染：

```
App.loadAllSessions()
  → GET /api/sessions?lite=1 → applyFilters 渲染 + toast
  → GET /api/sessions → 替换 state → applyFilters（静默）
```

lite 请求失败时回退直接请求完整接口；`_sessionsLoadGen` 防止并发刷新乱序覆盖。

**会话卡片**含收藏星标、标题（`smartTitle()`：`customName` 优先 → 通用词时用 `firstPrompt` → 超长截断 80 字符 → 兜底 "Untitled"）、来源标签、项目短路径（hover 显示完整路径）、相对时间、标签与选中态 `.active`。

## 源筛选 / 数据源分组

`#sourceFilter` 下拉框按 `source` 字段过滤：**All Sources / Claude / Codex / OpenCode / Reasonix / OMP / WorkBuddy**，选择后 `applyFilters()` 重渲染并更新 `#sessionCount` 徽章。会话按 `source` 归属数据源分组，卡片来源标签文案取自 `SOURCE_LABELS`：`claude → Claude Code`、`codex → Codex`、`opencode → OpenCode`、`reasonix → Reasonix`、`omp → OMP`、`workbuddy → WorkBuddy`。

## 列表内搜索

`#sessionSearchInput` 实时过滤 `state.allSessions`（本地元数据匹配，无 API 二次搜索）。范围：`title` + `projectDir` + `sessionId` + `tags`（`indexOf` 大小写不敏感），可与源筛选叠加。

## 时间分组与排序

后端 `GET /api/sessions` 按**收藏优先、再按 `lastActiveAt` 降序**排序；前端为扁平列表渲染（不再按 Today/Yesterday 等时间分组展示），收藏会话带星标并保证靠前。

## URL 路由

Hash 路由支持浏览器前进/后退与深链接：

| 路由 | 视图 |
|------|------|
| `#/` | 欢迎页 |
| `#/session/{source}/{projectId}/{sessionId}` | 对话详情 |
| `#/project/{pid}/session/{sid}` | 旧格式，向后兼容（`source` 可缺省，默认 `claude`） |
| `#/stats` / `#/stats/{pid}` | 统计面板（全部 / 特定项目） |
| `#/timeline` | 时间线热力图 |
| `#/prompts` 及 `/project/...`、`/session/...` 变体 | Prompt Library（全局 / 按项目 / 按会话） |

机制：`Router.parseHash()` 解析为 `{ view, source, projectId, sessionId }` → `handleRoute()` 调用 `App.*` 方法，`App` 反向用 `Router.navigate()` 设 hash，`_routerDriven`/`_navigating` 双标志防循环；深链接无匹配会话时构造最小 session 对象再 `openSession`。页面加载顺序：先 `loadAllSessions()` 再 `Router.init()`。

## 数据刷新

- **自动**：`visibilitychange` 事件，从其他标签页切回时自动重取当前视图数据（零轮询、零 WebSocket）。
- **手动**：左侧面板 header `#refreshSessionsBtn`、对话详情头部 `#refreshChatBtn`。

## 涉及的代码

| 位置 | 文件 | 关键内容 |
|------|------|----------|
| 前端 | public/app.js | `loadAllSessions()`（lite→full 两阶段）、`applyFilters()`、`renderSessionList()`、`createSessionCard()`、`smartTitle()`、`SOURCE_LABELS`、`openSession()`、`goHome()`、`initSplitter()`、`refreshCurrentView()` |
| 前端 | public/modules/router.js | `Router`（`parseHash` / `handleRoute` / `navigate`） |
| 后端 | server.js | `GET /api/sessions`（支持 `?lite=1`）、`buildUnifiedSessions()`、`scanProjectSessionsLite()`、`scanProjectSessions()` |

## API 接口

- `GET /api/sessions` → [API 参考](api-reference.md#sessions)
- `GET /api/projects`、`GET /api/projects/:pid/sessions-full` → [API 参考](api-reference.md#projects)

## 已知问题 / TODO

- [ ] 会话列表不支持按项目树分组浏览（旧目录树已移除）
- [ ] 会话列表不支持多选操作
- [ ] 路由不支持 query 参数（如保持筛选状态）
- [ ] 相对时间基于浏览器本地时间
