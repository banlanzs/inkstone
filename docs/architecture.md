# 技术架构

## 概述

Inkstone 是本地 Web 应用，用于浏览与管理多个 AI 编程助手（Claude Code、Codex、OpenCode、Reasonix、Oh My PI/omp、Pi、PI-Desktop、DeepSeek Harness/dsh、WorkBuddy）的对话历史。直接读取本地会话文件，无数据库、零构建、零配置。

## 技术栈

| 层 | 技术 | 说明 |
|----|------|------|
| 后端 | Node.js + Express 4.x | 唯一依赖，零构建工具 |
| 前端 | 原生 JavaScript（IIFE 模块） | 无框架，通过 `window.*` 通信 |
| 渲染 | marked.js（CDN） | Markdown 转 HTML |
| 图表 | Canvas 2D API | 自绘柱状图/甜甜圈图，无图表库 |
| 数据 | 文件系统（JSONL + JSON sidecar）；OpenCode 用 SQLite | 无数据库 |
| 样式 | 原生 CSS | CSS 变量实现暗色/浅色双主题 |

## 项目结构

```
inkstone/
  server.js                 # 后端：Express + 全部 API + 全数据源解析（单文件）
  bin/cli.js                # CLI 入口
  public/
    index.html              # SPA 入口：topNav + 双栏布局 + 弹窗
    style.css · app.js      # 全局样式；主应用（loadAllSessions/openSession/showView）
    modules/                # router / chat-view / search / stats / features /
                            # diff-view / timeline / prompts
  docs/                     # 本文档目录
```

## 前端模块与通信

各模块用 IIFE 暴露 `window.*` 全局对象；`app.js` 最后加载并编排全部模块：

| 模块 | 全局对象 | 职责 |
|------|---------|------|
| router.js | window.Router | Hash 路由（兼容旧 `#/project/`） |
| chat-view.js | window.ChatView | 消息渲染 + 分页 |
| search.js | window.Search | 全局搜索弹窗 |
| stats.js | window.Stats | 统计面板 + Canvas 图表 |
| features.js | window.Features | 重命名 / 标签 / 收藏 / 导出 |
| diff-view.js | window.DiffView | 文件变更 Diff 全屏 Modal |
| timeline.js | window.Timeline | 时间线热力图 |
| prompts.js | window.Prompts | Prompt Library |
| app.js | window.App | 主应用，持有共享状态 |

**加载顺序**：先加载全部模块，`app.js` 最后加载；模块间通过 `window.*` 互相调用。

**关键依赖**：
- 各模块的 `init()` 由 `App` 调用，经 `window.App` 共享状态与工具函数（`api()`、`escapeHtml()`、`formatTime()` 等）
- `Router ↔ App` 双向调用，用 `_routerDriven` / `_navigating` 标志防循环
- `Features → ChatView`：导出时取 `getMessagesForExport()`；`Search → App`：点击结果改 hash 触发导航；`App → DiffView/Prompts`：传递 fileChanges、projectId/sessionId

## 后端架构

所有后端逻辑集中在 `server.js`，分数据层、API 路由、静态服务三部分。

```
server.js
  ├── 通用数据层
  │   ├── stripXmlTags / readSidecarMeta / writeSidecarMeta
  │   ├── extractSessionMeta / scanProjectSessions（含缓存）
  │   ├── parseSessionMessages（含消息合并）/ formatUser·AssistantMessage
  │   └── extractFileChanges（Edit/Write 提取）
  ├── 全数据源解析（各自独立函数组，统一输出内部会话格式）
  │   ├── Claude：getProjectPath + 项目扫描/会话解析（WSL 目录）
  │   ├── Codex：readCodexSessionIndex / findCodexJsonlFiles / listCodexProjects /
  │   │          extractCodexSessionMeta / parseCodexMessages
  │   ├── OpenCode（SQLite）：getOpenCodeDb / listOpenCodeProjects /
  │   │          extractOpenCodeSessionMeta / getOpenCodeSessionMessages
  │   ├── Reasonix：findReasonixJsonlFiles（events 优先）/ readReasonixBranchMeta /
  │   │          listReasonixProjects / extractReasonixSessionMeta / parseReasonixMessages
  │   └── omp：findOmpJsonlFiles / readOmpSessionHead / listOmpProjects /
  │            readOmpSessionData（entries + usage 聚合）/ extractOmpSessionMeta /
  │            parseOmpSession
  ├── API 路由
  │   ├── GET  /api/sessions · /api/projects · /api/search · /api/stats ·
  │   │        /api/timeline · /api/tags · /api/prompts · /api/resume-command
  │   ├── GET  /api/projects/:pid/sessions-full · /api/projects/:pid/sessions/:sid
  │   ├── PUT  /api/projects/:pid/sessions/:sid/meta
  │   └── POST /api/open-terminal · GET /api/projects/:pid/export
  └── 静态服务：express.static('public/')
```

## 数据流

```
浏览列表   页面加载 → App.init → loadAllSessions()
             ├─ GET /api/sessions?lite=1   （stat + sidecar，跳过完整 JSONL 解析，快速首屏）
             └─ GET /api/sessions（full）  → 完整解析 + 缓存，静默替换 state.allSessions
            → Router.init → 解析 hash → handleRoute

查看详情   点击会话 → App.openSession → Router.navigate('#/session/{source}/{pid}/{sid}')
            → GET /api/projects/:pid/sessions/:sid
              → parseSessionMessages（含消息合并）+ readSidecarMeta
            → showView('chat') → ChatView.render()

搜索       输入关键词 → Search.executeSearch（300ms 防抖）
            → GET /api/search?q=&project= → 逐文件逐行匹配 → 返回前 50 条
            → 点击结果修改 hash → Router 导航

更新元数据 重命名/标签/收藏 → Features.apiPut
            → PUT /api/.../meta → readSidecarMeta → 合并字段写回
            → 失效 sessionCache → App.loadAllSessions 刷新列表
```

## 缓存策略

- **sessionCache**（Map，key = 文件路径）：缓存命中须满足 JSONL 文件 `mtime` 与 sidecar 元数据 `sidecarMtime` 均未变化 —— **双失效**，任一侧变更（会话文件被改写，或标签/收藏/重命名等元数据更新）即重新解析。
- **项目列表缓存**：Claude（WSL）、Codex、OpenCode、Reasonix、omp 各有独立的项目列表缓存，统一 **30s TTL**。
- **主动失效**：写 meta、删除、恢复会话时按 sid 匹配删除 sessionCache 中的相关键。

## 前端视图结构

`index.html` 为「顶部导航 `#topNav` + 双栏 `#mainContainer`」布局：

- 左栏 `#sessionPanel`：统一会话列表 + 搜索 + 数据源筛选；`#splitter` 可拖拽调整宽度。
- 右栏 `#detailPanel`：按路由显示 `.detail-view`（同一时刻只显示一个）：`welcomeView`（`#/`）、`chatView`（`#/session/...`）、`statsView`（`#/stats`）、`timelineView`（`#/timeline`）、`promptsView`（`#/prompts`）。
- 弹窗：rename / tag / export / search（Ctrl+K）/ diff / delete 共六个 Modal。

**主题切换**：`style.css` 以 CSS 变量实现暗色默认 + `[data-theme="light"]` 浅色覆盖；`app.js` 的 `initTheme/applyTheme/toggleTheme` 配合 `localStorage` 持久化。

## 已知问题 / TODO

- [ ] server.js 单文件，功能增长后维护成本上升
- [ ] 前端依赖 `window.*` 全局通信，无模块化构建、无自动化测试、无 TypeScript 类型
- [ ] Canvas 图表硬编码颜色（`#30363d`/`#8b949e`/`#0d1117`），浅色主题下不自适应，需改读 CSS 变量

## 修改指南

- **拆分 server.js**：建议拆为 `lib/data.js`（JSONL 解析、sidecar 读写、缓存）、`lib/routes.js`（API 路由）、`server.js`（Express 配置 + 启动）。
- **引入前端框架**：需引入构建工具（如 Vite），将 `window.*` 全局通信重构为模块导入，`App.state` 迁移到框架状态管理。
- **新增前端模块**：在 `public/modules/` 新建文件暴露 `window.ModuleName` → 在 `index.html` 的 `app.js` 之前添加 `<script>` → 在 `App.init()` 中调用其 `init()`。
