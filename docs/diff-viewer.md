# 文件变更 Diff 视图

## 概述

全屏 Modal 弹窗，以 IDE 风格的 Side-by-Side Diff 展示会话中被 Edit / Write 工具修改的所有文件，支持文件切换、变更块导航（上一个 / 下一个）与跳回原始消息。

## 入口与数据源

- 从[对话详情](conversation-detail.md)页的 **Files** 按钮打开（仅在有文件变更时显示，角标标注文件数）
- **支持数据源**：仅 Claude Code 会话包含 `fileChanges`；OpenCode、Reasonix、OMP 均返回空数组（`fileChanges: []`，Diff 视图不适用）
- 数据来源：后端 `extractFileChanges()` 从 assistant 消息的 `tool_use` blocks 中提取 Edit / Write 操作，按文件聚合（累计 `changeCount`），并记录 `timestamp` 与 `messageIndex`（用于跳回消息）
- 数据经 `GET /api/projects/:pid/sessions/:sid` 的 `fileChanges` 字段返回（详见 [API 参考](api-reference.md)），无需前端单独请求

## 全屏 Modal 布局

- **顶栏**：文件计数器（如 `3 / 7`）+ Prev / Next 文件导航 + 关闭按钮
- **左侧文件列表**：彩色扩展名标签（CSS `data-ext` 区分）、文件名、操作次数（`2 ops`）、新增 / 删除行统计（`+N -M`）；点击直接切换，选中项蓝色高亮
- **右侧 Diff 区**：文件路径（过长目录缩略为 `.../`）、变更块导航（▲▼ + 计数器）、当前文件每个操作一个 section（类型标签 + 时间戳 + Go to message + Diff 表格）

## Side-by-Side Diff（LCS 逐行对齐）

对旧 / 新内容按 `\n` 拆分后，用 LCS（最长公共子序列）动态规划表（`dp[m+1][n+1]`）回溯生成行级操作序列：

| 行类型 | 左侧（旧代码） | 右侧（新代码） | 样式 |
|--------|----------------|----------------|------|
| `equal` | 原行 + 行号 | 相同行 + 行号 | 灰色无高亮（`.eq`） |
| `del` | 被删行 + `-` 前缀 | 空白占位（filler） | 红色（`.del`） |
| `add` | 空白占位（filler） | 新增行 + `+` 前缀 | 绿色（`.add`） |

- **filler**：一侧无对应行时用灰色空行占位；Write 操作左侧全为 filler、右侧全为绿色新增
- **降级策略**：内容超过 8000 字符截断（`MAX_CONTENT_LENGTH`）；任一侧超过 400 行时跳过 LCS（O(m×n)），降级为 `fallbackDiff()` —— 旧行全标 `del`、新行全标 `add`

## 颜色约定

| 语义 | 颜色 |
|------|------|
| 新增（`add`） | 绿色 |
| 删除（`del`） | 红色 |
| 修改（当前变更块 / 跳转高亮） | 黄色（`diff-chunk-active`、`diff-highlight-flash`） |

## 变更块导航（▲▼）

- `collectChangeChunks()`：渲染后扫描 `<tr>`，将每组连续 `.diff-code.del` / `.diff-code.add` 行的首行记为一个 chunk
- `navigateChunk(dir)`：按方向移动索引，`scrollIntoView({ block: 'center' })` 居中滚动并高亮当前 chunk
- 计数器格式 `N / M`（如 `3 / 32`），初始 `0 / M`，无变更时显示 "No changes"；到达首 / 尾块时按钮禁用

## Go to Message

每个操作 section 的 "Go to message" 按钮：关闭 Modal → 按 `messageIndex` 定位 `#messagesContainer` 中对应 `.message-turn` → 平滑滚动居中 → 闪烁高亮 2 秒。注意：分页加载下若目标消息尚未加载则无法跳转。

## 键盘快捷键（仅 Modal 打开时生效）

| 快捷键 | 功能 |
|--------|------|
| `←` / `→` | 上一个 / 下一个文件 |
| `Shift+↑` / `Shift+←` | 上一个变更块 |
| `Shift+↓` / `Shift+→` | 下一个变更块 |
| `Escape` | 关闭弹窗 |

## 关联文档

- [对话详情](conversation-detail.md) — Files 按钮入口与消息跳转目标 · [数据存储](data-storage.md) — tool_use blocks 解析
- [技术架构](architecture.md) — DiffView 模块位置 · [API 参考](api-reference.md) — `fileChanges` 返回结构

## 已知限制

- LCS 为 O(m×n) 时空复杂度，超 400 行降级为全删全增对比
- 截断阈值（8000 字符）为硬编码常量；仅行级 diff，无 inline / unified 视图，暂不支持 Bash 输出
