# 会话管理

## 概述

Inkstone 支持对会话进行**重命名、收藏/置顶、打标签、软删除**。所有用户元数据写入独立的 sidecar JSON 文件，**不修改**各数据源原生的会话文件（JSONL / SQLite）。

## Sidecar 元数据存储

每个数据源拥有独立的 `session-meta/` 目录（不存在时自动创建），文件名与会话 ID 对应：

| 数据源 | Sidecar 路径 |
|--------|--------------|
| Claude | `~/.claude/projects/{pid}/session-meta/{sid}.json` |
| Codex | `~/.codex/sessions/session-meta/{sid}.json` |
| OpenCode | `~/.local/share/opencode/storage/session-meta/{sid}.json` |
| Reasonix | `<Reasonix home>/session-meta/{sid}.json` |
| OMP | `~/.omp/agent/sessions/session-meta/{sid}.json` |
| DSH | `~/.dsh/sessions/session-meta/{sid}.json` |
| WorkBuddy | `~/.workbuddy/projects/{项目slug}/session-meta/{sid}.json` |

**字段结构：**

```json
{
  "customName": "自定义名称",
  "tags": ["tag1", "tag2"],
  "isFavorite": true,
  "isDeleted": false,
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

- `customName` — 自定义名称；显示优先级：`customName` > JSONL 中的 rename 记录 / 首条消息 > `"Untitled"`
- `isFavorite` — 收藏置顶；`GET /api/sessions` 将收藏会话排在前面，会话卡片显示实心星
- `tags` — 标签；显示在会话卡片底部，可被列表内搜索匹配
- `isDeleted` — 软删除标记
- `updatedAt` — 最近一次元数据修改时间（ISO 时间戳）

## 功能与交互

四个功能均由**详情页头部按钮**触发，操作后后台刷新统一会话列表（`App.loadAllSessions()`）：

| 功能 | 触发 | 行为 |
|------|------|------|
| 重命名 | 编辑按钮 | 弹窗预填当前标题并全选，Enter / Save 保存，写入 `customName` |
| 收藏/置顶 | 星标按钮 | 切换 `isFavorite`，实心星置顶、空心星按 `lastActiveAt` 归位，Toast 提示 |
| 标签 | 标签按钮 | 弹窗展示当前标签，可从 `GET /api/tags` 建议中选择（全部 sidecar 去重、排除当前会话已有），关闭时自动保存 `tags` |
| 软删除 | 删除按钮 | 确认弹窗后写入 `isDeleted: true`，Toast 提示并回到欢迎视图 |

所有弹窗均支持 Cancel / 遮罩层 / Escape 关闭。

**软删除过滤范围：** 已删除会话在统一会话列表、项目会话数量统计、全局搜索结果、统计面板、时间线热力图中全部隐藏，JSONL 原始文件保持不变。

## API 端点

| 方法 | 端点 | 说明 |
|------|------|------|
| PUT | `/api/projects/:pid/sessions/:sid/meta` | 单会话写入 `customName` / `tags` / `isFavorite` / `isDeleted` |
| POST | `/api/sessions/batch-meta` | 批量更新，请求体 `{ items: [{ projectId, sessionId }], patch: {...} }`，最多 200 条，跨数据源 |
| GET | `/api/tags` | 返回全部已用标签（用于建议列表） |

**批量删除：** 前端多选会话后调用 `POST /api/sessions/batch-meta`（`patch: { isDeleted: true }`），响应按 `results[].success` / `successCount` 统计结果并 Toast 提示。

## 相关文档

- [数据存储](data-storage.md) — sidecar 目录结构与读写机制
- [API 参考](api-reference.md) — 端点详细说明
- [浏览与导航](browse-and-navigate.md) — 收藏置顶排序、标签展示
- [对话详情](conversation-detail.md) — 详情页头部的管理按钮
