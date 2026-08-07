#!/usr/bin/env node

/**
 * 生成 Node 18 ABI（v108）的 better-sqlite3 原生模块，保存到
 * vendor/better_sqlite3-node18-win-x64.node，供 npm run build 打包时使用。
 *
 * 需要本机安装 VS Build Tools（MSVC C++ 工具链）；node-gyp 会自动从
 * nodejs.org 下载 Node 18.20.8 的 headers（无需安装 Node 18）。
 *
 * 用法：npm run vendor:native
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const os = require('os');

const root = path.join(__dirname, '..');
const pkgDir = path.join(root, 'node_modules', 'better-sqlite3');
const nodePath = path.join(pkgDir, 'build', 'Release', 'better_sqlite3.node');
const vendorPath = path.join(root, 'vendor', 'better_sqlite3-node18-win-x64.node');
const backupPath = path.join(os.tmpdir(), 'bs3-node22-backup-' + Date.now() + '.node');
const NODE18_VERSION = process.env.BUILD_NODE18_VERSION || '18.20.8';

if (!fs.existsSync(nodePath)) {
  console.error('未找到 ' + nodePath + '，请先 `npm install`。');
  process.exit(1);
}

// 1. 备份当前（Node 22 ABI）原生模块到系统临时目录（node-gyp clean 会清空 build/Release）
fs.copyFileSync(nodePath, backupPath);

try {
  // 2. 编译 Node 18 ABI 版本（rebuild 会先 clean build 目录）
  console.log('[vendor:native] 编译 better-sqlite3（target=node ' + NODE18_VERSION + '）...');
  execSync('npx --yes node-gyp rebuild --target=' + NODE18_VERSION, {
    stdio: 'inherit',
    cwd: pkgDir,
  });

  // 3. 保存产物
  if (!fs.existsSync(nodePath)) {
    throw new Error('编译结束但未找到 better_sqlite3.node');
  }
  fs.mkdirSync(path.dirname(vendorPath), { recursive: true });
  fs.copyFileSync(nodePath, vendorPath);
  console.log('[vendor:native] 已生成 ' + path.relative(root, vendorPath));
} finally {
  // 4. 恢复开发环境（Node 22 ABI）
  fs.copyFileSync(backupPath, nodePath);
  fs.unlinkSync(backupPath);
  console.log('[vendor:native] 已恢复 node_modules 的 Node 22 原生模块。');
}
