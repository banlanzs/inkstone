# Changelog

## Unreleased

### Added
- 新增 WorkBuddy 数据源：加载、显示、管理 `~/.workbuddy/projects/` 下的会话历史（项目分组、统一列表、对话详情、搜索、统计、时间线、Prompt Library、导出、重命名/标签/收藏/软删除）
- 实现 WorkBuddy JSONL 会话格式解析：按 `providerData.messageId` 归并同一 step 的 reasoning / assistant message / function_call 为一条 assistant turn、`<user_query>` 提纯与注入标签清理、`ai-title` 标题提取、`function_call_result` → tool 消息、usage 聚合（inputTokens / outputTokens / cached_tokens）
- 新增 WorkBuddy 积分消耗统计：累加全部步骤的 `providerData.rawUsage.credit`，在每条 assistant/tool step 的消息徽标展示对应 `usage.credits`，并在会话详情和 `/api/stats` 的每日、项目、模型、Agent 维度返回 `credits`，统计页仅在存在积分时展示积分卡片和列
- 新增 [WorkBuddy 集成文档](docs/workbuddy-integration.md)；README 数据源表格与功能清单更新为九数据源

### Fixed
- 积分累计统一四舍五入到两位小数，避免 `0.1 + 0.2` 等浮点尾差进入 API 和页面展示

## [v0.0.7](https://github.com/banlanzs/inkstone/releases/tag/v0.0.7) - 2026-08-19

### Added
- 会话详情页 `chat-meta-bar` 显示本次会话 token 消耗，包含 Input / Output / Cache read / Cache write，覆盖 Claude Code、Codex、OpenCode、omp、pi、dsh 数据源

## [v0.0.6](https://github.com/banlanzs/inkstone/releases/tag/v0.0.6) - 2026-08-19

### Added
- WSL 支持扩展到全部数据源：自动枚举 `\wsl.localhost` 下所有发行版及 `/home/*`、`/root` 用户目录，动态加载各发行版内的 Claude Code / Codex / OpenCode / Reasonix / OMP / Pi / dsh 会话（含列表、详情、搜索、统计、时间线、标签、导出与 sidecar 管理），不再硬编码发行版
- OpenCode WSL 数据库通过本地影子副本只读打开，规避 9P UNC 上的 SQLITE_BUSY
- WSL 项目 ID 与项目名称统一带 `wsl:<发行版>` 标记（包括 Windows 宿主侧指向 `\wsl.localhost` 的项目），会话卡片显示 WSL 徽标，与 Windows 本地项目明确区分

## [v0.0.5](https://github.com/banlanzs/inkstone/releases/tag/v0.0.5) - 2026-08-13

### Added
- 新增 DeepSeek Harness (dsh) 数据源：加载、显示、管理 `~/.dsh/sessions/` 下的 zstd 压缩会话历史（项目分组、统一列表、对话详情、搜索、统计、标签、导出、重命名/标签/收藏/软删除、终端恢复）
- 实现 dsh 会话格式解析：Zstandard 多帧容器同步解码（需 Node ≥ 22.2）、事件流标准化、系统注入消息过滤、`session/title` 标题与 `request/header` 模型提取、usage 聚合
- 新增 [DSH 集成文档](docs/dsh-integration.md)；README 数据源表格与功能清单更新为七数据源

## [v0.0.4](https://github.com/banlanzs/inkstone/releases/tag/v0.0.4) - 2026-08-13

### Added
- 新增 pi coding agent 数据源：加载、显示、管理 `~/.pi/agent/sessions/` 下的会话历史（项目分组、统一列表、对话详情、搜索、统计、时间线、Prompt Library、导出、重命名/标签/收藏/软删除、终端恢复 `pi --session <id>`）
- 新增 [Pi 集成文档](docs/pi-integration.md)；README 数据源表格与功能清单更新为六数据源
- 重写[构建指导文档](docs/packaging.md)：三种发布形态、pkg / 便携版构建流程、better-sqlite3 ABI 处理、产物验证与 FAQ
- 便携版产物内嵌 README 的数据源列表同步为六数据源

## [v0.0.2](https://github.com/banlanzs/inkstone/releases/tag/v0.0.2) - 2026-08-08

### Fixed
- 修复 Codex 会话历史加载显示：支持现代 `response_item` 格式，纠正 session ID 提取、归档会话扫描、子代理会话过滤与 reasoning 渲染

### Changed
- 发布配置：设置 `@banlan/inkstone` 为 public 可访问
- 工程规范：项目范围统一 LF 行结束符
