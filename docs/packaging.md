# 打包说明

## npm 安装 / 发布

```bash
npm install -g inkstone   # 用户全局安装
npm publish               # 发布到 npm
```

全局安装后可直接运行 `inkstone` 命令（入口 `bin/cli.js`）。

## 可执行文件打包（pkg）

使用 `@yao-pkg/pkg` 将应用打包为免安装的可执行文件，内置 Node 18 运行时：

| 命令 | 产物 |
|------|------|
| `npm run build:win`（或 `npm run build`） | `dist/inkstone-win.exe` |
| `npm run build:mac` | `dist/inkstone-mac`（arm64 + x64） |
| `npm run build:linux` | `dist/inkstone-linux`（x64） |
| `npm run build:all` | 上述全部平台 |

### better-sqlite3 原生模块处理

better-sqlite3 是原生模块，ABI 必须与 pkg 内置的 Node 18 运行时匹配（v108）。开发机若为更高 Node 版本，需要按以下流程处理：

1. `npm run vendor:native` — 用 node-gyp 编译 Node 18.20.8 ABI 的模块，输出到 `vendor/better_sqlite3-node18-win-x64.node`（需 VS Build Tools；node-gyp 自动从 nodejs.org 下载 Node 18 headers，无需安装 Node 18）。
2. `build-win.js` 打包前自动将 vendor 中的 Node 18 ABI 模块换入 `node_modules`，打包完成后无论成败都会恢复开发环境。

> 若直接使用 `build:mac` / `build:linux` / `build:all`，需自行确保 `node_modules` 中已是 Node 18 ABI 的模块。

### pkg 缓存与离线构建

首次执行 pkg 打包会从 GitHub 下载 Node 18 的 base binary，并缓存在本机（`~/.pkg-cache`）。缓存就绪后即可离线构建，无需联网。

## 便携版（portable）

```bash
npm run build:portable
```

流程：`@vercel/ncc` 将 `server.js` 及依赖打包为单文件，再复制前端静态文件并生成启动脚本，输出 `dist/inkstone-portable/`（约 1.3 MB，可用 `Compress-Archive` 打成 zip）。

使用方式：
- Windows：双击 `start.bat`
- macOS / Linux：`./start.sh`
- 浏览器打开 http://localhost:3456

前提：系统已安装 Node.js 18+（便携版不含运行时）。
