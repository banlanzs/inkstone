const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, exec, execSync } = require('child_process');

const app = express();
const PORT = 3456;
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const CODEX_DIR = path.join(os.homedir(), '.codex');
const CODEX_SESSIONS_DIR = path.join(CODEX_DIR, 'sessions');
const CODEX_INDEX_PATH = path.join(CODEX_DIR, 'session_index.jsonl');
const GEMINI_DIR = path.join(os.homedir(), '.gemini');
const GEMINI_TMP_DIR = path.join(GEMINI_DIR, 'tmp');
const GEMINI_PROJECTS_PATH = path.join(GEMINI_DIR, 'projects.json');
const OPENCODE_DB_PATH = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
const OPENCODE_SESSION_META_DIR = path.join(os.homedir(), '.local', 'share', 'opencode', 'storage', 'session-meta');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// In-memory cache: keyed by absolute file path, stores { mtime, data }
// ---------------------------------------------------------------------------
const sessionCache = new Map();

// ---------------------------------------------------------------------------
// XML tag stripping for user messages
// ---------------------------------------------------------------------------
const XML_STRIP_TAGS = [
  'local-command-caveat',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'system-reminder',
];

function stripXmlTags(text) {
  if (typeof text !== 'string') return '';
  let cleaned = text;
  for (const tag of XML_STRIP_TAGS) {
    cleaned = cleaned.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'g'), '');
  }
  return cleaned.trim();
}

// ---------------------------------------------------------------------------
// Detect internal Claude Code sessions (warmup, summary generation)
// ---------------------------------------------------------------------------
function isInternalFirstPrompt(text) {
  if (!text) return false;
  const t = text.trim();
  if (t.toLowerCase() === 'warmup') return true;
  if (t.startsWith('Context: This summary will be shown in a list')) return true;
  return false;
}

/**
 * 从 JSONL 内容中提取第一条用户消息，检测是否为内部会话。
 * @param {string} content - JSONL 文件的完整文本内容
 * @returns {boolean} true 表示是内部会话，应被过滤
 */
function checkInternalContent(content) {
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type === 'user' && obj.message && !obj.isMeta) {
      const c = obj.message.content;
      let text = '';
      if (typeof c === 'string') text = c;
      else if (Array.isArray(c)) text = c.filter(b => b.type === 'text').map(b => b.text).join('\n');
      return isInternalFirstPrompt(text);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Read sidecar meta file for a session
// ---------------------------------------------------------------------------
function readSidecarMeta(projectDir, sessionId) {
  const metaPath = path.join(projectDir, 'session-meta', `${sessionId}.json`);
  try {
    if (fs.existsSync(metaPath)) {
      return JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    }
  } catch { /* ignore */ }
  return {};
}

// ---------------------------------------------------------------------------
// Write sidecar meta file for a session
// ---------------------------------------------------------------------------
function writeSidecarMeta(projectDir, sessionId, meta) {
  const metaDir = path.join(projectDir, 'session-meta');
  if (!fs.existsSync(metaDir)) {
    fs.mkdirSync(metaDir, { recursive: true });
  }
  const metaPath = path.join(metaDir, `${sessionId}.json`);
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
}

// ---------------------------------------------------------------------------
// Extract session metadata from a .jsonl file (with caching by mtime)
// ---------------------------------------------------------------------------
function extractSessionMeta(filePath, sessionId, projectDir) {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split(/\r?\n/);

    let firstPrompt = null;
    let customNameFromJsonl = null;
    let created = null;
    let modified = null;
    let gitBranch = null;
    let projectPath = null;
    let messageCount = 0;
    let lastMsgType = null; // track previous message type for merging consecutive assistant turns

    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }

      // Track timestamps
      if (obj.timestamp) {
        const ts = obj.timestamp;
        if (!created || ts < created) created = ts;
        if (!modified || ts > modified) modified = ts;
      }

      // Extract git branch and project path
      if (!gitBranch && obj.gitBranch) gitBranch = obj.gitBranch;
      if (!projectPath && obj.cwd) projectPath = obj.cwd;

      // Extract session rename from system messages
      if (obj.type === 'system' && obj.subtype === 'local_command' &&
          typeof obj.content === 'string' && obj.content.includes('Session renamed to:')) {
        const match = obj.content.match(/Session renamed to:\s*(.+?)(?:<|$)/);
        if (match) customNameFromJsonl = match[1].trim();
      }

      // Extract first user prompt
      if (obj.type === 'user' && obj.message && !obj.isMeta && !firstPrompt) {
        const c = obj.message.content;
        if (typeof c === 'string') {
          const cleaned = stripXmlTags(c);
          if (cleaned) firstPrompt = cleaned;
        } else if (Array.isArray(c)) {
          const text = stripXmlTags(
            c.filter(b => b.type === 'text').map(b => b.text).join('\n')
          );
          if (text) firstPrompt = text;
        }
      }

      // Count user and assistant messages (merging consecutive assistant turns
      // to match parseSessionMessages() behavior)
      if (obj.type === 'user' && obj.message && !obj.isMeta) {
        messageCount++;
        lastMsgType = 'user';
      } else if (obj.type === 'assistant' && obj.message) {
        if (lastMsgType !== 'assistant') {
          messageCount++;
        }
        lastMsgType = 'assistant';
      }
    }

    // Read sidecar meta for custom name, tags, favorite
    const sidecar = readSidecarMeta(projectDir, sessionId);
    const customName = sidecar.customName || customNameFromJsonl || null;
    const tags = sidecar.tags || [];
    const isFavorite = sidecar.isFavorite || false;
    const isDeleted = sidecar.isDeleted || false;
    const isInternal = isInternalFirstPrompt(firstPrompt);

    return {
      sessionId,
      firstPrompt: firstPrompt || 'No prompt',
      customName,
      displayName: customName || (firstPrompt ? firstPrompt.substring(0, 100) : 'Untitled'),
      messageCount,
      created,
      modified,
      gitBranch,
      projectPath,
      tags,
      isFavorite,
      isDeleted,
      isInternal,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Scan all sessions for a project directory (with caching)
// ---------------------------------------------------------------------------
function scanProjectSessions(projectDir) {
  let files;
  try {
    files = fs.readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
  } catch {
    return [];
  }

  const sessions = [];
  for (const file of files) {
    const sessionId = file.replace('.jsonl', '');
    const filePath = path.join(projectDir, file);
    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }

    const cacheKey = filePath;
    const cached = sessionCache.get(cacheKey);

    // Also check sidecar mtime so tag/fav/name changes invalidate
    const sidecarPath = path.join(projectDir, 'session-meta', `${sessionId}.json`);
    let sidecarMtime = 0;
    try { sidecarMtime = fs.statSync(sidecarPath).mtimeMs; } catch { /* no sidecar */ }

    if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime) {
      if (cached.data && cached.data.messageCount > 0 && !cached.data.isDeleted && !cached.data.isInternal) sessions.push(cached.data);
      continue;
    }

    const meta = extractSessionMeta(filePath, sessionId, projectDir);
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, sidecarMtime, data: meta });
    if (meta && meta.messageCount > 0 && !meta.isDeleted && !meta.isInternal) {
      sessions.push(meta);
    }
  }

  return sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
}

function shortSessionTitle(sessionId) {
  if (!sessionId) return 'Untitled';
  return sessionId.length > 8 ? sessionId.substring(0, 8) : sessionId;
}

/**
 * Lite scan: readdir + stat + sidecar only. No full JSONL read.
 * Returns same meta shape subset as extractSessionMeta for list mapping.
 */
function scanProjectSessionsLite(projectDir) {
  let files;
  try {
    files = fs.readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
  } catch {
    return [];
  }

  const sessions = [];
  for (const file of files) {
    const sessionId = file.replace(/\.jsonl$/, '');
    const filePath = path.join(projectDir, file);
    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }

    const cacheKey = filePath;
    const sidecarPath = path.join(projectDir, 'session-meta', `${sessionId}.json`);
    let sidecarMtime = 0;
    try { sidecarMtime = fs.statSync(sidecarPath).mtimeMs; } catch { /* no sidecar */ }

    const cached = sessionCache.get(cacheKey);
    if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime && cached.data) {
      const d = cached.data;
      if (d.messageCount > 0 && !d.isDeleted && !d.isInternal) {
        sessions.push(Object.assign({}, d, { _fromCache: true }));
      }
      continue;
    }

    const sidecar = readSidecarMeta(projectDir, sessionId);
    if (sidecar.isDeleted) continue;

    const customName = sidecar.customName || null;
    const modified = stat.mtime.toISOString();
    let created = null;
    try {
      if (stat.birthtime && !isNaN(stat.birthtime.getTime()) && stat.birthtime.getTime() > 0) {
        created = stat.birthtime.toISOString();
      }
    } catch { /* ignore */ }

    sessions.push({
      sessionId,
      firstPrompt: 'No prompt',
      customName,
      displayName: customName || shortSessionTitle(sessionId),
      messageCount: 0,
      created,
      modified,
      gitBranch: null,
      projectPath: null,
      tags: sidecar.tags || [],
      isFavorite: !!sidecar.isFavorite,
      isDeleted: false,
      isInternal: false,
      _lite: true,
    });
  }

  return sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
}

// ---------------------------------------------------------------------------
// Get real project path by scanning jsonl files for cwd field
// ---------------------------------------------------------------------------
function getProjectPath(projectDir) {
  let files;
  try {
    files = fs.readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
  } catch {
    return null;
  }

  for (const jf of files.slice(0, 5)) {
    try {
      const content = fs.readFileSync(path.join(projectDir, jf), 'utf-8');
      const lines = content.split(/\r?\n/);
      // 遍历所有行查找 cwd，不限制行数
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.cwd) return obj.cwd;
        } catch { /* continue */ }
      }
    } catch { /* continue */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Parse all messages from a jsonl file, merge consecutive assistant turns
// ---------------------------------------------------------------------------
function parseSessionMessages(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/);
  const rawMessages = [];
  let customNameFromJsonl = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    // Extract rename
    if (obj.type === 'system' && obj.subtype === 'local_command' &&
        typeof obj.content === 'string' && obj.content.includes('Session renamed to:')) {
      const match = obj.content.match(/Session renamed to:\s*(.+?)(?:<|$)/);
      if (match) customNameFromJsonl = match[1].trim();
    }

    // User messages (non-meta)
    if (obj.type === 'user' && obj.message && !obj.isMeta) {
      rawMessages.push(formatUserMessage(obj));
    }
    // Assistant messages
    else if (obj.type === 'assistant' && obj.message) {
      rawMessages.push(formatAssistantMessage(obj));
    }
  }

  // Merge consecutive assistant messages into turns
  const merged = [];
  for (const msg of rawMessages) {
    if (msg.type === 'assistant' && merged.length > 0 && merged[merged.length - 1].type === 'assistant') {
      const prev = merged[merged.length - 1];
      // Merge blocks
      prev.blocks = (prev.blocks || []).concat(msg.blocks || []);
      // Use later timestamp
      if (msg.timestamp && (!prev.timestamp || msg.timestamp > prev.timestamp)) {
        prev.timestamp = msg.timestamp;
      }
      // Use later model if present
      if (msg.model) prev.model = msg.model;
      // Aggregate usage
      if (msg.usage) {
        if (!prev.usage) {
          prev.usage = { ...msg.usage };
        } else {
          prev.usage.input_tokens = (prev.usage.input_tokens || 0) + (msg.usage.input_tokens || 0);
          prev.usage.output_tokens = (prev.usage.output_tokens || 0) + (msg.usage.output_tokens || 0);
          prev.usage.cache_creation_input_tokens = (prev.usage.cache_creation_input_tokens || 0) + (msg.usage.cache_creation_input_tokens || 0);
          prev.usage.cache_read_input_tokens = (prev.usage.cache_read_input_tokens || 0) + (msg.usage.cache_read_input_tokens || 0);
        }
      }
      // Merge gitBranch
      if (msg.gitBranch && !prev.gitBranch) prev.gitBranch = msg.gitBranch;
    } else {
      merged.push(msg);
    }
  }

  return { messages: merged, customNameFromJsonl };
}

function formatUserMessage(obj) {
  const msg = {
    type: 'user',
    uuid: obj.uuid,
    timestamp: obj.timestamp,
  };
  const content = obj.message?.content;
  if (typeof content === 'string') {
    msg.text = stripXmlTags(content);
  } else if (Array.isArray(content)) {
    msg.text = stripXmlTags(
      content.filter(c => c.type === 'text').map(c => c.text).join('\n')
    );
  } else {
    msg.text = '';
  }
  return msg;
}

function formatAssistantMessage(obj) {
  const msg = {
    type: 'assistant',
    uuid: obj.uuid,
    timestamp: obj.timestamp,
    model: obj.message?.model || null,
    usage: obj.message?.usage || null,
    gitBranch: obj.gitBranch || null,
    blocks: [],
  };

  const content = obj.message?.content;
  if (Array.isArray(content)) {
    msg.blocks = content.map(block => {
      if (block.type === 'text') {
        return { type: 'text', text: block.text };
      } else if (block.type === 'thinking') {
        return { type: 'thinking', thinking: block.thinking || '' };
      } else if (block.type === 'tool_use') {
        return { type: 'tool_use', name: block.name, input: block.input };
      } else if (block.type === 'tool_result') {
        return { type: 'tool_result', content: block.content };
      }
      return { type: block.type || 'unknown' };
    });
  } else if (typeof content === 'string') {
    msg.blocks = [{ type: 'text', text: content }];
  }

  return msg;
}

// ---------------------------------------------------------------------------
// List all project directories
// ---------------------------------------------------------------------------
function listProjectDirs() {
  try {
    const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
    return entries
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => ({
        dirName: e.name,
        dirPath: path.join(PROJECTS_DIR, e.name),
      }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// List Claude project directories from WSL distributions (30s TTL cache)
// ---------------------------------------------------------------------------
let wslProjectDirsCache = null;
let wslProjectDirsCacheTime = 0;
const WSL_CACHE_TTL = 30000; // 30 seconds

function listWslProjectDirs() {
  const now = Date.now();
  if (wslProjectDirsCache && now - wslProjectDirsCacheTime < WSL_CACHE_TTL) {
    return wslProjectDirsCache;
  }

  const results = [];

  // List WSL distributions using wsl.exe
  let distros = [];
  try {
    const output = execSync('wsl.exe -l -q', { encoding: 'utf-16le', timeout: 5000 });
    // wsl.exe 输出常带 BOM 和散落的 NUL 字符，需先剔除再按行拆分
    const NUL = String.fromCharCode(0);
    distros = output.split(NUL).join('').split(/\r?\n/).map(d => d.trim()).filter(Boolean);
  } catch { /* WSL not available */ }

  for (const distro of distros) {
    const wslBase = `//wsl.localhost/${distro}`;
    const homeDir = path.join(wslBase, 'home');
    try {
      const users = fs.readdirSync(homeDir, { withFileTypes: true })
        .filter(u => u.isDirectory());
      for (const user of users) {
        const projectsDir = path.join(homeDir, user.name, '.claude', 'projects');
        try {
          const entries = fs.readdirSync(projectsDir, { withFileTypes: true })
            .filter(e => e.isDirectory() && !e.name.startsWith('.'));
          for (const entry of entries) {
            results.push({
              dirName: entry.name,
              dirPath: path.join(projectsDir, entry.name),
              distroName: distro,
            });
          }
        } catch { /* no .claude/projects/ for this user */ }
      }
    } catch { /* no /home/ for this distro */ }
  }

  wslProjectDirsCache = results;
  wslProjectDirsCacheTime = now;
  return results;
}

// ---------------------------------------------------------------------------
// 从（已 join 的）项目目录路径中提取 WSL 发行版名，非 WSL 路径返回 null
// e.g. \\wsl.localhost\Ubuntu-22.04\home\... -> "Ubuntu-22.04"
// ---------------------------------------------------------------------------
function getWslDistroFromDir(dirPath) {
  if (!dirPath) return null;
  const norm = dirPath.replace(/\\/g, '/');
  const m = norm.match(/^\/\/wsl\.localhost\/([^/]+)\//);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Normalize WSL Linux project path to Windows WSL path format
// e.g. /home/banlan/db2023/rmdb -> //wsl.localhost/Ubuntu-22.04/home/banlan/db2023/rmdb
// ---------------------------------------------------------------------------
function normalizeWslProjectPath(linuxPath, distroName) {
  if (linuxPath && linuxPath.startsWith('/') && distroName) {
    return '//wsl.localhost/' + distroName + linuxPath;
  }
  return linuxPath;
}

// ---------------------------------------------------------------------------
// Find session file across merged project directories
// ---------------------------------------------------------------------------
function findSessionFile(pid, sid) {
  // Check main directory first
  const mainDir = path.join(PROJECTS_DIR, pid);
  const mainFile = path.join(mainDir, `${sid}.jsonl`);
  if (fs.existsSync(mainFile)) return { dir: mainDir, file: mainFile };

  // 确保合并映射已构建：深链接/服务重启后可能先于 /api/projects 命中此路由
  ensureMergedProjects();

  // Check merged directories
  const mergedDirs = mergedProjectIds.get(pid) || [];
  for (const dir of mergedDirs) {
    const file = path.join(dir, `${sid}.jsonl`);
    if (fs.existsSync(file)) return { dir, file };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Gemini stats helpers
// ---------------------------------------------------------------------------
function findGeminiSessionFiles(dir) {
  const results = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...findGeminiSessionFiles(fullPath));
      } else if (entry.name.startsWith('session-') && entry.name.endsWith('.json')) {
        results.push(fullPath);
      }
    }
  } catch { /* directory doesn't exist */ }
  return results;
}

function readGeminiProjectRoots() {
  try {
    const data = JSON.parse(fs.readFileSync(GEMINI_PROJECTS_PATH, 'utf-8'));
    return Object.keys(data.projects || {});
  } catch {
    return [];
  }
}

function collectKnownProjectPaths() {
  const known = new Set(readGeminiProjectRoots());

  known.add(os.homedir());

  for (const { dirPath } of listProjectDirs()) {
    const projectPath = getProjectPath(dirPath);
    if (projectPath) known.add(projectPath);
  }

  for (const cp of getCodexProjects()) {
    if (cp.projectPath) known.add(cp.projectPath);
  }

  return Array.from(known).sort((a, b) => b.length - a.length);
}

function buildGeminiProjectPathMap(knownPaths) {
  const pathMap = new Map();
  for (const projectPath of knownPaths) {
    const projectHash = crypto.createHash('sha256').update(projectPath).digest('hex');
    pathMap.set(projectHash, projectPath);
  }
  return pathMap;
}

function resolveGeminiProjectPath(projectHash, sessionData, knownPaths, hashToPath) {
  if (projectHash && hashToPath.has(projectHash)) {
    return hashToPath.get(projectHash);
  }

  if (!sessionData || !Array.isArray(sessionData.messages)) {
    return projectHash ? `gemini:${projectHash}` : 'unknown';
  }

  for (const message of sessionData.messages) {
    if (!Array.isArray(message.toolCalls)) continue;
    for (const toolCall of message.toolCalls) {
      const filePath = toolCall && toolCall.args && toolCall.args.file_path;
      if (!filePath || !path.isAbsolute(filePath)) continue;

      const matchedRoot = knownPaths.find(projectPath =>
        filePath === projectPath || filePath.startsWith(projectPath + path.sep)
      );
      if (matchedRoot) return matchedRoot;
    }
  }

  return projectHash ? `gemini:${projectHash}` : 'unknown';
}

// ---------------------------------------------------------------------------
// Extract file changes (Edit/Write operations) from parsed messages
// ---------------------------------------------------------------------------
function extractFileChanges(messages) {
  const fileMap = new Map(); // file path -> { operations: [], changeCount }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.type !== 'assistant' || !msg.blocks) continue;

    for (const block of msg.blocks) {
      if (block.type !== 'tool_use') continue;
      if (block.name !== 'Edit' && block.name !== 'Write') continue;

      const input = block.input || {};
      const filePath = input.file_path;
      if (!filePath) continue;

      const op = {
        type: block.name === 'Edit' ? 'edit' : 'write',
        timestamp: msg.timestamp || null,
        messageIndex: i,
      };

      if (block.name === 'Edit') {
        op.oldString = input.old_string || '';
        op.newString = input.new_string || '';
      } else {
        // Write operation
        op.content = input.content || '';
      }

      if (!fileMap.has(filePath)) {
        fileMap.set(filePath, { file: filePath, changeCount: 0, operations: [] });
      }
      const entry = fileMap.get(filePath);
      entry.changeCount++;
      entry.operations.push(op);
    }
  }

  return Array.from(fileMap.values());
}

// ---------------------------------------------------------------------------
// Codex data source helpers
// ---------------------------------------------------------------------------

/**
 * Read the Codex session_index.jsonl to build a map of session ID -> thread_name.
 */
function readCodexSessionIndex() {
  const indexMap = new Map(); // id -> { thread_name, updated_at }
  try {
    if (!fs.existsSync(CODEX_INDEX_PATH)) return indexMap;
    const content = fs.readFileSync(CODEX_INDEX_PATH, 'utf-8');
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.id) {
          indexMap.set(obj.id, {
            thread_name: obj.thread_name || null,
            updated_at: obj.updated_at || null,
          });
        }
      } catch { /* skip bad lines */ }
    }
  } catch { /* index file doesn't exist or unreadable */ }
  return indexMap;
}

/**
 * Recursively find all .jsonl files under ~/.codex/sessions/.
 */
function findCodexJsonlFiles(dir) {
  const results = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...findCodexJsonlFiles(fullPath));
      } else if (entry.name.endsWith('.jsonl')) {
        results.push(fullPath);
      }
    }
  } catch { /* directory doesn't exist */ }
  return results;
}

/**
 * Extract session ID (UUID) from a Codex filename like rollout-1234567890-abcd-efgh.jsonl.
 * The UUID is everything after the second hyphen-separated segment (timestamp).
 */
function codexSessionIdFromPath(filePath) {
  const base = path.basename(filePath, '.jsonl');
  // Format: rollout-<timestamp>-<uuid>
  // The UUID part may itself contain hyphens, so we split on 'rollout-' prefix
  // and then strip the timestamp portion
  const match = base.match(/^rollout-\d+-(.+)$/);
  return match ? match[1] : base;
}

/**
 * Read lightweight Codex session info needed for grouping and model stats.
 * Newer Codex logs record the actual model in turn_context instead of session_meta.
 * Returns { cwd, model, cli_version } or null.
 */
function readCodexSessionHead(filePath) {
  const cacheKey = 'codex-head:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs) {
    return cached.data;
  }

  try {
    // Read in chunks (up to 256KB) instead of the entire file
    const CHUNK_SIZE = 262144;
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.min(CHUNK_SIZE, stat.size));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const content = buf.toString('utf-8', 0, bytesRead);
    
    // 使用 readline 风格的行读取，兼容不同换行符
    const lines = content.split(/\r?\n/);

    let id = null;
    let cwd = null;
    let model = null;
    let cliVersion = null;

    for (const line of lines) {
      if (!line.trim()) continue;

      // 尝试解析 JSON，如果失败则尝试提取第一个 JSON 对象
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        // 尝试找到第一个完整的 JSON 对象
        try {
          let depth = 0;
          let inString = false;
          let escape = false;
          let jsonEnd = -1;
          
          for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (escape) { escape = false; continue; }
            if (ch === '\\') { escape = true; continue; }
            if (ch === '"') { inString = !inString; continue; }
            if (inString) continue;
            if (ch === '{') depth++;
            if (ch === '}') {
              depth--;
              if (depth === 0) { jsonEnd = i + 1; break; }
            }
          }
          
          if (jsonEnd > 0) {
            obj = JSON.parse(line.substring(0, jsonEnd));
          } else {
            continue;
          }
        } catch {
          continue;
        }
      }

      if (obj.type === 'session_meta' && obj.payload) {
        id = obj.payload.id || id;
        cwd = obj.payload.cwd || cwd;
        model = obj.payload.model || model;
        cliVersion = obj.payload.cli_version || cliVersion;
      } else if (obj.type === 'turn_context' && obj.payload) {
        model =
          obj.payload.model ||
          (obj.payload.collaboration_mode &&
            obj.payload.collaboration_mode.settings &&
            obj.payload.collaboration_mode.settings.model) ||
          model;
      }

      if (cwd && model && cliVersion) break;
    }

    const head = { id, cwd, model, cli_version: cliVersion };
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, data: head });
    return head;
  } catch { /* ignore */ }
  return null;
}

/**
 * List Codex sessions grouped by cwd (project).
 * Returns an array of { projectId, projectPath, sessions[] }.
 * Each session: { sessionId, filePath, displayName, modified, ... }
 */
function listCodexProjects() {
  if (!fs.existsSync(CODEX_SESSIONS_DIR)) return [];

  const indexMap = readCodexSessionIndex();
  const files = findCodexJsonlFiles(CODEX_SESSIONS_DIR);
  const projectMap = new Map(); // cwd -> { sessions[] }

  for (const filePath of files) {
    const sessionId = codexSessionIdFromPath(filePath);
    const head = readCodexSessionHead(filePath);
    const cwd = (head && head.cwd) || 'unknown';

    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }

    const indexEntry = indexMap.get(sessionId) || {};
    const displayName = indexEntry.thread_name || null;
    const modified = indexEntry.updated_at || stat.mtime.toISOString();

    if (!projectMap.has(cwd)) {
      projectMap.set(cwd, []);
    }
    projectMap.get(cwd).push({
      sessionId,
      filePath,
      displayName,
      modified,
      model: head ? head.model : null,
    });
  }

  const projects = [];
  for (const [cwd, sessions] of projectMap) {
    // Generate a project ID that won't collide with Claude project IDs
    const projectId = 'codex:' + cwd.replace(/\//g, '-').replace(/^-/, '');
    projects.push({
      projectId,
      projectPath: cwd,
      sessions,
    });
  }
  return projects;
}

// Codex project cache: projectId -> { sessions[] }
const codexProjectCache = new Map();
let codexProjectCacheTime = 0;
const CODEX_CACHE_TTL = 30000; // 30 seconds

function getCodexProjects() {
  const now = Date.now();
  if (now - codexProjectCacheTime < CODEX_CACHE_TTL && codexProjectCache.size > 0) {
    return Array.from(codexProjectCache.values());
  }
  const projects = listCodexProjects();
  codexProjectCache.clear();
  for (const p of projects) {
    codexProjectCache.set(p.projectId, p);
  }
  codexProjectCacheTime = now;
  return projects;
}

/**
 * Extract session metadata for a Codex session (for sessions-full listing).
 */
function extractCodexSessionMeta(filePath, sessionId, displayName) {
  const cacheKey = 'codex:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const sidecarPath = path.join(CODEX_SESSIONS_DIR, 'session-meta', `${sessionId}.json`);
  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(sidecarPath).mtimeMs; } catch { /* no sidecar */ }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime) {
    return cached.data;
  }

  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split(/\r?\n/);

    let firstPrompt = null;
    let created = null;
    let modified = null;
    let messageCount = 0;
    let model = null;

    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        // 尝试找到第一个完整的 JSON 对象
        try {
          let depth = 0;
          let inString = false;
          let escape = false;
          let jsonEnd = -1;
          
          for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (escape) { escape = false; continue; }
            if (ch === '\\') { escape = true; continue; }
            if (ch === '"') { inString = !inString; continue; }
            if (inString) continue;
            if (ch === '{') depth++;
            if (ch === '}') {
              depth--;
              if (depth === 0) { jsonEnd = i + 1; break; }
            }
          }
          
          if (jsonEnd > 0) {
            obj = JSON.parse(line.substring(0, jsonEnd));
          } else {
            continue;
          }
        } catch {
          continue;
        }
      }

      if (obj.type === 'session_meta' && obj.payload) {
        model = obj.payload.model || model;
        continue;
      }

      if (obj.type === 'turn_context' && obj.payload) {
        model =
          obj.payload.model ||
          (obj.payload.collaboration_mode &&
            obj.payload.collaboration_mode.settings &&
            obj.payload.collaboration_mode.settings.model) ||
          model;
      }

      if (obj.type === 'event_msg' && obj.payload) {
        const p = obj.payload;
        // Track timestamps from event_msg
        if (obj.timestamp) {
          if (!created || obj.timestamp < created) created = obj.timestamp;
          if (!modified || obj.timestamp > modified) modified = obj.timestamp;
        }

        if (p.type === 'user_message') {
          messageCount++;
          if (!firstPrompt && p.message) {
            firstPrompt = typeof p.message === 'string' ? p.message : JSON.stringify(p.message);
          }
        } else if (p.type === 'agent_message') {
          messageCount++;
        }
      }
    }

    // Fallback timestamps from file stat
    if (!created) created = stat.birthtime.toISOString();
    if (!modified) modified = stat.mtime.toISOString();

    const sidecar = readSidecarMeta(CODEX_SESSIONS_DIR, sessionId);
    const meta = {
      sessionId,
      firstPrompt: firstPrompt || 'No prompt',
      customName: sidecar.customName || null,
      displayName: sidecar.customName || displayName || (firstPrompt ? firstPrompt.substring(0, 100) : 'Untitled'),
      messageCount,
      created,
      modified,
      gitBranch: null,
      projectPath: null,
      tags: sidecar.tags || [],
      isFavorite: sidecar.isFavorite || false,
      isDeleted: sidecar.isDeleted || false,
      source: 'codex',
      model,
    };

    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, sidecarMtime, data: meta });
    return meta;
  } catch {
    return null;
  }
}

/**
 * Parse messages from a Codex JSONL file into the internal format.
 */
/**
 * Parse Codex JSONL — transparent passthrough, no format conversion.
 * Returns raw Codex events with source: 'codex' marker.
 * Frontend handles rendering via separate Codex rendering path.
 */
function parseCodexMessages(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/);
  const rawEvents = [];
  let sessionMeta = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    if (obj.type === 'session_meta') {
      sessionMeta = obj.payload || {};
      continue;
    }

    // Pass through all event_msg and turn_context as-is
    if (obj.type === 'event_msg' || obj.type === 'turn_context') {
      rawEvents.push(obj);
    }
  }

  return { source: 'codex', sessionMeta, rawEvents, customNameFromJsonl: null };
}

/**
 * Check if a project ID is a Codex project.
 */
function isCodexProject(pid) {
  return pid.startsWith('codex:');
}

/**
 * Find the Codex JSONL file path for a given session ID.
 */
function findCodexSessionFile(sessionId) {
  const projects = getCodexProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) {
        return sess.filePath;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// OpenCode SQLite database helpers
// ---------------------------------------------------------------------------
let opencodeDb = null;

function getOpenCodeDb() {
  if (opencodeDb) return opencodeDb;
  if (!fs.existsSync(OPENCODE_DB_PATH)) return null;
  try {
    const Database = require('better-sqlite3');
    opencodeDb = new Database(OPENCODE_DB_PATH, { readonly: true });
    return opencodeDb;
  } catch (err) {
    console.error('Failed to open OpenCode database:', err.message);
    return null;
  }
}

function listOpenCodeProjects() {
  const db = getOpenCodeDb();
  if (!db) return [];

  try {
    const sessions = db.prepare(`
      SELECT
        s.id as session_id,
        s.project_id,
        s.title,
        s.directory,
        s.model,
        s.tokens_input,
        s.tokens_output,
        s.tokens_reasoning,
        s.tokens_cache_read,
        s.tokens_cache_write,
        s.cost,
        s.time_created,
        s.time_updated
      FROM session s
      WHERE s.time_archived IS NULL
      ORDER BY s.time_updated DESC
    `).all();

    const projectMap = new Map();

    for (const sess of sessions) {
      const projectPath = sess.directory || 'unknown';
      // Use directory-based project ID to avoid conflicts when multiple directories share the same project_id (e.g., 'global')
      const projectId = 'opencode:' + projectPath.replace(/[/\\]/g, '-').replace(/^-/, '');
      if (!projectMap.has(projectPath)) {
        projectMap.set(projectPath, {
          projectId,
          projectPath,
          sessions: [],
        });
      }

      let modelInfo = null;
      if (sess.model) {
        try { modelInfo = JSON.parse(sess.model); } catch { /* ignore */ }
      }

      projectMap.get(projectPath).sessions.push({
        sessionId: sess.session_id,
        title: sess.title,
        model: modelInfo,
        tokensInput: sess.tokens_input || 0,
        tokensOutput: sess.tokens_output || 0,
        tokensReasoning: sess.tokens_reasoning || 0,
        cost: sess.cost || 0,
        created: new Date(sess.time_created).toISOString(),
        modified: new Date(sess.time_updated).toISOString(),
      });
    }

    return Array.from(projectMap.values());
  } catch (err) {
    console.error('Failed to list OpenCode projects:', err.message);
    return [];
  }
}

// OpenCode project cache
const opencodeProjectCache = new Map();
let opencodeProjectCacheTime = 0;
const OPENCODE_CACHE_TTL = 30000;

function getOpenCodeProjects() {
  const now = Date.now();
  if (now - opencodeProjectCacheTime < OPENCODE_CACHE_TTL && opencodeProjectCache.size > 0) {
    return Array.from(opencodeProjectCache.values());
  }
  const projects = listOpenCodeProjects();
  opencodeProjectCache.clear();
  for (const p of projects) {
    opencodeProjectCache.set(p.projectId, p);
  }
  opencodeProjectCacheTime = now;
  return projects;
}

/**
 * Check if a project ID is an OpenCode project.
 */
function isOpenCodeProject(pid) {
  return pid.startsWith('opencode:');
}

/**
 * Read OpenCode sidecar meta for a session.
 */
function readOpenCodeSidecarMeta(sessionId) {
  const metaPath = path.join(OPENCODE_SESSION_META_DIR, `${sessionId}.json`);
  try {
    if (fs.existsSync(metaPath)) {
      return JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    }
  } catch { /* ignore */ }
  return {};
}

/**
 * Write OpenCode sidecar meta for a session.
 */
function writeOpenCodeSidecarMeta(sessionId, meta) {
  if (!fs.existsSync(OPENCODE_SESSION_META_DIR)) {
    fs.mkdirSync(OPENCODE_SESSION_META_DIR, { recursive: true });
  }
  const metaPath = path.join(OPENCODE_SESSION_META_DIR, `${sessionId}.json`);
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
}

/**
 * Extract session metadata for an OpenCode session (for sessions-full listing).
 */
function extractOpenCodeSessionMeta(projectId, sessionData) {
  const db = getOpenCodeDb();
  const sidecar = readOpenCodeSidecarMeta(sessionData.sessionId);
  const modelStr = sessionData.model ? `${sessionData.model.providerID || ''}/${sessionData.model.modelID || sessionData.model.id || ''}` : null;

  // Count messages from database
  let messageCount = 0;
  if (db) {
    try {
      const result = db.prepare('SELECT COUNT(*) as count FROM message WHERE session_id = ?').get(sessionData.sessionId);
      messageCount = result ? result.count : 0;
    } catch { /* ignore */ }
  }

  return {
    sessionId: sessionData.sessionId,
    firstPrompt: sessionData.title || 'No title',
    customName: sidecar.customName || null,
    displayName: sidecar.customName || sessionData.title || 'Untitled',
    messageCount,
    created: sessionData.created,
    modified: sessionData.modified,
    gitBranch: null,
    projectPath: null,
    tags: sidecar.tags || [],
    isFavorite: sidecar.isFavorite || false,
    isDeleted: sidecar.isDeleted || false,
    source: 'opencode',
    model: modelStr,
    tokensInput: sessionData.tokensInput,
    tokensOutput: sessionData.tokensOutput,
    cost: sessionData.cost,
  };
}

/**
 * Get OpenCode session messages from database.
 */
function getOpenCodeSessionMessages(sessionId) {
  const db = getOpenCodeDb();
  if (!db) return null;

  try {
    const session = db.prepare('SELECT * FROM session WHERE id = ?').get(sessionId);
    if (!session) return null;

    const messages = db.prepare(
      'SELECT * FROM message WHERE session_id = ? ORDER BY time_created'
    ).all(sessionId);

    const parts = db.prepare(
      'SELECT * FROM part WHERE session_id = ? ORDER BY time_created'
    ).all(sessionId);

    // Group parts by message_id
    const partsByMessage = new Map();
    for (const part of parts) {
      if (!partsByMessage.has(part.message_id)) {
        partsByMessage.set(part.message_id, []);
      }
      let partData;
      try { partData = JSON.parse(part.data); } catch { partData = {}; }
      partsByMessage.get(part.message_id).push({
        id: part.id,
        ...partData,
      });
    }

    // Build message list with parts
    const result = messages.map(msg => {
      let data;
      try { data = JSON.parse(msg.data); } catch { data = {}; }
      return {
        id: msg.id,
        role: data.role,
        tokens: data.tokens,
        modelID: data.modelID,
        providerID: data.providerID,
        cost: data.cost,
        time: data.time,
        parts: partsByMessage.get(msg.id) || [],
      };
    });

    let modelInfo = null;
    if (session.model) {
      try { modelInfo = JSON.parse(session.model); } catch { /* ignore */ }
    }

    const sidecar = readOpenCodeSidecarMeta(sessionId);

    return {
      sessionId: session.id,
      title: session.title,
      directory: session.directory,
      model: modelInfo,
      tokensInput: session.tokens_input || 0,
      tokensOutput: session.tokens_output || 0,
      tokensReasoning: session.tokens_reasoning || 0,
      cost: session.cost || 0,
      created: new Date(session.time_created).toISOString(),
      modified: new Date(session.time_updated).toISOString(),
      customName: sidecar.customName || null,
      tags: sidecar.tags || [],
      isFavorite: sidecar.isFavorite || false,
      messages: result,
      messageCount: result.length,
    };
  } catch (err) {
    console.error('Failed to get OpenCode session:', err.message);
    return null;
  }
}

// ===========================================================================
// API ENDPOINTS
// ===========================================================================

/**
 * 规范化路径：统一盘符大小写，统一使用 /
 */
function normalizePath(p) {
  if (!p) return p;
  // 统一使用 /
  let normalized = p.replace(/\\/g, '/');
  // 统一盘符为大写（如 d: -> D:）
  if (/^[a-z]:/.test(normalized)) {
    normalized = normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// 合并项目的 ID 映射：主ID -> 所有ID列表
// ---------------------------------------------------------------------------
const mergedProjectIds = new Map(); // 主ID -> [所有ID]

// ---------------------------------------------------------------------------
// 获取合并后的项目列表（按项目路径分组）
// ---------------------------------------------------------------------------
function getMergedProjects() {
  const projectDirs = listProjectDirs();
  const wslProjectDirs = listWslProjectDirs();
  const projects = [];
  mergedProjectIds.clear();

  // Claude 项目（按路径合并）
  const claudeMap = new Map();

  // Windows Claude 项目
  for (const { dirName, dirPath } of projectDirs) {
    const sessions = scanProjectSessions(dirPath);
    const sessionCount = sessions.length;
    if (sessionCount === 0) continue;

    const projectPath = getProjectPath(dirPath);
    const displayPath = normalizePath(projectPath || dirName.replace(/^-/, '/').replace(/-/g, '/'));

    if (claudeMap.has(displayPath)) {
      claudeMap.get(displayPath).sessionCount += sessionCount;
      claudeMap.get(displayPath).dirPaths.push(dirPath);
    } else {
      claudeMap.set(displayPath, {
        id: dirName,
        dirPaths: [dirPath],
        name: displayPath,
        shortName: displayPath,
        sessionCount,
        source: 'claude',
      });
    }
  }

  // WSL Claude 项目（规范化路径后与 Windows 项目合并）
  for (const { dirName, dirPath, distroName } of wslProjectDirs) {
    const sessions = scanProjectSessions(dirPath);
    const sessionCount = sessions.length;
    if (sessionCount === 0) continue;

    const projectPath = getProjectPath(dirPath);
    // 将 Linux 路径规范化为 Windows WSL 路径，以便与 Windows 会话合并
    const normalizedPath = projectPath ? normalizeWslProjectPath(projectPath, distroName) : null;
    const displayPath = normalizePath(normalizedPath || dirName.replace(/^-/, '/').replace(/-/g, '/'));

    if (claudeMap.has(displayPath)) {
      claudeMap.get(displayPath).sessionCount += sessionCount;
      claudeMap.get(displayPath).dirPaths.push(dirPath);
    } else {
      claudeMap.set(displayPath, {
        id: dirName,
        dirPaths: [dirPath],
        name: displayPath,
        shortName: displayPath,
        sessionCount,
        source: 'claude',
      });
    }
  }

  for (const [key, proj] of claudeMap) {
    projects.push(proj);
    // 存储完整路径用于跨目录查找会话文件
    mergedProjectIds.set(proj.id, proj.dirPaths);
  }

  // Codex 项目（按路径合并）
  const codexMap = new Map();
  const codexProjects = getCodexProjects();
  for (const cp of codexProjects) {
    var sessionCount = 0;
    for (const sess of cp.sessions) {
      const meta = extractCodexSessionMeta(sess.filePath, sess.sessionId, sess.displayName);
      if (meta && meta.messageCount > 0 && !meta.isDeleted) sessionCount++;
    }
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(cp.projectPath || 'unknown');

    if (codexMap.has(displayPath)) {
      codexMap.get(displayPath).sessionCount += sessionCount;
      codexMap.get(displayPath).ids.push(cp.projectId);
    } else {
      codexMap.set(displayPath, {
        id: cp.projectId,
        ids: [cp.projectId],
        name: displayPath,
        shortName: displayPath,
        sessionCount,
        source: 'codex',
      });
    }
  }
  for (const [key, proj] of codexMap) {
    projects.push(proj);
    if (proj.ids.length > 1) {
      mergedProjectIds.set(proj.id, proj.ids);
    }
  }

  // OpenCode 项目（按路径合并）
  const opencodeMap = new Map();
  const opencodeProjects = getOpenCodeProjects();
  for (const op of opencodeProjects) {
    const sessionCount = op.sessions.filter(s => !readOpenCodeSidecarMeta(s.sessionId).isDeleted).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(op.projectPath || 'unknown');

    if (opencodeMap.has(displayPath)) {
      opencodeMap.get(displayPath).sessionCount += sessionCount;
      opencodeMap.get(displayPath).ids.push(op.projectId);
    } else {
      opencodeMap.set(displayPath, {
        id: op.projectId,
        ids: [op.projectId],
        name: displayPath,
        shortName: displayPath,
        sessionCount,
        source: 'opencode',
      });
    }
  }
  for (const [key, proj] of opencodeMap) {
    projects.push(proj);
    if (proj.ids.length > 1) {
      mergedProjectIds.set(proj.id, proj.ids);
    }
  }

  projects.sort((a, b) => b.sessionCount - a.sessionCount);
  return projects;
}

// ---------------------------------------------------------------------------
// 确保 mergedProjectIds 已填充（getMergedProjects 会填充它）。
// 用于 findSessionFile 等依赖该映射、但可能在 /api/projects 之前被调用的场景。
// ---------------------------------------------------------------------------
function ensureMergedProjects() {
  if (mergedProjectIds.size === 0) {
    try { getMergedProjects(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// 1. GET /api/projects
// ---------------------------------------------------------------------------
app.get('/api/projects', (req, res) => {
  try {
    const projects = getMergedProjects();
    res.json(projects);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function sortUnifiedSessions(allSessions) {
  allSessions.sort((a, b) => {
    if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1;
    const aTs = a.lastActiveAt || a.createdAt || '';
    const bTs = b.lastActiveAt || b.createdAt || '';
    return bTs.localeCompare(aTs);
  });
  return allSessions;
}

function claudeMetaToListItem(meta, dirName, dirPath, wslDistro) {
  const item = {
    sessionId: meta.sessionId,
    title: meta.displayName,
    projectId: dirName,
    projectDir: meta.projectPath || null,
    source: 'claude',
    createdAt: meta.created,
    lastActiveAt: meta.modified,
    messageCount: meta.messageCount,
    tags: meta.tags,
    isFavorite: meta.isFavorite,
    resumeCommand: `claude --resume ${meta.sessionId}`,
    sourcePath: path.join(dirPath, meta.sessionId + '.jsonl'),
  };
  if (wslDistro) item.wslDistro = wslDistro;
  if (meta._lite && !meta._fromCache) item.lite = true;
  return item;
}

/**
 * @param {{ lite?: boolean, sourceFilter?: string }} opts
 * @returns {Array}
 */
function buildUnifiedSessions(opts) {
  const lite = !!(opts && opts.lite);
  const sourceFilter = opts && opts.sourceFilter;
  const allSessions = [];

  // --- Claude ---
  if (!sourceFilter || sourceFilter === 'claude') {
    const projectDirs = listProjectDirs();
    for (const { dirName, dirPath } of projectDirs) {
      const metas = lite ? scanProjectSessionsLite(dirPath) : scanProjectSessions(dirPath);
      for (const meta of metas) {
        allSessions.push(claudeMetaToListItem(meta, dirName, dirPath, undefined));
      }
    }
    const wslDirs = listWslProjectDirs();
    for (const { dirName, dirPath } of wslDirs) {
      const metas = lite ? scanProjectSessionsLite(dirPath) : scanProjectSessions(dirPath);
      const distro = getWslDistroFromDir(dirPath);
      for (const meta of metas) {
        allSessions.push(claudeMetaToListItem(meta, dirName, dirPath, distro || undefined));
      }
    }
  }

  // --- Codex ---
  if (!sourceFilter || sourceFilter === 'codex') {
    const codexProjects = getCodexProjects();
    for (const cp of codexProjects) {
      for (const sess of cp.sessions) {
        if (lite) {
          const sidecar = readSidecarMeta(CODEX_SESSIONS_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: cp.projectId,
            projectDir: cp.projectPath || null,
            source: 'codex',
            createdAt: null,
            lastActiveAt: sess.modified || null,
            messageCount: 0,
            tags: sidecar.tags || [],
            isFavorite: !!sidecar.isFavorite,
            resumeCommand: `codex resume ${sess.sessionId}`,
            sourcePath: sess.filePath,
            lite: true,
          });
        } else {
          const meta = extractCodexSessionMeta(sess.filePath, sess.sessionId, sess.displayName);
          if (!meta || meta.messageCount === 0 || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: cp.projectId,
            projectDir: cp.projectPath || null,
            source: 'codex',
            createdAt: meta.created,
            lastActiveAt: meta.modified,
            messageCount: meta.messageCount,
            tags: meta.tags,
            isFavorite: meta.isFavorite,
            resumeCommand: `codex resume ${meta.sessionId}`,
            sourcePath: sess.filePath,
          });
        }
      }
    }
  }

  // --- OpenCode ---
  if (!sourceFilter || sourceFilter === 'opencode') {
    const opencodeProjects = getOpenCodeProjects();
    for (const op of opencodeProjects) {
      for (const sess of op.sessions) {
        if (lite) {
          const sidecar = readOpenCodeSidecarMeta(sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.title || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: op.projectId,
            projectDir: op.projectPath || null,
            source: 'opencode',
            createdAt: sess.created || null,
            lastActiveAt: sess.modified || null,
            messageCount: 0,
            tags: sidecar.tags || [],
            isFavorite: !!sidecar.isFavorite,
            resumeCommand: `opencode -s ${sess.sessionId}`,
            sourcePath: null,
            lite: true,
          });
        } else {
          const meta = extractOpenCodeSessionMeta(op.projectId, sess);
          if (!meta || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: op.projectId,
            projectDir: op.projectPath || null,
            source: 'opencode',
            createdAt: meta.created,
            lastActiveAt: meta.modified,
            messageCount: meta.messageCount,
            tags: meta.tags,
            isFavorite: meta.isFavorite,
            resumeCommand: `opencode -s ${meta.sessionId}`,
            sourcePath: null,
          });
        }
      }
    }
  }

  return sortUnifiedSessions(allSessions);
}

// ---------------------------------------------------------------------------
// 1b. GET /api/sessions — Unified session listing across all data sources
// ---------------------------------------------------------------------------
app.get('/api/sessions', (req, res) => {
  try {
    const sourceFilter = req.query.source;
    const liteRaw = req.query.lite;
    const lite = liteRaw === '1' || liteRaw === 'true';
    const allSessions = buildUnifiedSessions({ lite, sourceFilter });
    res.json(allSessions);
  } catch (err) {
    console.error('[api/sessions] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 2. GET /api/projects/:pid/sessions-full
// ---------------------------------------------------------------------------
app.get('/api/projects/:pid/sessions-full', (req, res) => {
  try {
    const pid = req.params.pid;

    // 确保合并映射已构建（深链接/服务重启后可能先于 /api/projects 命中）
    ensureMergedProjects();

    // Handle Codex projects
    if (isCodexProject(pid)) {
      const codexProjects = getCodexProjects();
      
      // 查找所有匹配的项目 ID（包括合并项目的其他 ID）
      const allIds = mergedProjectIds.get(pid) || [pid];
      
      const sessions = [];
      for (const cp of codexProjects) {
        if (allIds.includes(cp.projectId)) {
          for (const sess of cp.sessions) {
            const meta = extractCodexSessionMeta(sess.filePath, sess.sessionId, sess.displayName);
            if (meta && meta.messageCount > 0 && !meta.isDeleted) {
              sessions.push(meta);
            }
          }
        }
      }
      sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
      return res.json(sessions);
    }

    // Handle OpenCode projects
    if (isOpenCodeProject(pid)) {
      const opencodeProjects = getOpenCodeProjects();
      const op = opencodeProjects.find(p => p.projectId === pid);
      if (!op) return res.json([]);

      const sessions = [];
      for (const sess of op.sessions) {
        const meta = extractOpenCodeSessionMeta(pid, sess);
        if (!meta.isDeleted) {
          sessions.push(meta);
        }
      }
      sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
      return res.json(sessions);
    }

    // Claude projects — scan main directory + all merged directories (including WSL)
    const allDirs = [path.join(PROJECTS_DIR, pid)];
    const mergedDirs = mergedProjectIds.get(pid) || [];
    for (const dir of mergedDirs) {
      if (!allDirs.includes(dir)) allDirs.push(dir);
    }
    const sessions = [];
    for (const dir of allDirs) {
      if (fs.existsSync(dir)) {
        sessions.push(...scanProjectSessions(dir));
      }
    }
    sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
    res.json(sessions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 3. GET /api/projects/:pid/sessions/:sid?page=1&pageSize=30
// ---------------------------------------------------------------------------
app.get('/api/projects/:pid/sessions/:sid', (req, res) => {
  try {
    const pid = req.params.pid;
    const sid = req.params.sid;

    // Handle Codex sessions
    if (isCodexProject(pid)) {
      const codexFile = findCodexSessionFile(sid);
      if (!codexFile || !fs.existsSync(codexFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      // Transparent passthrough — no format conversion
      const { source, sessionMeta, rawEvents } = parseCodexMessages(codexFile);

      const sidecar = readSidecarMeta(CODEX_SESSIONS_DIR, sid);
      return res.json({
        source,
        sessionMeta,
        rawEvents,
        customName: sidecar.customName || null,
        tags: sidecar.tags || [],
        isFavorite: sidecar.isFavorite || false,
        totalMessages: rawEvents.filter(e => e.type === 'event_msg' && e.payload && (e.payload.type === 'user_message' || e.payload.type === 'agent_message')).length,
        page: 1,
        totalPages: 1,
      });
    }

    // Handle OpenCode sessions
    if (isOpenCodeProject(pid)) {
      const data = getOpenCodeSessionMessages(sid);
      if (!data) {
        return res.status(404).json({ error: 'Session not found' });
      }

      return res.json({
        source: 'opencode',
        ...data,
        fileChanges: [], // OpenCode doesn't track file changes in the same way
        totalMessages: data.messageCount,
        page: 1,
        totalPages: 1,
      });
    }

    // Claude sessions — find file in main directory or merged directories (including WSL)
    const sessionFile = findSessionFile(pid, sid);
    if (!sessionFile) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const { messages, customNameFromJsonl } = parseSessionMessages(sessionFile.file);

    // Sidecar meta
    const sidecar = readSidecarMeta(sessionFile.dir, req.params.sid);
    const customName = sidecar.customName || customNameFromJsonl || null;
    const tags = sidecar.tags || [];
    const isFavorite = sidecar.isFavorite || false;

    // Extract file changes from all messages
    const fileChanges = extractFileChanges(messages);

    const totalMessages = messages.length;

    // Pagination: page 1 = most recent messages
    const pageParam = req.query.page ? parseInt(req.query.page, 10) : null;
    const pageSize = req.query.pageSize ? parseInt(req.query.pageSize, 10) : 30;

    if (pageParam !== null && pageParam > 0) {
      const totalPages = Math.max(1, Math.ceil(totalMessages / pageSize));
      const page = Math.min(pageParam, totalPages);

      // page 1 = most recent, page N = oldest
      // Calculate the slice from the end
      const endIdx = totalMessages - (page - 1) * pageSize;
      const startIdx = Math.max(0, endIdx - pageSize);
      const sliced = messages.slice(startIdx, endIdx);

      return res.json({
        customName,
        tags,
        isFavorite,
        messages: sliced,
        fileChanges,
        totalMessages,
        page,
        pageSize,
        totalPages,
      });
    }

    // No pagination — return all
    res.json({
      customName,
      tags,
      isFavorite,
      messages,
      fileChanges,
      totalMessages,
      page: 1,
      pageSize: totalMessages,
      totalPages: 1,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 4b. POST /api/sessions/batch-meta — batch soft-delete / meta update
// ---------------------------------------------------------------------------
app.post('/api/sessions/batch-meta', (req, res) => {
  try {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    const patch = (req.body && req.body.patch) || {};
    if (items.length === 0) {
      return res.status(400).json({ error: 'items array is required' });
    }
    if (items.length > 200) {
      return res.status(400).json({ error: 'Too many items (max 200)' });
    }

    const results = [];
    for (const item of items) {
      const pid = item && item.projectId;
      const sid = item && item.sessionId;
      if (!pid || !sid || !/^[a-zA-Z0-9\-_.]+$/.test(String(sid))) {
        results.push({ projectId: pid, sessionId: sid, success: false, error: 'Invalid item' });
        continue;
      }
      try {
        let existing;
        if (isOpenCodeProject(pid)) {
          existing = readOpenCodeSidecarMeta(sid);
          if (patch.customName !== undefined) existing.customName = patch.customName;
          if (patch.tags !== undefined) existing.tags = patch.tags;
          if (patch.isFavorite !== undefined) existing.isFavorite = patch.isFavorite;
          if (patch.isDeleted !== undefined) existing.isDeleted = patch.isDeleted;
          existing.updatedAt = new Date().toISOString();
          writeOpenCodeSidecarMeta(sid, existing);
        } else if (isCodexProject(pid)) {
          existing = readSidecarMeta(CODEX_SESSIONS_DIR, sid);
          if (patch.customName !== undefined) existing.customName = patch.customName;
          if (patch.tags !== undefined) existing.tags = patch.tags;
          if (patch.isFavorite !== undefined) existing.isFavorite = patch.isFavorite;
          if (patch.isDeleted !== undefined) existing.isDeleted = patch.isDeleted;
          existing.updatedAt = new Date().toISOString();
          writeSidecarMeta(CODEX_SESSIONS_DIR, sid, existing);
          // Invalidate codex cache entries for this session
          for (const [key] of sessionCache) {
            if (String(key).includes(sid)) sessionCache.delete(key);
          }
        } else {
          // Claude — find sidecar dir via session file or project dir
          const sessionFile = findSessionFile(pid, sid);
          let dir;
          if (sessionFile && typeof sessionFile === 'object') {
            dir = sessionFile.dir || path.dirname(sessionFile.file || '');
          } else if (typeof sessionFile === 'string') {
            dir = path.dirname(sessionFile);
          } else {
            dir = path.join(PROJECTS_DIR, pid);
          }
          existing = readSidecarMeta(dir, sid);
          if (patch.customName !== undefined) existing.customName = patch.customName;
          if (patch.tags !== undefined) existing.tags = patch.tags;
          if (patch.isFavorite !== undefined) existing.isFavorite = patch.isFavorite;
          if (patch.isDeleted !== undefined) existing.isDeleted = patch.isDeleted;
          existing.updatedAt = new Date().toISOString();
          writeSidecarMeta(dir, sid, existing);
          const cacheKey = path.join(dir, sid + '.jsonl');
          sessionCache.delete(cacheKey);
        }
        results.push({ projectId: pid, sessionId: sid, success: true });
      } catch (err) {
        results.push({ projectId: pid, sessionId: sid, success: false, error: err.message });
      }
    }

    res.json({
      results,
      successCount: results.filter(r => r.success).length,
      failCount: results.filter(r => !r.success).length,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 4. PUT /api/projects/:pid/sessions/:sid/meta
// ---------------------------------------------------------------------------
app.put('/api/projects/:pid/sessions/:sid/meta', (req, res) => {
  try {
    const pid = req.params.pid;
    const sid = req.params.sid;

    // Handle OpenCode sessions
    if (isOpenCodeProject(pid)) {
      const { customName, tags, isFavorite, isDeleted } = req.body;
      const existing = readOpenCodeSidecarMeta(sid);

      if (customName !== undefined) existing.customName = customName;
      if (tags !== undefined) existing.tags = tags;
      if (isFavorite !== undefined) existing.isFavorite = isFavorite;
      if (isDeleted !== undefined) existing.isDeleted = isDeleted;
      existing.updatedAt = new Date().toISOString();

      writeOpenCodeSidecarMeta(sid, existing);
      return res.json({ ok: true, meta: existing });
    }

    let sidecarDir;
    let cacheKey;

    if (isCodexProject(pid)) {
      const codexFile = findCodexSessionFile(sid);
      if (!codexFile) {
        return res.status(404).json({ error: 'Session not found' });
      }
      sidecarDir = CODEX_SESSIONS_DIR;
      cacheKey = 'codex:' + codexFile;
    } else {
      const sessionFile = findSessionFile(pid, sid);
      if (!sessionFile) {
        return res.status(404).json({ error: 'Session not found' });
      }
      sidecarDir = sessionFile.dir;
      cacheKey = sessionFile.file;
    }

    const { customName, tags, isFavorite, isDeleted } = req.body;
    const existing = readSidecarMeta(sidecarDir, sid);

    if (customName !== undefined) existing.customName = customName;
    if (tags !== undefined) existing.tags = tags;
    if (isFavorite !== undefined) existing.isFavorite = isFavorite;
    if (isDeleted !== undefined) existing.isDeleted = isDeleted;
    existing.updatedAt = new Date().toISOString();

    writeSidecarMeta(sidecarDir, sid, existing);

    // Invalidate cache for this session
    sessionCache.delete(cacheKey);

    res.json({ ok: true, meta: existing });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 5. GET /api/search?q=keyword&project=projectId
// ---------------------------------------------------------------------------
app.get('/api/search', (req, res) => {
  try {
    const query = (req.query.q || '').trim().toLowerCase();
    if (!query) {
      return res.status(400).json({ error: 'q parameter is required' });
    }

    const projectFilter = req.query.project || null;
    const MAX_RESULTS = 50;
    const results = [];

    const projectDirs = listProjectDirs();
    const targetDirs = projectFilter
      ? projectDirs.filter(p => p.dirName === projectFilter)
      : projectDirs;

    outer:
    for (const { dirName, dirPath } of targetDirs) {
      const projectPath = getProjectPath(dirPath);
      const projectName = projectPath || dirName.replace(/^-/, '/').replace(/-/g, '/');

      let files;
      try {
        files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
      } catch { continue; }

      for (const file of files) {
        if (results.length >= MAX_RESULTS) break outer;

        const sessionId = file.replace('.jsonl', '');
        const filePath = path.join(dirPath, file);
        let content;
        try { content = fs.readFileSync(filePath, 'utf-8'); } catch { continue; }

        // Get session display name
        const sidecar = readSidecarMeta(dirPath, sessionId);
        if (sidecar.isDeleted) continue;
        if (checkInternalContent(content)) continue;
        let sessionName = sidecar.customName || null;

        for (const line of content.split(/\r?\n/)) {
          if (results.length >= MAX_RESULTS) break;
          if (!line.trim()) continue;

          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          // Extract rename for session name fallback
          if (!sessionName && obj.type === 'system' && obj.subtype === 'local_command' &&
              typeof obj.content === 'string' && obj.content.includes('Session renamed to:')) {
            const match = obj.content.match(/Session renamed to:\s*(.+?)(?:<|$)/);
            if (match) sessionName = match[1].trim();
          }

          let searchText = null;

          if (obj.type === 'user' && obj.message && !obj.isMeta) {
            const c = obj.message.content;
            if (typeof c === 'string') {
              searchText = stripXmlTags(c);
            } else if (Array.isArray(c)) {
              searchText = stripXmlTags(
                c.filter(b => b.type === 'text').map(b => b.text).join('\n')
              );
            }
          } else if (obj.type === 'assistant' && obj.message) {
            const c = obj.message.content;
            if (Array.isArray(c)) {
              searchText = c
                .filter(b => b.type === 'text')
                .map(b => b.text)
                .join('\n');
            } else if (typeof c === 'string') {
              searchText = c;
            }
          }

          if (searchText) {
            const lowerText = searchText.toLowerCase();
            const idx = lowerText.indexOf(query);
            if (idx !== -1) {
              const contextStart = Math.max(0, idx - 50);
              const contextEnd = Math.min(searchText.length, idx + query.length + 50);
              const matchContext = (contextStart > 0 ? '...' : '') +
                searchText.substring(contextStart, contextEnd) +
                (contextEnd < searchText.length ? '...' : '');

              results.push({
                projectId: dirName,
                projectName,
                sessionId,
                sessionName: sessionName || sessionId.substring(0, 8),
                matchContext,
                timestamp: obj.timestamp || null,
              });
            }
          }
        }
      }
    }

    // Search Codex sessions
    if (results.length < MAX_RESULTS) {
      const codexProjects = getCodexProjects();
      const targetCodex = projectFilter
        ? codexProjects.filter(p => p.projectId === projectFilter)
        : codexProjects;

      outerCodex:
      for (const cp of targetCodex) {
        for (const sess of cp.sessions) {
          if (results.length >= MAX_RESULTS) break outerCodex;

          // Skip deleted Codex sessions
          const codexSidecar = readSidecarMeta(CODEX_SESSIONS_DIR, sess.sessionId);
          if (codexSidecar.isDeleted) continue;

          let content;
          try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

          for (const line of content.split(/\r?\n/)) {
            if (results.length >= MAX_RESULTS) break;
            if (!line.trim()) continue;

            let obj;
            try { obj = JSON.parse(line); } catch { continue; }

            if (obj.type !== 'event_msg' || !obj.payload) continue;
            const p = obj.payload;
            let searchText = null;

            if (p.type === 'user_message' && p.message) {
              searchText = typeof p.message === 'string' ? p.message : JSON.stringify(p.message);
            } else if (p.type === 'agent_message' && p.message) {
              searchText = typeof p.message === 'string' ? p.message : JSON.stringify(p.message);
            }

            if (searchText) {
              const lowerText = searchText.toLowerCase();
              const idx = lowerText.indexOf(query);
              if (idx !== -1) {
                const contextStart = Math.max(0, idx - 50);
                const contextEnd = Math.min(searchText.length, idx + query.length + 50);
                const matchContext = (contextStart > 0 ? '...' : '') +
                  searchText.substring(contextStart, contextEnd) +
                  (contextEnd < searchText.length ? '...' : '');

                results.push({
                  projectId: cp.projectId,
                  projectName: cp.projectPath,
                  sessionId: sess.sessionId,
                  sessionName: sess.displayName || sess.sessionId.substring(0, 8),
                  matchContext,
                  timestamp: obj.timestamp || null,
                });
              }
            }
          }
        }
      }
    }

    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 6. GET /api/stats?project=projectId
// ---------------------------------------------------------------------------
app.get('/api/stats', (req, res) => {
  try {
    const projectFilter = req.query.project || null;
    const geminiProjectFilter = projectFilter && projectFilter.startsWith('gemini:') ? projectFilter : null;
    const projectDirs = listProjectDirs();
    const targetDirs = projectFilter && !isCodexProject(projectFilter) && !geminiProjectFilter
      ? projectDirs.filter(p => p.dirName === projectFilter)
      : (!projectFilter ? projectDirs : []);

    const totalTokens = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
    let totalSessions = 0;
    let totalMessages = 0;

    const dailyMap = new Map(); // date string -> { input, output }
    const byProjectMap = new Map(); // projectId -> { projectName, input, output, source }
    const byModelMap = new Map(); // model -> { count, output }

    // Determine the 30-day window
    const now = new Date();
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    for (const { dirName, dirPath } of targetDirs) {
      const projectPath = getProjectPath(dirPath);
      const projectName = projectPath || dirName.replace(/^-/, '/').replace(/-/g, '/');

      let files;
      try {
        files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
      } catch { continue; }

      let projectInput = 0;
      let projectOutput = 0;
      let projectSessionCount = 0;

      for (const file of files) {
        const sessionId = file.replace('.jsonl', '');
        const sidecar = readSidecarMeta(dirPath, sessionId);
        if (sidecar.isDeleted) continue;

        const filePath = path.join(dirPath, file);
        let content;
        try { content = fs.readFileSync(filePath, 'utf-8'); } catch { continue; }
        if (checkInternalContent(content)) continue;

        let sessionHasMessages = false;

        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          // Count user + assistant messages
          if ((obj.type === 'user' && obj.message && !obj.isMeta) ||
              (obj.type === 'assistant' && obj.message)) {
            totalMessages++;
            sessionHasMessages = true;
          }

          // Aggregate usage from assistant messages
          if (obj.type === 'assistant' && obj.message && obj.message.usage) {
            const usage = obj.message.usage;
            const inputTok = usage.input_tokens || 0;
            const outputTok = usage.output_tokens || 0;
            const cachCreation = usage.cache_creation_input_tokens || 0;
            const cachRead = usage.cache_read_input_tokens || 0;

            totalTokens.input += inputTok;
            totalTokens.output += outputTok;
            totalTokens.cacheCreation += cachCreation;
            totalTokens.cacheRead += cachRead;

            projectInput += inputTok;
            projectOutput += outputTok;

            // Daily aggregation (last 30 days only)
            if (obj.timestamp) {
              const ts = new Date(obj.timestamp);
              if (ts >= thirtyDaysAgo) {
                const dateStr = ts.toISOString().split('T')[0];
                const existing = dailyMap.get(dateStr) || { input: 0, output: 0 };
                existing.input += inputTok;
                existing.output += outputTok;
                dailyMap.set(dateStr, existing);
              }
            }

            // By model
            const model = obj.message.model || 'unknown';
            const modelEntry = byModelMap.get(model) || { count: 0, input: 0, output: 0 };
            modelEntry.count += 1;
            modelEntry.input += inputTok;
            modelEntry.output += outputTok;
            byModelMap.set(model, modelEntry);
          }
        }

        if (sessionHasMessages) {
          projectSessionCount++;
        }
      }

      totalSessions += projectSessionCount;

      if (projectInput > 0 || projectOutput > 0) {
        byProjectMap.set(dirName, {
          projectId: dirName,
          projectName,
          input: projectInput,
          output: projectOutput,
          source: 'claude',
        });
      }
    }

    // Aggregate Codex stats
    const codexProjects = getCodexProjects();
    const targetCodexStats = projectFilter && !geminiProjectFilter
      ? codexProjects.filter(p => p.projectId === projectFilter)
      : (!projectFilter ? codexProjects : []);

    for (const cp of targetCodexStats) {
      let projectInput = 0;
      let projectOutput = 0;
      let projectSessionCount = 0;

      for (const sess of cp.sessions) {
        // Skip deleted Codex sessions
        const codexStatsSidecar = readSidecarMeta(CODEX_SESSIONS_DIR, sess.sessionId);
        if (codexStatsSidecar.isDeleted) continue;

        let content;
        try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

        let sessionHasMessages = false;

        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          if (obj.type === 'event_msg' && obj.payload) {
            const p = obj.payload;
            if (p.type === 'user_message' || p.type === 'agent_message') {
              totalMessages++;
              sessionHasMessages = true;
            }

            if (p.type === 'token_count' && p.info && p.info.total_token_usage) {
              const u = p.info.total_token_usage;
              const inputTok = u.input_tokens || 0;
              const outputTok = u.output_tokens || 0;
              const cachRead = u.cached_input_tokens || 0;

              totalTokens.input += inputTok;
              totalTokens.output += outputTok;
              totalTokens.cacheRead += cachRead;

              projectInput += inputTok;
              projectOutput += outputTok;

              // Daily aggregation
              if (obj.timestamp) {
                const ts = new Date(obj.timestamp);
                if (ts >= thirtyDaysAgo) {
                  const dateStr = ts.toISOString().split('T')[0];
                  const existing = dailyMap.get(dateStr) || { input: 0, output: 0 };
                  existing.input += inputTok;
                  existing.output += outputTok;
                  dailyMap.set(dateStr, existing);
                }
              }

              // By model
              const model = sess.model || 'unknown';
              const modelEntry = byModelMap.get(model) || { count: 0, input: 0, output: 0 };
              modelEntry.count += 1;
              modelEntry.input += inputTok;
              modelEntry.output += outputTok;
              byModelMap.set(model, modelEntry);
            }
          }
        }

        if (sessionHasMessages) {
          projectSessionCount++;
        }
      }

      totalSessions += projectSessionCount;

      if (projectInput > 0 || projectOutput > 0) {
        byProjectMap.set(cp.projectId, {
          projectId: cp.projectId,
          projectName: cp.projectPath,
          input: projectInput,
          output: projectOutput,
          source: 'codex',
        });
      }
    }

    // Aggregate Gemini stats
    if (!projectFilter || geminiProjectFilter) {
      const knownProjectPaths = collectKnownProjectPaths();
      const geminiProjectPathMap = buildGeminiProjectPathMap(knownProjectPaths);
      const geminiSessionFiles = findGeminiSessionFiles(GEMINI_TMP_DIR);

      for (const filePath of geminiSessionFiles) {
        let sessionData;
        try { sessionData = JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { continue; }

        const projectHash = sessionData.projectHash || null;
        const projectId = 'gemini:' + (projectHash || sessionData.sessionId || path.basename(filePath, '.json'));
        if (geminiProjectFilter && projectId !== geminiProjectFilter) continue;

        const projectPath = resolveGeminiProjectPath(projectHash, sessionData, knownProjectPaths, geminiProjectPathMap);
        const messages = Array.isArray(sessionData.messages) ? sessionData.messages : [];

        let projectInput = 0;
        let projectOutput = 0;
        let sessionHasMessages = false;

        for (const msg of messages) {
          if (msg.type === 'user' || msg.type === 'gemini') {
            totalMessages++;
            sessionHasMessages = true;
          }

          if (msg.type === 'gemini' && msg.tokens) {
            const tokens = msg.tokens;
            const inputTok = tokens.input || 0;
            const outputTok = tokens.output || 0;
            const cacheRead = tokens.cached || 0;

            totalTokens.input += inputTok;
            totalTokens.output += outputTok;
            totalTokens.cacheRead += cacheRead;

            projectInput += inputTok;
            projectOutput += outputTok;

            if (msg.timestamp) {
              const ts = new Date(msg.timestamp);
              if (ts >= thirtyDaysAgo) {
                const dateStr = ts.toISOString().split('T')[0];
                const existing = dailyMap.get(dateStr) || { input: 0, output: 0 };
                existing.input += inputTok;
                existing.output += outputTok;
                dailyMap.set(dateStr, existing);
              }
            }

            const model = msg.model || 'unknown';
            const modelEntry = byModelMap.get(model) || { count: 0, input: 0, output: 0 };
            modelEntry.count += 1;
            modelEntry.input += inputTok;
            modelEntry.output += outputTok;
            byModelMap.set(model, modelEntry);
          }
        }

        if (sessionHasMessages) {
          totalSessions++;
        }

        if (projectInput > 0 || projectOutput > 0) {
          const existingProject = byProjectMap.get(projectId);
          if (existingProject) {
            existingProject.input += projectInput;
            existingProject.output += projectOutput;
          } else {
            byProjectMap.set(projectId, {
              projectId,
              projectName: projectPath,
              input: projectInput,
              output: projectOutput,
              source: 'gemini',
            });
          }
        }
      }
    }

    // Build daily array sorted by date
    const daily = Array.from(dailyMap.entries())
      .map(([date, vals]) => ({ date, input: vals.input, output: vals.output }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // Build byProject array sorted by total descending
    const byProject = Array.from(byProjectMap.values())
      .sort((a, b) => (b.input + b.output) - (a.input + a.output));

    // Build byModel array sorted by count descending
    const byModel = Array.from(byModelMap.entries())
      .map(([model, vals]) => ({ model, count: vals.count, input: vals.input, output: vals.output }))
      .sort((a, b) => b.count - a.count);

    res.json({
      totalTokens,
      totalSessions,
      totalMessages,
      daily,
      byProject,
      byModel,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 7. GET /api/timeline?months=3
// ---------------------------------------------------------------------------
app.get('/api/timeline', (req, res) => {
  try {
    const months = Math.min(Math.max(parseInt(req.query.months, 10) || 3, 1), 12);
    const now = new Date();
    const endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startDate = new Date(endDate);
    startDate.setMonth(startDate.getMonth() - months);

    const projectDirs = listProjectDirs();
    const dayMap = new Map(); // "YYYY-MM-DD" -> { sessionCount, messageCount, totalTokens, sessions[] }

    for (const { dirName, dirPath } of projectDirs) {
      const projectPath = getProjectPath(dirPath);
      const projectName = normalizePath(projectPath || dirName.replace(/^-/, '/').replace(/-/g, '/'));
      const shortName = projectName;

      const sessions = scanProjectSessions(dirPath);

      for (const session of sessions) {
        // Use the session's created date to place it on the timeline
        const dateStr = session.created
          ? new Date(session.created).toISOString().split('T')[0]
          : (session.modified ? new Date(session.modified).toISOString().split('T')[0] : null);
        if (!dateStr) continue;

        const sessionDate = new Date(dateStr);
        if (sessionDate < startDate || sessionDate > endDate) continue;

        if (!dayMap.has(dateStr)) {
          dayMap.set(dateStr, { sessionCount: 0, messageCount: 0, totalTokens: 0, sessions: [] });
        }
        const day = dayMap.get(dateStr);
        day.sessionCount++;
        day.messageCount += session.messageCount || 0;
        day.sessions.push({
          sessionId: session.sessionId,
          projectId: dirName,
          projectName: shortName,
          title: session.customName || session.displayName || 'Untitled',
          messageCount: session.messageCount || 0,
        });
      }
    }

    // Add Codex sessions to the timeline
    const codexProjectsTimeline = getCodexProjects();
    for (const cp of codexProjectsTimeline) {
      const shortName = normalizePath(cp.projectPath);

      for (const sess of cp.sessions) {
        const meta = extractCodexSessionMeta(sess.filePath, sess.sessionId, sess.displayName);
        if (!meta || meta.messageCount === 0 || meta.isDeleted) continue;

        const dateStr = meta.created
          ? new Date(meta.created).toISOString().split('T')[0]
          : (meta.modified ? new Date(meta.modified).toISOString().split('T')[0] : null);
        if (!dateStr) continue;

        const sessionDate = new Date(dateStr);
        if (sessionDate < startDate || sessionDate > endDate) continue;

        if (!dayMap.has(dateStr)) {
          dayMap.set(dateStr, { sessionCount: 0, messageCount: 0, totalTokens: 0, sessions: [] });
        }
        const day = dayMap.get(dateStr);
        day.sessionCount++;
        day.messageCount += meta.messageCount || 0;
        day.sessions.push({
          sessionId: sess.sessionId,
          projectId: cp.projectId,
          projectName: shortName,
          title: meta.displayName || 'Untitled',
          messageCount: meta.messageCount || 0,
        });
      }
    }

    // Aggregate token usage per day by scanning JSONL files
    for (const { dirPath } of projectDirs) {
      let files;
      try {
        files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
      } catch { continue; }

      for (const file of files) {
        const timelineSessionId = file.replace('.jsonl', '');
        const timelineSidecar = readSidecarMeta(dirPath, timelineSessionId);
        if (timelineSidecar.isDeleted) continue;

        const filePath = path.join(dirPath, file);
        let content;
        try { content = fs.readFileSync(filePath, 'utf-8'); } catch { continue; }
        if (checkInternalContent(content)) continue;

        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          if (obj.type === 'assistant' && obj.message && obj.message.usage && obj.timestamp) {
            const ts = new Date(obj.timestamp);
            if (ts < startDate || ts > endDate) continue;
            const dateStr = ts.toISOString().split('T')[0];
            if (dayMap.has(dateStr)) {
              const usage = obj.message.usage;
              dayMap.get(dateStr).totalTokens += (usage.input_tokens || 0) + (usage.output_tokens || 0);
            }
          }
        }
      }
    }

    const days = Array.from(dayMap.entries())
      .map(([date, data]) => ({ date, ...data }))
      .sort((a, b) => a.date.localeCompare(b.date));

    res.json({
      days,
      startDate: startDate.toISOString().split('T')[0],
      endDate: endDate.toISOString().split('T')[0],
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 8. GET /api/tags
// ---------------------------------------------------------------------------
app.get('/api/tags', (req, res) => {
  try {
    const allTags = new Set();
    const projectDirs = listProjectDirs();

    for (const { dirPath } of projectDirs) {
      const metaDir = path.join(dirPath, 'session-meta');
      let metaFiles;
      try {
        metaFiles = fs.readdirSync(metaDir).filter(f => f.endsWith('.json'));
      } catch { continue; }

      for (const mf of metaFiles) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(metaDir, mf), 'utf-8'));
          if (Array.isArray(meta.tags)) {
            for (const tag of meta.tags) {
              if (typeof tag === 'string' && tag.trim()) {
                allTags.add(tag.trim());
              }
            }
          }
        } catch { /* ignore */ }
      }
    }

    res.json({ tags: Array.from(allTags).sort() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 9. GET /api/prompts
// ---------------------------------------------------------------------------
app.get('/api/prompts', (req, res) => {
  try {
    const projectFilter = req.query.project || null;
    const sessionFilter = req.query.session || null;
    const page = parseInt(req.query.page, 10) || 1;
    const pageSize = parseInt(req.query.pageSize, 10) || 50;

    const projectDirs = listProjectDirs();
    const targetDirs = projectFilter
      ? projectDirs.filter(p => p.dirName === projectFilter)
      : projectDirs;

    const allPrompts = [];

    for (const { dirName, dirPath } of targetDirs) {
      const projectPath = getProjectPath(dirPath);
      const projectName = projectPath || dirName.replace(/^-/, '/').replace(/-/g, '/');

      let files;
      try {
        files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
      } catch { continue; }

      if (sessionFilter) {
        files = files.filter(f => f === `${sessionFilter}.jsonl`);
      }

      for (const file of files) {
        const sessionId = file.replace('.jsonl', '');
        const filePath = path.join(dirPath, file);
        let content;
        try { content = fs.readFileSync(filePath, 'utf-8'); } catch { continue; }
        if (checkInternalContent(content)) continue;

        // Get session display name
        const sidecar = readSidecarMeta(dirPath, sessionId);
        let sessionName = sidecar.customName || null;

        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;

          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          if (!sessionName && obj.type === 'system' && obj.subtype === 'local_command' &&
              typeof obj.content === 'string' && obj.content.includes('Session renamed to:')) {
             const match = obj.content.match(/Session renamed to:\\s*(.+?)(?:<|$)/);
             if (match) sessionName = match[1].trim();
          }

          if (obj.type === 'user' && obj.message && !obj.isMeta) {
            let text = null;
            const c = obj.message.content;
            if (typeof c === 'string') {
              text = stripXmlTags(c);
            } else if (Array.isArray(c)) {
              text = stripXmlTags(
                c.filter(b => b.type === 'text').map(b => b.text).join('\n')
              );
            }

            if (text) {
              allPrompts.push({
                projectId: dirName,
                projectName,
                sessionId,
                sessionName: sessionName || sessionId.substring(0, 8),
                text,
                timestamp: obj.timestamp || null,
              });
            }
          }
        }
      }
    }

    // Add Codex prompts
    const codexProjectsPrompts = getCodexProjects();
    const targetCodexPrompts = projectFilter
      ? codexProjectsPrompts.filter(p => p.projectId === projectFilter)
      : codexProjectsPrompts;

    for (const cp of targetCodexPrompts) {
      for (const sess of cp.sessions) {
        if (sessionFilter && sess.sessionId !== sessionFilter) continue;

        let content;
        try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          if (obj.type === 'event_msg' && obj.payload && obj.payload.type === 'user_message') {
            const text = typeof obj.payload.message === 'string'
              ? obj.payload.message
              : JSON.stringify(obj.payload.message);
            if (text) {
              allPrompts.push({
                projectId: cp.projectId,
                projectName: cp.projectPath,
                sessionId: sess.sessionId,
                sessionName: sess.displayName || sess.sessionId.substring(0, 8),
                text,
                timestamp: obj.timestamp || null,
              });
            }
          }
        }
      }
    }

    // Sort globally by timestamp, newest first
    allPrompts.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));

    const total = allPrompts.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const paginated = allPrompts.slice((page - 1) * pageSize, page * pageSize);

    res.json({
      prompts: paginated,
      total,
      page,
      pageSize,
      totalPages
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ===========================================================================
// POST /api/open-terminal — 在系统终端中打开会话
// ===========================================================================

/**
 * 在系统终端中执行指定命令，跨平台支持 Windows / macOS / Linux。
 * 终端进程独立于 Node 服务运行（detached + unref）。
 * @param {string} projectPath - 项目目录绝对路径（WSL 场景为发行版内的 Linux 路径）
 * @param {string} command - 要在终端中执行的 CLI 命令
 * @param {string} [wslDistro] - 若指定，则在该 WSL 发行版内执行命令
 */
function openTerminalWithCommand(projectPath, command, wslDistro) {
  const platform = process.platform;
  if (platform === 'win32') {
    if (wslDistro) {
      // WSL：通过 wsl.exe 进入发行版，--cd 切到 Linux 工作目录后执行命令；cmd /k 保持窗口
      const wslCmd = `wsl.exe -d ${wslDistro} --cd "${projectPath}" -- ${command}`;
      exec(`start "CLI History Hub" cmd /k "${wslCmd}"`, { windowsHide: false });
      return;
    }
    // Windows：使用 start 命令打开新窗口并执行命令
    // 直接使用 start 命令，不需要嵌套 cmd.exe
    const cmd = `start "CLI History Hub" cmd /k "cd /d "${projectPath}" && ${command}"`;
    exec(cmd, { windowsHide: false });
  } else if (platform === 'darwin') {
    // macOS：用 osascript 调用 Terminal.app 执行脚本
    const escapedPath = projectPath.replace(/'/g, "\\'");
    const script = `tell application "Terminal" to do script "cd '${escapedPath}' && ${command}"`;
    spawn('osascript', ['-e', script], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } else {
    // Linux：用 x-terminal-emulator 打开终端
    const escapedPath = projectPath.replace(/'/g, "\\'");
    spawn('x-terminal-emulator', ['-e', `bash -c "cd '${escapedPath}' && ${command}; exec bash"`], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  }
}

app.post('/api/open-terminal', (req, res) => {
  try {
    const { projectId, sessionId } = req.body;
    if (!projectId || !sessionId) {
      return res.status(400).json({ error: 'Missing projectId or sessionId' });
    }

    // sessionId 安全校验：只允许字母、数字、横杠、下划线、点号
    if (!/^[a-zA-Z0-9\-_.]+$/.test(sessionId)) {
      return res.status(400).json({ error: 'Invalid sessionId format' });
    }

    let projectPath;
    let command;
    let wslDistro = null;

    if (isCodexProject(projectId)) {
      // Codex 项目：从缓存中查找 projectPath 和会话文件
      const codexProjects = getCodexProjects();
      const cp = codexProjects.find(p => p.projectId === projectId);
      if (!cp || !cp.projectPath) {
        return res.status(404).json({ error: 'Codex project not found' });
      }
      projectPath = cp.projectPath;
      // 从会话文件中读取 Codex CLI 需要的真实 session ID（payload.id）
      const sess = cp.sessions.find(s => s.sessionId === sessionId);
      let realSessionId = sessionId;
      if (sess && sess.filePath) {
        const head = readCodexSessionHead(sess.filePath);
        if (head && head.id) {
          realSessionId = head.id;
        }
      }
      command = `codex resume ${realSessionId}`;
    } else if (isOpenCodeProject(projectId)) {
      // OpenCode 项目：从数据库获取项目路径
      const opencodeProjects = getOpenCodeProjects();
      const op = opencodeProjects.find(p => p.projectId === projectId);
      if (!op || !op.projectPath) {
        return res.status(404).json({ error: 'OpenCode project not found' });
      }
      projectPath = op.projectPath;
      command = `opencode -s ${sessionId}`;
    } else {
      // Claude 项目：查找会话文件所在的目录（支持合并项目和 WSL）
      const sessionFile = findSessionFile(projectId, sessionId);
      const dirPath = sessionFile ? sessionFile.dir : path.join(PROJECTS_DIR, projectId);
      console.log('[open-terminal] Claude project dirPath:', dirPath);
      wslDistro = getWslDistroFromDir(dirPath);
      projectPath = getProjectPath(dirPath);
      console.log('[open-terminal] getProjectPath result:', projectPath, '| wslDistro:', wslDistro);

      if (wslDistro) {
        // WSL：projectPath 是发行版内的 Linux 路径（来自 JSONL 的 cwd）
        // 无法从 cwd 取到时，从目录名推断 Linux 路径（如 -home-banlan-x -> /home/banlan/x）
        if (!projectPath) {
          projectPath = projectId.replace(/^-/, '/').replace(/-/g, '/');
        }
        command = `claude --resume ${sessionId}`;
        // Linux 路径无法用 fs.existsSync 在 Windows 侧校验；会话文件已由 findSessionFile 确认存在
        console.log('[open-terminal] WSL resume | distro:', wslDistro, '| cwd:', projectPath, '| command:', command);
        openTerminalWithCommand(projectPath, command, wslDistro);
        return res.json({ ok: true });
      }

      // 如果从 JSONL 文件中无法获取 cwd，则从目录名推断
      if (!projectPath) {
        // 目录名格式: D--Documents-Intellij-Project-CS-course-selection-system
        // 转换为: D:\Documents\Intellij-Project\CS\course-selection-system
        let inferred = projectId;
        // 处理盘符（如 D- 变为 D:\）
        if (/^[A-Z]-/.test(inferred)) {
          inferred = inferred.charAt(0) + ':\\' + inferred.substring(2);
        }
        // 将剩余的 - 替换为 \
        inferred = inferred.replace(/-/g, '\\');
        projectPath = inferred;
        console.log('[open-terminal] Inferred path:', projectPath);
      }

      if (!projectPath) {
        return res.status(404).json({ error: 'Project path not found' });
      }
      command = `claude --resume ${sessionId}`;
    }

    // 校验项目目录是否存在
    if (!fs.existsSync(projectPath)) {
      return res.status(404).json({ error: `Project directory does not exist: ${projectPath}` });
    }

    console.log('[open-terminal] projectPath:', projectPath, '| command:', command);
    openTerminalWithCommand(projectPath, command);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/resume-command?projectId=xxx&sessionId=yyy
// ---------------------------------------------------------------------------
app.get('/api/resume-command', (req, res) => {
  try {
    const { projectId, sessionId } = req.query;
    if (!projectId || !sessionId) {
      return res.status(400).json({ error: 'Missing projectId or sessionId' });
    }

    let command;

    if (isCodexProject(projectId)) {
      const codexProjects = getCodexProjects();
      const cp = codexProjects.find(p => p.projectId === projectId);
      if (!cp) return res.status(404).json({ error: 'Codex project not found' });
      const sess = cp.sessions.find(s => s.sessionId === sessionId);
      let realSessionId = sessionId;
      if (sess && sess.filePath) {
        const head = readCodexSessionHead(sess.filePath);
        if (head && head.id) realSessionId = head.id;
      }
      command = `codex resume ${realSessionId}`;
    } else if (isOpenCodeProject(projectId)) {
      command = `opencode -s ${sessionId}`;
    } else {
      command = `claude --resume ${sessionId}`;
    }

    res.json({ command });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/projects/:pid/export — 导出项目所有会话为 zip
// ---------------------------------------------------------------------------
const AdmZip = require('adm-zip');

app.get('/api/projects/:pid/export', async (req, res) => {
  try {
    const pid = req.params.pid;
    let sessions = [];

    // 获取会话列表
    if (isCodexProject(pid)) {
      const codexProjects = getCodexProjects();
      const cp = codexProjects.find(p => p.projectId === pid);
      if (!cp) return res.status(404).json({ error: 'Project not found' });
      sessions = cp.sessions.filter(s => {
        const meta = extractCodexSessionMeta(s.filePath, s.sessionId, s.displayName);
        return meta && meta.messageCount > 0 && !meta.isDeleted;
      }).map(s => s.sessionId);
    } else if (isOpenCodeProject(pid)) {
      const opencodeProjects = getOpenCodeProjects();
      const op = opencodeProjects.find(p => p.projectId === pid);
      if (!op) return res.status(404).json({ error: 'Project not found' });
      sessions = op.sessions.filter(s => {
        const meta = readOpenCodeSidecarMeta(s.sessionId);
        return !meta.isDeleted;
      }).map(s => s.sessionId);
    } else {
      const projectDir = path.join(PROJECTS_DIR, pid);
      if (!fs.existsSync(projectDir)) return res.status(404).json({ error: 'Project not found' });
      const files = fs.readdirSync(projectDir).filter(f => f.endsWith('.jsonl'));
      sessions = files.map(f => f.replace('.jsonl', ''));
    }

    if (sessions.length === 0) {
      return res.status(404).json({ error: 'No sessions found' });
    }

    const format = req.query.format || 'json';
    const zip = new AdmZip();

    // 添加每个会话
    for (const sid of sessions) {
      let content = null;
      let filename = `${sid}.${format === 'markdown' ? 'md' : 'json'}`;

      if (format === 'markdown') {
        // Markdown 格式
        if (isCodexProject(pid)) {
          content = buildCodexMarkdown(sid);
        } else if (isOpenCodeProject(pid)) {
          content = buildOpenCodeMarkdown(sid);
        } else {
          content = buildClaudeMarkdown(pid, sid);
        }
      } else {
        // JSON 格式
        if (isCodexProject(pid)) {
          const filePath = findCodexSessionFile(sid);
          if (filePath && fs.existsSync(filePath)) {
            content = fs.readFileSync(filePath, 'utf-8');
          }
        } else if (isOpenCodeProject(pid)) {
          const data = getOpenCodeSessionMessages(sid);
          if (data) {
            content = JSON.stringify(data, null, 2);
          }
        } else {
          const jsonlPath = path.join(PROJECTS_DIR, pid, `${sid}.jsonl`);
          if (fs.existsSync(jsonlPath)) {
            content = fs.readFileSync(jsonlPath, 'utf-8');
          }
        }
      }

      if (content) {
        zip.addFile(filename, Buffer.from(content, 'utf-8'));
      }
    }

    // 设置响应头
    const projectName = pid.replace(/[\/\\:]/g, '-').substring(0, 50);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${projectName}-sessions.zip"`);

    // 发送 zip
    const zipBuffer = zip.toBuffer();
    res.send(zipBuffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 辅助函数：构建 Claude 会话的 Markdown
function buildClaudeMarkdown(pid, sid) {
  const jsonlPath = path.join(PROJECTS_DIR, pid, `${sid}.jsonl`);
  if (!fs.existsSync(jsonlPath)) return null;

  const { messages, customNameFromJsonl } = parseSessionMessages(jsonlPath);
  const sidecar = readSidecarMeta(path.join(PROJECTS_DIR, pid), sid);
  const title = sidecar.customName || customNameFromJsonl || sid;

  const lines = [];
  lines.push('# Session: ' + title);
  lines.push('---');
  lines.push('');

  messages.forEach(function (msg) {
    if (msg.type === 'user') {
      lines.push('## User');
      lines.push('');
      lines.push(msg.text || '');
      lines.push('');
    } else if (msg.type === 'assistant') {
      var modelLabel = msg.model || 'Claude';
      lines.push('## Assistant (' + modelLabel + ')');
      lines.push('');

      if (msg.blocks && msg.blocks.length > 0) {
        msg.blocks.forEach(function (block) {
          if (block.type === 'text') {
            lines.push(block.text || '');
            lines.push('');
          } else if (block.type === 'thinking') {
            lines.push('> *[Thinking]*: ' + (block.text || '').substring(0, 200) + '...');
            lines.push('');
          } else if (block.type === 'tool_use') {
            lines.push('> *[Tool: ' + (block.name || 'unknown') + ']*');
            lines.push('');
          }
        });
      }
    }
  });

  return lines.join('\n');
}

// 辅助函数：构建 OpenCode 会话的 Markdown
function buildOpenCodeMarkdown(sid) {
  const data = getOpenCodeSessionMessages(sid);
  if (!data) return null;

  const title = data.customName || data.title || sid;
  const lines = [];
  lines.push('# Session: ' + title);
  lines.push('---');
  lines.push('');

  (data.messages || []).forEach(function (msg) {
    var isUser = msg.role === 'user';
    if (isUser) {
      lines.push('## User');
      lines.push('');
    } else {
      var modelStr = msg.modelID || data.model?.modelID || 'Assistant';
      lines.push('## Assistant (' + modelStr + ')');
      lines.push('');
    }

    (msg.parts || []).forEach(function (part) {
      if (part.type === 'text' && part.text) {
        lines.push(part.text);
        lines.push('');
      } else if (part.type === 'reasoning' && part.text) {
        lines.push('> *[Thinking]*: ' + part.text.substring(0, 200) + '...');
        lines.push('');
      } else if (part.type === 'tool' && part.tool) {
        lines.push('> *[Tool: ' + part.tool + ']*');
        lines.push('');
      }
    });
  });

  return lines.join('\n');
}

// 辅助函数：构建 Codex 会话的 Markdown
function buildCodexMarkdown(sid) {
  const filePath = findCodexSessionFile(sid);
  if (!filePath || !fs.existsSync(filePath)) return null;

  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = [];
  lines.push('# Session: ' + sid);
  lines.push('---');
  lines.push('');

  content.split(/\r?\n/).forEach(function (line) {
    if (!line.trim()) return;
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'event_msg' && obj.payload) {
        var p = obj.payload;
        if (p.type === 'user_message') {
          lines.push('## User');
          lines.push('');
          lines.push(typeof p.message === 'string' ? p.message : JSON.stringify(p.message));
          lines.push('');
        } else if (p.type === 'agent_message') {
          lines.push('## Assistant');
          lines.push('');
          lines.push(typeof p.message === 'string' ? p.message : JSON.stringify(p.message));
          lines.push('');
        }
      }
    } catch { /* ignore */ }
  });

  return lines.join('\n');
}

// ===========================================================================
// Start server
// ===========================================================================
app.listen(PORT, () => {
  console.log(`CLI History Hub running at http://localhost:${PORT}`);
  console.log(`Reading data from: ${CLAUDE_DIR}`);
  if (fs.existsSync(CODEX_DIR)) {
    console.log(`Reading Codex data from: ${CODEX_DIR}`);
  }
  if (fs.existsSync(OPENCODE_DB_PATH)) {
    console.log(`Reading OpenCode data from: ${OPENCODE_DB_PATH}`);
  }
  // 初始化合并项目 ID 映射
  getMergedProjects();
});
