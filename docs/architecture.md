# 技术架构

## 概述

CLI History Hub 是一个本地 Web 应用，用于浏览和管理 Claude Code CLI、OpenAI Codex CLI、OpenCode CLI、Reasonix 和 Oh My PI (omp) 产生的对话历史。采用 Node.js + Express 后端 + 原生 JS 前端的轻量架构，无数据库依赖（OpenCode 除外），支持五数据源。

## 关联功能

- [数据存储](data-storage.md) - 数据层的详细设计
- [API 参考](api-reference.md) - 后端 API 端点的完整文档（含 `/api/sessions`）
- [浏览与导航](browse-and-navigate.md) - 前端核心交互流程
- [对话详情](conversation-detail.md) - 消息渲染模块
- [搜索](search.md) - 搜索模块
- [会话管理](session-management.md) - 会话管理模块
- [导出](export.md) - 导出模块
- [统计面板](stats.md) - 统计模块
- [Codex CLI 集成](codex-integration.md) - Codex 数据源的架构设计

## 技术栈

| 层 | 技术 | 说明 |
|----|------|------|
| 后端 | Node.js + Express 4.x | 唯一依赖，零构建工具 |
| 前端 | 原生 JavaScript（ES5 兼容） | 无框架，IIFE 模块模式 |
| 前端渲染 | marked.js（CDN） | Markdown 转 HTML |
| 图表 | Canvas 2D API | 自绘柱状图，无图表库 |
| 数据存储 | 文件系统 | JSONL + JSON sidecar，无数据库（OpenCode 用 SQLite），五数据源（Claude / Codex / OpenCode / Reasonix / omp） |
| 样式 | 原生 CSS | 单文件 style.css，暗色/浅色主题切换 |

## 项目文件结构

```
claude-history-viewer/
  server.js                   # 后端：Express 服务器 + API 端点 + 数据解析逻辑
  package.json                # 项目配置，只有 express 一个依赖
  public/                     # 前端静态文件
    index.html                # SPA 入口：topNav + 双栏布局（sessionPanel + detailPanel）+ 弹窗
    style.css                 # 全局样式
    favicon.svg               # 图标
    app.js                    # 主应用：loadAllSessions、openSession、showView、双栏交互
    modules/
      router.js               # Hash 路由（含旧 #/project/ 向后兼容）
      chat-view.js             # 消息渲染 + 分页
      search.js                # 全局搜索弹窗
      stats.js                 # 统计面板 + 图表
      features.js              # 重命名/标签/收藏/导出
      diff-view.js             # 文件变更 Diff 全屏 Modal
      timeline.js              # 时间线热力图
      prompts.js               # Prompt Library
  docs/                       # 文档（本目录）
```

## 前端模块关系

```
index.html
  │
  ├── modules/router.js       → window.Router     (hash 路由)
  ├── modules/search.js       → window.Search     (全局搜索)
  ├── modules/chat-view.js    → window.ChatView   (消息渲染)
  ├── modules/stats.js        → window.Stats      (统计面板)
  ├── modules/features.js     → window.Features   (重命名/标签/收藏/导出)
  ├── modules/diff-view.js    → window.DiffView   (文件变更 Diff 全屏 Modal)
  ├── modules/timeline.js     → window.Timeline   (时间线热力图)
  ├── modules/prompts.js      → window.Prompts    (Prompt Library)
  └── app.js                  → window.App        (主应用，编排上述模块)
```

**加载顺序：** 模块先加载，`app.js` 最后加载。各模块通过 `window.*` 全局对象互相调用。

**模块间依赖：**
- `app.js` 调用所有模块的 `init()` 方法
- 模块通过 `window.App` 访问共享状态和工具函数（`api()`, `escapeHtml()`, `formatTime()` 等）
- `Router` ↔ `App`：双向调用，用 `_routerDriven` 和 `_navigating` 标志防止循环
- `Features` → `ChatView`：导出时调用 `ChatView.getMessagesForExport()`
- `Search` → `App`：搜索结果点击后通过修改 hash 触发导航
- `App` → `DiffView`：打开会话时传递 `fileChanges` 数据到 DiffView
- `App` → `Prompts`：激活 Prompts 视图时传递 projectId/sessionId

## 后端架构

```
server.js
  │
  ├── 数据层函数
  │   ├── stripXmlTags()           # XML 标签清理
  │   ├── readSidecarMeta()        # 读 sidecar JSON
  │   ├── writeSidecarMeta()       # 写 sidecar JSON
  │   ├── extractSessionMeta()     # 解析 JSONL 提取会话元数据
  │   ├── scanProjectSessions()    # 扫描项目下所有会话（含缓存）
  │   ├── getProjectPath()         # 从 JSONL 提取项目真实路径
  │   ├── parseSessionMessages()   # 解析 JSONL 的全部消息 + 合并
  │   ├── formatUserMessage()      # 格式化用户消息
  │   ├── formatAssistantMessage() # 格式化助手消息
  │   ├── extractFileChanges()    # 提取 Edit/Write 文件变更
  │   │
  │   ├── # Codex 数据源
  │   ├── readCodexSessionIndex()  # 读取 Codex 会话索引
  │   ├── findCodexJsonlFiles()    # 递归查找 Codex JSONL 文件
  │   ├── listCodexProjects()      # 按 cwd 分组列出 Codex 项目
  │   ├── getCodexProjects()       # 带缓存的 Codex 项目列表
  │   ├── extractCodexSessionMeta()# 提取 Codex 会话元数据
  │   └── parseCodexMessages()     # 解析 Codex 消息为内部格式
  │   │
  │   ├── # OpenCode 数据源（SQLite）
  │   ├── getOpenCodeDb()          # 只读 SQLite 连接
  │   ├── listOpenCodeProjects()   # 按 directory 分组列出 OpenCode 项目
  │   ├── extractOpenCodeSessionMeta() # 提取 OpenCode 会话元数据
  │   └── getOpenCodeSessionMessages() # 读取会话消息（含 parts）
  │   │
  │   ├── # Reasonix 数据源
  │   ├── findReasonixJsonlFiles() # 查找会话文件（events 优先，排除 subagents）
  │   ├── readReasonixBranchMeta() # 读取 .jsonl.meta（workspace_root/topic_title 等）
  │   ├── listReasonixProjects()   # 按项目/全局分组
  │   ├── extractReasonixSessionMeta() # 提取会话元数据
  │   └── parseReasonixMessages()  # 消息标准化（兼容 events 批次格式）
  │   │
  │   ├── # omp (Oh My PI) 数据源
  │   ├── findOmpJsonlFiles()      # 两层目录扫描
  │   ├── readOmpSessionHead()     # 读取 title slot + session header
  │   ├── listOmpProjects()        # 按 cwd 编码目录分组
  │   ├── readOmpSessionData()     # 完整数据（entries + usage 聚合）
  │   ├── extractOmpSessionMeta()  # 提取会话元数据
  │   └── parseOmpSession()        # 消息标准化
  │
  ├── API 路由
  │   ├── GET  /api/sessions                    # 统一会话列表（双栏左侧）
  │   ├── GET  /api/projects
  │   ├── GET  /api/projects/:pid/sessions-full
  │   ├── GET  /api/projects/:pid/sessions/:sid
  │   ├── PUT  /api/projects/:pid/sessions/:sid/meta
  │   ├── GET  /api/search
  │   ├── GET  /api/stats
  │   ├── GET  /api/timeline
  │   ├── GET  /api/tags
  │   ├── GET  /api/prompts
  │   ├── POST /api/open-terminal
  │   ├── GET  /api/resume-command
  │   └── GET  /api/projects/:pid/export
  │
  └── 静态文件服务
      └── express.static('public/')
```

**所有后端逻辑在一个文件中**（server.js），没有拆分模块。

## 数据流

### 浏览会话列表

```
页面加载 → App.init()
  → loadAllSessions()
    → GET /api/sessions?lite=1
      → buildUnifiedSessions({ lite: true })（stat + sidecar，跳过完整 JSONL 解析）
      → state.allSessions = liteSessions
      → applyFilters() → renderSessionList() + toast
    → GET /api/sessions（full）
      → buildUnifiedSessions({ lite: false })（完整 extract + 缓存）
      → 替换 state.allSessions → applyFilters()（静默）
  → Router.init() → 解析 hash → handleRoute()
```

### 查看对话详情

```
用户点击左侧会话卡片 → App.openSession(session)
  → state.selectedSession = session
  → Router.navigate('#/session/{source}/{projectId}/{sessionId}')
  → fetch GET /api/projects/{pid}/sessions/{sid}
    → parseSessionMessages()（含消息合并）
    → readSidecarMeta()
  → showView('chat')
  → ChatView.render()（渲染消息 + thinking/tool 折叠）
```

### 全局搜索

```
用户输入关键词 → Search.executeSearch()（300ms 防抖）
  → fetch GET /api/search?q=keyword&project=pid
    → 遍历所有 JSONL 文件 → 逐行解析 → indexOf 匹配
    → 返回前 50 条结果
  → Search.renderResults()（高亮匹配词）
  → 用户点击结果 → 修改 hash → Router 导航到会话
```

### 更新会话元数据

```
用户操作（重命名/加标签/收藏）
  → Features.apiPut() → fetch PUT /api/projects/{pid}/sessions/{sid}/meta
    → readSidecarMeta() → 合并更新字段 → writeSidecarMeta()
    → sessionCache.delete()（失效缓存）
  → 更新前端 App.state
  → App.loadAllSessions()（刷新统一会话列表）
```

## 前端视图结构

`index.html` 采用**顶部导航 + 双栏 Master-Detail** 布局：

**顶部导航 `#topNav`：**
| 元素 | ID | 说明 |
|------|----|------|
| 品牌/首页 | `#homeBtn` | 返回欢迎页 |
| 全局搜索 | `#globalSearchBtn` | 打开搜索弹窗 |
| Prompts | `#promptsBtn` | 进入 Prompt Library |
| Stats | `#statsBtn` | 进入统计面板 |
| Timeline | `#timelineBtn` | 进入时间线 |
| 主题切换 | `#themeToggleBtn` | 暗色/浅色切换 |

**双栏 `#mainContainer`：**
| 区域 | ID | 说明 |
|------|----|------|
| 左侧会话面板 | `#sessionPanel` | 统一会话列表 + 搜索 + 源筛选 |
| 分隔条 | `#splitter` | 可拖拽调整左侧宽度 |
| 右侧详情面板 | `#detailPanel` | 内嵌多个 `.detail-view` |

**右侧详情面板中的视图（`.detail-view`，同时只显示一个）：**
| ID | 对应 | 显示条件 |
|----|------|---------|
| `welcomeView` | 欢迎页 | 初始状态 / 路由 `#/` |
| `chatView` | 对话详情 | 路由 `#/session/{source}/{projectId}/{sessionId}` |
| `statsView` | 统计面板 | 路由 `#/stats` |
| `timelineView` | 时间线热力图 | 路由 `#/timeline` |
| `promptsView` | Prompt Library | 路由 `#/prompts` |

**弹窗：**
| ID | 功能 | 触发 |
|----|------|------|
| `renameModal` | 重命名会话 | 详情页的编辑按钮 |
| `tagModal` | 管理标签 | 详情页的标签按钮 |
| `exportModal` | 导出对话 | 详情页的导出按钮 |
| `searchModal` | 全局搜索 | 顶栏搜索按钮 / Ctrl+K |
| `diffModal` | 文件变更 Diff | 详情页的 Files 按钮 |
| `deleteModal` | 删除会话确认 | 详情页的删除按钮 |

## 涉及的代码

| 位置 | 文件 | 说明 |
|------|------|------|
| 后端 | server.js | 全部后端逻辑 |
| 前端入口 | public/index.html | 顶部导航 + 双栏布局 + 模块加载顺序 |
| 前端主应用 | public/app.js | `loadAllSessions`、`applyFilters`、`openSession`、`showView`、双栏交互 |
| 前端路由 | public/modules/router.js | Hash 路由解析和导航（含旧 `#/project/` 向后兼容） |
| 前端消息渲染 | public/modules/chat-view.js | 消息 turn 渲染 + 分页 |
| 前端搜索 | public/modules/search.js | 搜索弹窗 + 结果渲染 |
| 前端统计 | public/modules/stats.js | 统计面板 + Canvas 图表 |
| 前端功能 | public/modules/features.js | 重命名/标签/收藏/导出 |
| 前端 Diff | public/modules/diff-view.js | 文件变更 Diff 全屏 Modal |
| 样式 | public/style.css | 全局 CSS 样式 |

## 修改指南

### 如果要拆分 server.js

建议按数据层和路由层拆分：
1. `lib/data.js` - JSONL 解析、sidecar 读写、缓存
2. `lib/routes.js` - API 路由定义
3. `server.js` - Express 配置 + 启动

### 如果要引入前端框架

1. 需要添加构建工具（如 Vite）
2. 当前的 `window.*` 模块间通信需要重构为模块导入
3. `App.state` 需要迁移到框架的状态管理方案

### 如果要新增前端模块

1. 在 `public/modules/` 创建文件，暴露为 `window.ModuleName`
2. 在 `index.html` 中 `app.js` 之前添加 `<script>` 标签
3. 在 `app.js` 的 `init()` 中调用 `ModuleName.init()`

## 深色/浅色主题切换

### 实现方式

- **CSS 变量方案**：`:root` 定义暗色主题变量（默认），`[data-theme="light"]` 覆盖所有 CSS 变量为浅色值（GitHub Light 风格）
- **切换按钮**：位于 `#topNav` 右侧 `.nav-actions` 中，暗色模式显示太阳图标（☀），浅色模式显示月亮图标（☾）
- **持久化**：`localStorage.setItem('theme', 'light'|'dark')` 保存用户选择，页面加载时读取并应用
- **默认主题**：暗色（dark）

### 涉及的代码

| 文件 | 说明 |
|------|------|
| `public/style.css` | `[data-theme="light"]` 变量块 + 硬编码颜色覆盖 + `.btn-theme-toggle` 样式 |
| `public/index.html` | `#themeToggleBtn` 按钮（在 `#topNav` 中） |
| `public/app.js` | `initTheme()` / `applyTheme()` / `toggleTheme()` 函数，暴露为 `window.App.toggleTheme` |

### 已知限制

- Canvas 图表（`public/modules/stats.js`）中的硬编码颜色（`#30363d` 网格线、`#8b949e` 文字、`#0d1117` 背景）在浅色主题下不会自动适配，需要后续在 JS 中读取 CSS 变量值来绘制

## 已知问题 / TODO

- [ ] 后端全部逻辑在单文件中，随功能增长维护成本上升
- [ ] 前端使用全局变量通信，无模块化构建
- [ ] 没有自动化测试
- [ ] 没有 TypeScript 类型定义
- [ ] Canvas 图表硬编码颜色不随主题切换变化
