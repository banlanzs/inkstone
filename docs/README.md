# Inkstone · 文档

## 项目简介

Inkstone（砚录）——本地 Web 应用，浏览、搜索与管理 AI 编程助手（Claude Code / Codex / OpenCode / Reasonix / OMP / Pi / DeepSeek Harness / WorkBuddy）的对话历史。直接读取本地 JSONL 会话文件（OpenCode 为 SQLite、DSH 为 zstd 压缩 JSONL），零数据库、零配置。

## 快速开始

```bash
cd inkstone
npm install
node server.js
# 浏览器打开 http://localhost:3456
```

## 功能导航

### 浏览对话

- [浏览与导航](browse-and-navigate.md) — 项目列表、会话列表、时间分组、分支筛选、列表内搜索、URL 路由

### 查看对话

- [对话详情](conversation-detail.md) — 消息渲染、连续 assistant 合并、分页加载、会话内搜索（Cmd+F）、恢复会话
- [文件变更 Diff 视图](diff-viewer.md) — LCS 逐行对齐的 Side-by-Side Diff、全屏 Modal、变更块导航
- [Prompt Library](prompts.md) — 多维度 Prompt 浏览、复用、复盘

### 搜索与筛选

- [搜索](search.md) — 全局全文搜索（Cmd+K）、会话内搜索（Cmd+F）、列表内搜索

### 管理会话

- [会话管理](session-management.md) — 重命名、收藏/置顶、标签、软删除
- [导出](export.md) — Markdown / JSON 文件下载、剪贴板复制

### 数据统计

- [统计面板](stats.md) — Token 用量汇总、每日柱状图、按项目 / 模型明细
- [时间线热力图](timeline.md) — GitHub 风格活跃度热力图、按天查看会话

### 多数据源

- [Codex CLI 集成](codex-integration.md) — Codex 会话接入、透传适配
- [OpenCode CLI 集成](opencode-integration.md) — SQLite 读取、数据透传
- [Reasonix CLI 集成](reasonix-integration.md) — events 权威 transcript 解析、项目路径解析
- [Oh My PI 集成](omp-integration.md) — title slot + header + entry 流解析、usage 聚合
- [Pi 集成](pi-integration.md) — session_info 命名、model_change(modelId)、线性分支展示、usage 聚合
- [DeepSeek Harness 集成](dsh-integration.md) — zstd 会话解码、事件流解析、系统注入过滤、usage 聚合
- [WorkBuddy 集成](workbuddy-integration.md) — JSONL 记录流解析、step 归并、`<user_query>` 清理、usage 聚合

### 界面定制

- [深色 / 浅色主题](theme.md) — CSS 变量方案、localStorage 持久化

### 开发者参考

- [技术架构](architecture.md) — 技术栈、模块关系、数据流
- [数据存储](data-storage.md) — JSONL 解析、sidecar 元数据、内存缓存
- [API 参考](api-reference.md) — 11 个后端接口完整文档
- [构建与打包](packaging.md) — 三种发布形态、pkg / 便携版构建、better-sqlite3 ABI 处理

## 技术栈

| 层 | 技术 |
|----|------|
| 后端 | Node.js + Express 4.x |
| 前端 | 原生 JavaScript + marked.js |
| 图表 | Canvas 2D API（自绘柱状图 / 甜甜圈图） |
| 数据 | 文件系统（JSONL + JSON sidecar）+ SQLite（OpenCode） |
| 样式 | 原生 CSS，CSS 变量暗色 / 浅色双主题 |

## 项目结构

```
inkstone/
  server.js                       # 后端：Express + 全部 API + 全数据源解析
  bin/cli.js                      # CLI 入口
  public/
    index.html · style.css · app.js
    modules/                      # router / chat-view / search / stats / features /
                                  # timeline / diff-view / prompts
  docs/                           # 本文档目录（各功能文档 + 索引）
  scripts/                        # 构建与工具脚本
```

## 文档交叉引用

```
README.md（本文件 - 根入口）
  ├── architecture.md ←── 被所有文档引用（整体架构）
  ├── data-storage.md ←── 底层数据支撑（JSONL 解析 / sidecar / 缓存）
  ├── api-reference.md ←─ 被功能文档按需引用（API 细节）
  │
  ├── browse-and-navigate.md ↔ search / conversation-detail / session-management
  ├── conversation-detail.md ↔ export / session-management / diff-viewer
  ├── search.md ↔ browse-and-navigate / conversation-detail
  ├── session-management.md → data-storage（sidecar 存储）
  ├── stats.md / timeline.md / prompts.md → api-reference
  │
  └── 数据源集成（codex / opencode / reasonix / omp / pi / workbuddy）
        → architecture / data-storage / api-reference（source 字段）
        ↔ browse-and-navigate（项目列表标识）· stats（用量统计）
```
