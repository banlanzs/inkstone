# 导出

## 概述

详情页头部的导出按钮（📥 Export）打开弹窗，提供三种导出方式：下载 **Markdown (.md)**、下载 **JSON (.json)**、**复制 Markdown 到剪贴板**。数据来自当前已加载的对话消息。弹窗可通过 Close / 点击遮罩 / Escape 关闭。

## Markdown 导出

Markdown 文本由后端生成，按项目数据源自动选择构建函数：

| 数据源 | 构建函数 |
|--------|----------|
| Claude | `buildClaudeMarkdown(pid, sid)` |
| Codex | `buildCodexMarkdown(sid)` |
| OpenCode | `buildOpenCodeMarkdown(sid)` |
| Reasonix | `buildReasonixMarkdown(sid)` |
| OMP | `buildOmpMarkdown(sid)` |
| DSH | `buildDshMarkdown(sid)` |
| WorkBuddy | `buildWorkbuddyMarkdown(sid)` |

生成格式：标题用 `# Session: {title}`，下方为日期 / 分支元信息；每条消息以 `## User` 或 `## Assistant ({model})` 分隔；thinking block 渲染为引用 + 斜体、截断至 200 字符；tool_use block 仅显示工具名：

```markdown
# Session: 会话标题
Date: 2026/03/19 | Branch: main
---
## User
用户消息文本
## Assistant (claude-sonnet-4-6-20260319)
助手回复文本
> *[Thinking]*: 思考内容前200字符...
> *[Tool: Write]*
```

## JSON 导出

- **单会话**：前端 `exportJson()` 将消息数组原样序列化为格式化 JSON（`JSON.stringify(messages, null, 2)`）下载，不做结构转换。
- **批量**：`GET /api/projects/:pid/export?format=json|markdown` 将项目内全部会话打包为 zip。JSON 格式原样透传原始文件（Claude 为 `.jsonl`，Codex / Reasonix / OMP 直接读取，OpenCode 从 SQLite 取数）；Markdown 格式逐会话调用对应的 `build*Markdown()`。

## 复制到剪贴板

复制与 Markdown 导出相同的内容：优先 `navigator.clipboard.writeText()`，失败则降级为 `document.execCommand('copy')`（隐藏 textarea），两种方式均以 Toast 提示结果。

## 文件下载

Blob + Object URL 流程：创建 `Blob` → `URL.createObjectURL()` 生成临时 URL → `<a download>` 触发点击 → `URL.revokeObjectURL()` 释放。文件名由会话标题经 sanitize（特殊字符替换为 `_`、截断 100 字符）+ 扩展名组成。

## 涉及的代码

| 位置 | 文件 | 关键函数 |
|------|------|----------|
| 后端 | server.js | 五个 `build*Markdown` 函数、`GET /api/projects/:pid/export`（zip 打包） |
| 前端 | public/modules/features.js | `openExportModal()`、`exportMarkdown()`、`exportJson()`、`exportCopyToClipboard()`、`fallbackCopy()`、`downloadFile()`、`sanitizeFilename()` |
| 前端 | public/modules/chat-view.js | `getMessagesForExport()` — 导出数据格式化 |

## 已知限制

- 只导出当前已加载的消息，未加载的分页不包含
- Markdown 的 thinking 仅取前 200 字符
- JSON 单会话导出不含会话元数据（标题、标签等）
- 暂无 PDF 导出；批量导出仅通过 API 入口
