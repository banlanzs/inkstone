# 打包说明

## npm 包发布

```bash
npm publish
```

用户安装：`npm install -g cli-history-hub`

## 便携包打包

```bash
npm run build:portable
```

输出：`dist/cli-history-hub-portable.zip`（约 1.3 MB）

使用方式：
- Windows：双击 `start.bat`
- macOS/Linux：`./start.sh`
- 浏览器打开 http://localhost:3456

前提：系统已安装 Node.js 18+

## 打包原理

1. 使用 `@vercel/ncc` 将 server.js + 依赖打包成单文件
2. better-sqlite3 原生模块自动包含
3. 前端静态文件原样复制
4. 生成启动脚本
