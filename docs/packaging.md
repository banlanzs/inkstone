# 构建指导（Build Guide）

本文档覆盖 Inkstone 的三种发布形态的完整构建流程、环境准备、产物验证与常见问题。

## 三种发布形态

| 形态 | 产物 | 是否需 Node 运行时 | 构建方式 |
|------|------|-------------------|----------|
| npm 包 | 发布到 npm，全局安装后提供 `inkstone` 命令 | 需 Node 18+ | 零构建（`npm publish`） |
| 可执行文件 | `dist/inkstone-win.exe`（等） | **不需要**（pkg 内置 Node 18 运行时） | `npm run build` / `build:*` |
| 便携版 | `dist/inkstone-portable/` | 需 Node 18+ | `npm run build:portable` |

> `dist/` 与 `vendor/` 均被 `.gitignore` 忽略，构建产物不入库。

## 环境准备

- **Node.js 18+**（`package.json` engines 要求）。开发机使用 Node 20/22 亦可，见下文 [better-sqlite3 ABI 机制](#better-sqlite3-abi-机制)。
- **Windows 可执行文件构建**需要 **VS Build Tools**（MSVC C++ 工具链 + Python），供 `node-gyp` 编译原生模块。
- **首次 pkg 打包需联网**：pkg 会从 GitHub 下载 Node 18 的 base binary 并缓存到 `~/.pkg-cache`；缓存就绪后即可离线构建（见 [pkg 缓存与离线构建](#pkg-缓存与离线构建)）。
- 全部依赖：`npm install`（含 devDependencies：`@vercel/ncc`、`@yao-pkg/pkg`）。

## 构建流程

### A. npm 包（零构建，直接发布）

```bash
npm install
npm run test   # 如有测试先跑
npm publish    # 发布到 npm（files 白名单：bin/、public/、server.js、LICENSE、README.md）
npm install -g inkstone   # 用户全局安装后可直接运行 inkstone 命令
```

### B. Windows 可执行文件（推荐流程）

```bash
# 1. 安装依赖
npm install

# 2. 编译 Node 18 ABI 的 better-sqlite3 原生模块（一次性）
npm run vendor:native

# 3. 打包（自动换入/恢复 ABI 模块）
npm run build:win        # 等同 npm run build
```

产物：`dist/inkstone-win.exe`（约 66 MB，内置 Node 18 运行时，双击即用，无需安装 Node）。

### C. 便携版

```bash
npm run build:portable
```

流程：`@vercel/ncc` 将 `server.js` 及依赖打包为单文件 → 复制前端静态资源 → 生成启动脚本 → 输出 `dist/inkstone-portable/`（约 1.3 MB）。

```bash
# 打成 zip（Windows PowerShell）
Compress-Archive -Path dist/inkstone-portable -DestinationPath dist/inkstone-portable.zip
```

使用方式：Windows 双击 `start.bat`；macOS / Linux 执行 `./start.sh`，然后浏览器访问 http://localhost:3456。

### D. 其他平台（macOS / Linux / 全平台）

| 命令 | 目标 | 产物 |
|------|------|------|
| `npm run build:mac` | node18-macos-arm64 + x64 | `dist/inkstone-mac*`（pkg 自动附加平台后缀） |
| `npm run build:linux` | node18-linux-x64 | `dist/inkstone-linux` |
| `npm run build:all` | 上述全部 | `dist/inkstone*` 全平台产物 |

> ⚠️ `build:mac` / `build:linux` / `build:all` **不会自动换 ABI 模块**。需自行确保 `node_modules` 中已是 Node 18 ABI（v108）的 `better_sqlite3.node`，否则产物运行时会崩溃。建议在对应平台各自执行 `npm run vendor:native`（按平台产物命名，见 `vendor/` 目录约定）。

## 构建脚本详解

| 脚本 | 作用 |
|------|------|
| `scripts/vendor-native.js` | 用 node-gyp 编译 Node 18.20.8 ABI（v108）的 better-sqlite3，输出 `vendor/better_sqlite3-node18-win-x64.node`；编译前后自动备份/恢复开发环境的原生模块 |
| `scripts/build-win.js` | 备份 `node_modules` 中当前 ABI 模块 → 换入 vendor 的 Node 18 模块 → `npx pkg . --targets node18-win-x64` → **finally 无条件恢复**开发环境模块 |
| `scripts/build-portable.js` | 清理并重建 `dist/inkstone-portable/`，复制 ncc 产物，生成 `start.bat` / `start.sh` / `README.md` |

## better-sqlite3 ABI 机制

better-sqlite3 是**原生模块**，其二进制与 Node 运行时 ABI 严格绑定（`NODE_MODULE_VERSION`）：

| Node 版本 | ABI 版本 |
|-----------|----------|
| Node 18 | v108 |
| Node 22 | v127 |

pkg 打包内置 **Node 18.20.8** 运行时，因此产物内必须携带 v108 模块；而开发机 `npm install` 装的是当前 Node 版本（如 Node 22 → v127）的模块。两者不匹配会在运行时直接崩溃（`NODE_MODULE_VERSION mismatch`）。

解决流程：

1. `npm run vendor:native` 用 `npx node-gyp rebuild --target=18.20.8` 编译出 v108 模块（node-gyp 自动从 nodejs.org 下载 Node 18 headers，**无需安装 Node 18**）；目标版本可用环境变量 `BUILD_NODE18_VERSION` 覆盖。
2. `npm run build:win` 打包前把 v108 模块换入 `node_modules`，打包完成后**无论成败**都恢复开发环境模块。

## pkg 缓存与离线构建

- 首次执行 pkg 会从 GitHub 下载目标平台的 Node 18 base binary，缓存在 `~/.pkg-cache`（可用环境变量 `PKG_CACHE_PATH` 自定义路径）。
- 缓存就绪后构建完全离线；团队内可通过共享缓存目录避免重复下载。

## 产物验证

以 Windows 可执行文件为例：

```bash
dist\inkstone-win.exe
```

1. **启动日志**：控制台应打印 `Inkstone running at http://localhost:3456`，并逐行列出检测到的数据源目录（`Reading Claude/Codex/OpenCode/Reasonix/Pi data from: ...`；缺失的数据源不打印，属正常）。
2. **浏览器访问** http://localhost:3456 —— 注意端口固定为 3456（`server.js` 硬编码，`inkstone --port` 对打包产物不生效）。
3. **功能抽查**：左侧出现各数据源项目分组；打开一个会话可渲染消息 / thinking / tool 块；搜索、统计、时间线、Prompt Library 可用。
4. **便携版**：确认本机 Node ≥ 18 后运行 `start.bat`（Windows）或 `./start.sh`（Unix）；若系统提示缺少 Node，安装 Node 18+ 即可。

## 常见问题（FAQ）

| 现象 | 原因与处理 |
|------|-----------|
| `Error: listen EADDRINUSE :::3456` | 端口被占用（已有 inkstone 或其他服务）。找到占用进程后停止，或改完 `server.js` 中的 `PORT` 常量重新构建。 |
| pkg 下载 base binary 失败 / 超时 | 首次构建需联网访问 GitHub。检查网络/代理后重试；或从 CI 环境拷贝 `~/.pkg-cache` 到本机实现离线构建。 |
| `node-gyp rebuild` 失败（`MSB8020` / 找不到编译器） | Windows 缺少 VS Build Tools（MSVC C++ 工作负载）。安装后重开终端重试；macOS 需 Xcode Command Line Tools。 |
| 产物运行即崩溃，报 `NODE_MODULE_VERSION` / `was compiled against a different Node.js version` | ABI 不匹配。确认用的是 `build:win`（自动换 ABI），且 `vendor/better_sqlite3-node18-win-x64.node` 已生成；`build:mac/linux/all` 需手动保证 v108 模块就位。 |
| 可执行文件被杀毒软件拦截 | pkg 单文件二进制常见误报。添加信任或改用便携版 / npm 安装。 |
| `EBUSY: resource busy or locked`（重建便携版时） | `dist/ncc/build/Release/better_sqlite3.node` 被**运行中的便携版实例**（`node index.js`，常驻 3456 端口）锁定。先停止该实例再重建（`Ctrl+C` 或任务管理器结束对应 node 进程）。 |
| 便携版 `node: command not found` | 便携版不含运行时，需系统安装 Node 18+。 |
| 安装时 `npm warn allow-scripts` 提示 better-sqlite3 未覆盖 | 用户本地 npm 安全白名单（`allow-scripts`）拦截了 better-sqlite3 的 install 脚本。执行 `npm config set allow-scripts=better-sqlite3 --location=user` 后重装；若忽略，OpenCode 数据源不可用（`server.js` 已做降级处理，不影响其他数据源）。该警告是用户环境配置，无法通过项目源码消除；`prebuild-install` 弃用警告同理（better-sqlite3 13.x 已移除但仍要求 Node 22+，本项目暂不升级）。 |

## 限制

- **交叉编译限制**：better-sqlite3 按平台编译，macOS / Linux 产物需在对应平台执行 `vendor:native` + 构建，或使用能产出对应 ABI 模块的 CI。
- **端口固定 3456**：`server.js` 硬编码端口（`inkstone --port` 仅对 npm 安装方式下的 `bin/cli.js` 传参，而 `server.js` 不读取 `PORT` 环境变量，实际不生效）。
- **单端口单实例**：同一时刻一个数据目录只能由一个服务实例监听 3456；多开需修改端口后重建。
