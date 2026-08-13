# Changelog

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
