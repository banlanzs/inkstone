#!/usr/bin/env node

/**
 * 构建 Windows 可执行文件（dist/cli-history-hub-win.exe）。
 *
 * 背景：pkg 打包使用内置的 Node 18 运行时，而 better-sqlite3 是原生模块，
 * 其 ABI 必须与运行时匹配。本机开发环境是 Node 22（node_modules 里的
 * better_sqlite3.node 是 v127 ABI），因此打包前必须临时换成 Node 18 ABI
 * （v108，来自 vendor/better_sqlite3-node18-win-x64.node），打完再恢复。
 *
 * 用法：
 *   npm run build          # 等同 build:win
 *   npm run build:win
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const root = path.join(__dirname, '..');
const nodePath = path.join(root, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
const vendorPath = path.join(root, 'vendor', 'better_sqlite3-node18-win-x64.node');
const backupPath = nodePath + '.dev-bak';
const outPath = path.join(root, 'dist', 'cli-history-hub-win.exe');

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

if (!fs.existsSync(vendorPath)) {
  fail(
    '缺少 Node 18 ABI 的 better-sqlite3 原生模块：\n' +
    '  ' + vendorPath + '\n' +
    '请先运行 `npm run vendor:native` 生成它（需要 VS Build Tools，会自动从 nodejs.org 下载 Node 18 headers）。'
  );
}
if (!fs.existsSync(nodePath)) {
  fail('未找到 node_modules/better-sqlite3/build/Release/better_sqlite3.node，请先 `npm install`。');
}

// 1. 备份当前（Node 22 ABI）原生模块
fs.copyFileSync(nodePath, backupPath);

// 2. 换入 Node 18 ABI 版本
fs.copyFileSync(vendorPath, nodePath);

try {
  console.log('[build-win] 打包 pkg（node18-win-x64）...');
  execSync(
    'npx pkg . --targets node18-win-x64 --output "' + outPath + '"',
    { stdio: 'inherit', cwd: root }
  );
  console.log('[build-win] 完成：' + path.relative(root, outPath));
} catch (err) {
  console.error('[build-win] pkg 失败：' + err.message);
  process.exitCode = 1;
} finally {
  // 3. 无论成败都恢复开发环境
  fs.copyFileSync(backupPath, nodePath);
  fs.unlinkSync(backupPath);
  console.log('[build-win] 已恢复 node_modules 的 Node 22 原生模块。');
}
