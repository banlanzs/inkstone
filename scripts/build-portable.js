#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const DIST_DIR = path.join(__dirname, '..', 'dist');
const PORTABLE_DIR = path.join(DIST_DIR, 'inkstone-portable');

// Clean and create output directory
if (fs.existsSync(PORTABLE_DIR)) {
  try {
    fs.rmSync(PORTABLE_DIR, { recursive: true });
  } catch (err) {
    console.log('  Warning: Could not remove old directory, will overwrite files...');
  }
}
fs.mkdirSync(PORTABLE_DIR, { recursive: true });

console.log('Building portable package...');

// 1. Copy ncc output
console.log('  Copying bundled files...');
fs.cpSync(path.join(DIST_DIR, 'ncc'), PORTABLE_DIR, { recursive: true });

// 1b. Always copy the static frontend from source afterwards.
// ncc 的构建缓存可能恢复旧的 public/ 资源（例如仅修改 style.css 时），
// 这里用源码目录做最终覆盖，保证 portable 包里的静态文件永远与源码一致。
console.log('  Copying fresh public/ assets from source...');
fs.cpSync(path.join(__dirname, '..', 'public'), path.join(PORTABLE_DIR, 'public'), { recursive: true });

// 2. Create start scripts
console.log('  Creating start scripts...');

// Windows
fs.writeFileSync(path.join(PORTABLE_DIR, 'start.bat'), `@echo off
title Inkstone
echo Starting Inkstone...
echo Open http://localhost:3456 in your browser
echo Press Ctrl+C to stop
node index.js
`);

// Unix
fs.writeFileSync(path.join(PORTABLE_DIR, 'start.sh'), `#!/bin/bash
echo "Starting Inkstone..."
echo "Open http://localhost:3456 in your browser"
echo "Press Ctrl+C to stop"
node index.js
`);
fs.chmodSync(path.join(PORTABLE_DIR, 'start.sh'), '755');

// 3. Create README
fs.writeFileSync(path.join(PORTABLE_DIR, 'README.md'), `# Inkstone - Portable

## Quick Start

### Windows
Double-click \`start.bat\`

### macOS / Linux
\`\`\`
./start.sh
\`\`\`

Then open http://localhost:3456 in your browser.

## Requirements

- Node.js 18+ must be installed on the system

## Supported Data Sources

- Claude Code: ~/.claude/projects/
- Codex CLI: ~/.codex/sessions/
- OpenCode CLI: ~/.local/share/opencode/opencode.db (SQLite)
- Reasonix (Go v1.8.1+): %APPDATA%\\reasonix / ~/.reasonix
- Oh My PI (omp): ~/.omp/agent/sessions/
- Pi (pi coding agent): ~/.pi/agent/sessions/
`);

// 4. Calculate size
function getFolderSize(dir) {
  let size = 0;
  const files = fs.readdirSync(dir);
  for (const file of files) {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      size += getFolderSize(filePath);
    } else {
      size += stat.size;
    }
  }
  return size;
}

const size = getFolderSize(PORTABLE_DIR);
const sizeMB = (size / 1024 / 1024).toFixed(2);

console.log(`\nDone! Portable package created at:`);
console.log(`  ${PORTABLE_DIR}`);
console.log(`  Size: ${sizeMB} MB`);
console.log(`\nTo create a zip archive, run:`);
console.log(`  Compress-Archive -Path "${PORTABLE_DIR}" -DestinationPath "${path.join(DIST_DIR, 'inkstone-portable.zip')}"`);
