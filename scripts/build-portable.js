#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const DIST_DIR = path.join(__dirname, '..', 'dist');
const PORTABLE_DIR = path.join(DIST_DIR, 'cli-history-hub-portable');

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

// 2. Create start scripts
console.log('  Creating start scripts...');

// Windows
fs.writeFileSync(path.join(PORTABLE_DIR, 'start.bat'), `@echo off
title CLI History Hub
echo Starting CLI History Hub...
echo Open http://localhost:3456 in your browser
echo Press Ctrl+C to stop
node index.js
`);

// Unix
fs.writeFileSync(path.join(PORTABLE_DIR, 'start.sh'), `#!/bin/bash
echo "Starting CLI History Hub..."
echo "Open http://localhost:3456 in your browser"
echo "Press Ctrl+C to stop"
node index.js
`);
fs.chmodSync(path.join(PORTABLE_DIR, 'start.sh'), '755');

// 3. Create README
fs.writeFileSync(path.join(PORTABLE_DIR, 'README.md'), `# CLI History Hub - Portable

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
- OpenCode: ~/.local/share/opencode/opencode.db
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
console.log(`  Compress-Archive -Path "${PORTABLE_DIR}" -DestinationPath "${path.join(DIST_DIR, 'cli-history-hub-portable.zip')}"`);
