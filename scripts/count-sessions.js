#!/usr/bin/env node

/**
 * 会话数量对比脚本
 * 对比原始数据源和 API 返回的会话数量
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const CODEX_DIR = path.join(os.homedir(), '.codex');
const CODEX_SESSIONS_DIR = path.join(CODEX_DIR, 'sessions');
const OPENCODE_DB_PATH = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');

const API_BASE = 'http://localhost:3456';

// 获取 API 返回的会话数量
async function getApiCounts() {
  return new Promise((resolve, reject) => {
    http.get(`${API_BASE}/api/projects`, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const projects = JSON.parse(data);
          const counts = { claude: 0, codex: 0, opencode: 0, total: 0 };
          for (const p of projects) {
            if (p.source === 'claude') counts.claude += p.sessionCount;
            else if (p.source === 'codex') counts.codex += p.sessionCount;
            else if (p.source === 'opencode') counts.opencode += p.sessionCount;
            counts.total += p.sessionCount;
          }
          resolve(counts);
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
}

async function main() {
  console.log('=== 会话数量统计 ===\n');

  // 1. Claude Code 会话
  console.log('【Claude Code】');
  let claudeTotal = 0;
  let claudeProjects = 0;
  try {
    const projectDirs = fs.readdirSync(PROJECTS_DIR).filter(d => {
      const fullPath = path.join(PROJECTS_DIR, d);
      return fs.statSync(fullPath).isDirectory();
    });
    
    for (const dir of projectDirs) {
      const dirPath = path.join(PROJECTS_DIR, dir);
      const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
      if (files.length > 0) {
        claudeProjects++;
        claudeTotal += files.length;
      }
    }
    console.log(`  ${claudeProjects} 个项目, ${claudeTotal} 个会话`);
  } catch (err) {
    console.log(`  错误: ${err.message}`);
  }

  // 2. Codex 会话
  console.log('\n【Codex CLI】');
  let codexTotal = 0;
  try {
    function findJsonlFiles(dir) {
      let results = [];
      try {
        const items = fs.readdirSync(dir);
        for (const item of items) {
          const fullPath = path.join(dir, item);
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            results = results.concat(findJsonlFiles(fullPath));
          } else if (item.endsWith('.jsonl')) {
            results.push(fullPath);
          }
        }
      } catch { /* ignore */ }
      return results;
    }
    
    const codexFiles = findJsonlFiles(CODEX_SESSIONS_DIR);
    codexTotal = codexFiles.length;
    console.log(`  ${codexTotal} 个会话`);
  } catch (err) {
    console.log(`  错误: ${err.message}`);
  }

  // 3. OpenCode 会话
  console.log('\n【OpenCode】');
  let opencodeTotal = 0;
  try {
    if (fs.existsSync(OPENCODE_DB_PATH)) {
      const Database = require('better-sqlite3');
      const db = new Database(OPENCODE_DB_PATH, { readonly: true });
      const result = db.prepare('SELECT COUNT(*) as count FROM session WHERE time_archived IS NULL').get();
      opencodeTotal = result.count;
      console.log(`  ${opencodeTotal} 个会话`);
      db.close();
    } else {
      console.log('  数据库不存在');
    }
  } catch (err) {
    console.log(`  错误: ${err.message}`);
  }

  const rawTotal = claudeTotal + codexTotal + opencodeTotal;

  // 4. API 返回数量
  console.log('\n=== API 返回统计 ===');
  try {
    const apiCounts = await getApiCounts();
    console.log(`  Claude Code: ${apiCounts.claude}`);
    console.log(`  Codex CLI: ${apiCounts.codex}`);
    console.log(`  OpenCode: ${apiCounts.opencode}`);
    console.log(`  总计: ${apiCounts.total}`);

    // 5. 对比
    console.log('\n=== 对比结果 ===');
    const diffClaude = claudeTotal - apiCounts.claude;
    const diffCodex = codexTotal - apiCounts.codex;
    const diffOpenCode = opencodeTotal - apiCounts.opencode;
    const diffTotal = rawTotal - apiCounts.total;

    console.log(`  Claude Code: ${claudeTotal} vs ${apiCounts.claude} (${diffClaude === 0 ? '✓ 一致' : `差 ${diffClaude}`})`);
    console.log(`  Codex CLI: ${codexTotal} vs ${apiCounts.codex} (${diffCodex === 0 ? '✓ 一致' : `差 ${diffCodex}`})`);
    console.log(`  OpenCode: ${opencodeTotal} vs ${apiCounts.opencode} (${diffOpenCode === 0 ? '✓ 一致' : `差 ${diffOpenCode}`})`);
    console.log(`  总计: ${rawTotal} vs ${apiCounts.total} (${diffTotal === 0 ? '✓ 一致' : `差 ${diffTotal}`})`);
  } catch (err) {
    console.log(`  无法连接 API: ${err.message}`);
    console.log('  请先启动服务: node server.js');
    
    console.log('\n=== 原始数据汇总 ===');
    console.log(`  Claude Code: ${claudeTotal}`);
    console.log(`  Codex CLI: ${codexTotal}`);
    console.log(`  OpenCode: ${opencodeTotal}`);
    console.log(`  总计: ${rawTotal}`);
  }
}

main();
