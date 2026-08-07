# 主题切换（深色 / 浅色）

Inkstone 基于 CSS 变量实现深色 / 浅色双主题：`:root` 定义暗色默认值（GitHub Dark 风格），`[data-theme="light"]` 覆盖为浅色值（GitHub Light 风格）。默认暗色，用户偏好通过 localStorage 持久化。

## 实现方案

- **切换机制**：设置 `document.documentElement.dataset.theme` 为 `'dark'` / `'light'`，样式引用 `var(--xxx)` 自动生效，无需 JS 操作 DOM
- **切换按钮**：sidebar-header 右上角 `<button id="themeToggleBtn">`，暗色显示太阳 ☀、浅色显示月亮 ☾
- **持久化**：localStorage key `'theme'`（`'light'` | `'dark'`）；`initTheme()` 页面加载时读取，无值默认 `'dark'`；`toggleTheme()` 切换并保存
- **跟随系统偏好**：目前不跟随 `prefers-color-scheme`，默认固定暗色

## 变量命名规则

| 前缀 | 含义 | 示例 |
|------|------|------|
| `--bg-*` | 背景层级 | `--bg`、`--bg-secondary`、`--bg-elevated` |
| `--text-*` | 文字层级 | `--text`、`--text-secondary`、`--text-muted` |
| `--accent-*` | 主色及交互态 | `--accent`、`--accent-hover`、`--accent-glow` |
| `--border*` | 边框 | `--border`、`--border-hover` |
| `--shadow-*` | 阴影层级 | `--shadow-sm`、`--shadow-md`、`--shadow-card` |
| `--user-*` / `--assistant-*` / `--thinking-*` / `--tool-*` | 消息气泡、思考块、工具块语义色 | `--user-bg`、`--thinking-border` |
| `--success` / `--warning` / `--danger` | 状态色 | |

浅色主题的完整变量对照表见 `public/style.css` 第 46 行 `[data-theme="light"]` 块。

## 各模块适配说明

- **对话详情**：消息气泡、thinking / tool 块使用语义变量着色，随主题自动切换
- **会话管理**：`.tag` 系列标签、`.search-match` 搜索高亮、`.modal-overlay` 遮罩在浅色下有硬编码覆盖
- **Diff 视图**：`.diff-split-table` 的增删行 / 符号列 / 填充行在浅色下单独覆盖
- **统计面板 / 时间线**：Canvas 图表颜色硬编码在 JS 中，不随主题切换（见已知问题）

## 新增模块接入主题

1. 组件样式一律使用 CSS 变量（如 `color: var(--text)`、`background: var(--bg-secondary)`），深浅色自动生效
2. 渐变、阴影等现有变量无法表达的样式，添加 `[data-theme="light"] .your-component { ... }` 覆盖规则，并放在既有覆盖区域附近
3. Canvas 图表：绘制前用 `getComputedStyle(document.documentElement).getPropertyValue('--xxx')` 读取当前主题变量，并在切换主题后重绘

## 涉及的代码

| 文件 | 位置 | 说明 |
|------|------|------|
| `public/style.css` | `:root` | 暗色主题变量定义 |
| `public/style.css` | `[data-theme="light"]`（第 46 行起） | 浅色变量覆盖及特殊样式覆盖 |
| `public/style.css` | `.btn-theme-toggle`（第 2095 行） | 切换按钮样式 |
| `public/index.html` | `#themeToggleBtn` | 切换按钮 HTML |
| `public/app.js` | `initTheme()` / `applyTheme()` / `toggleTheme()` | 加载、应用、切换与持久化 |

## 已知问题

- [ ] `public/modules/stats.js` tokenChart 网格线、文字色硬编码，不随主题切换
- [x] modelPieChart 分割线已适配主题（亮色 `#ffffff` / 暗色 `#0d1117`），切换时自动重绘
- [ ] `public/modules/timeline.js` 热力图格子颜色硬编码
- [ ] 浅色覆盖部分为硬编码值，建议引入更多语义化变量以降低维护成本

## 关联文档

- [技术架构](architecture.md) · [对话详情](conversation-detail.md) · [会话管理](session-management.md) · [统计面板](stats.md) · [时间线热力图](timeline.md)
