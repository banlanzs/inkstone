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
const CODEX_ARCHIVED_SESSIONS_DIR = path.join(CODEX_DIR, 'archived_sessions');
const CODEX_INDEX_PATH = path.join(CODEX_DIR, 'session_index.jsonl');
// Codex rollout 文件名形如 rollout-<timestamp>-<uuid>.jsonl，其中时间戳段
// 可能含多个连字符（如 2026-01-08T19-39-36），需用 UUID 正则精确提取会话 ID。
const CODEX_UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
const GEMINI_DIR = path.join(os.homedir(), '.gemini');
const GEMINI_TMP_DIR = path.join(GEMINI_DIR, 'tmp');
const GEMINI_PROJECTS_PATH = path.join(GEMINI_DIR, 'projects.json');
const OPENCODE_DB_PATH = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
const OPENCODE_SESSION_META_DIR = path.join(os.homedir(), '.local', 'share', 'opencode', 'storage', 'session-meta');
// Reasonix (DeepSeek-Reasonix Go v1.8.1+): Windows 使用 %APPDATA%\reasonix，macOS/Linux 使用 ~/.reasonix
const REASONIX_DIR = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'reasonix')
  : path.join(os.homedir(), '.reasonix');
const REASONIX_SESSIONS_DIR = path.join(REASONIX_DIR, 'sessions');
const REASONIX_PROJECTS_DIR = path.join(REASONIX_DIR, 'projects');
const REASONIX_LEGACY_DIR = path.join(os.homedir(), '.reasonix'); // legacy 0.x（TS 版）目录
const REASONIX_SESSION_META_DIR = path.join(REASONIX_DIR, 'session-meta');
// Oh My PI (omp): 会话存储在 ~/.omp/agent/sessions/<cwd编码目录>/<时间戳>_<uuidv7>.jsonl
const OMP_DIR = path.join(os.homedir(), '.omp');
const OMP_SESSIONS_DIR = path.join(OMP_DIR, 'agent', 'sessions');
const OMP_SESSION_META_DIR = path.join(OMP_SESSIONS_DIR, 'session-meta');
// pi coding agent: 会话存储在 ~/.pi/agent/sessions/<cwd编码目录>/<时间戳>_<uuid>.jsonl
// （与 omp 同源格式；目录编码一致，可复用 decodeOmpDirName）
const PI_DIR = path.join(os.homedir(), '.pi');
const PI_SESSIONS_DIR = path.join(PI_DIR, 'agent', 'sessions');
const PI_SESSION_META_DIR = path.join(PI_SESSIONS_DIR, 'session-meta');
// DeepSeek Harness (dsh): 会话存储在 ~/.dsh/sessions/<projectKey>/<sessionId>/session.jsonl.zstd
// （zstd 解码依赖 Node >= 22.2 的 node:zlib；旧版本下该数据源自动停用）
const DSH_DIR = path.join(os.homedir(), '.dsh');
const DSH_SESSIONS_DIR = path.join(DSH_DIR, 'sessions');
const DSH_SESSION_META_DIR = path.join(DSH_SESSIONS_DIR, 'session-meta');
const INKSTONE_CACHE_DIR = path.join(os.homedir(), '.inkstone');
const WSL_PROJECTS_CACHE_PATH = path.join(INKSTONE_CACHE_DIR, 'wsl-projects.json');
const SESSION_META_CACHE_PATH = path.join(INKSTONE_CACHE_DIR, 'session-meta-cache.json');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// In-memory cache: keyed by absolute file path, stores { mtime, data }
// ---------------------------------------------------------------------------
const sessionCache = new Map();

// ---------------------------------------------------------------------------
// sessionCache 持久化：重启后仍能命中元数据缓存（避免冷启动全量重扫）
// 写入策略：set 后标记 dirty → 2s 防抖落盘 → 进程退出时同步写入
// ---------------------------------------------------------------------------
const SESSION_CACHE_SAVE_DELAY = 2000;
let sessionCacheDirty = false;
let sessionCacheSaveTimer = null;

function loadSessionMetaCache() {
  try {
    if (!fs.existsSync(SESSION_META_CACHE_PATH)) return;
    const raw = fs.readFileSync(SESSION_META_CACHE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const key of Object.keys(parsed)) {
        const value = parsed[key];
        // omp/pi 持久化时剥离了 entries（完整消息），加载后缺失需重新解析
        if ((key.startsWith('omp:') || key.startsWith('pi:') || key.startsWith('dsh:')) && value && value.data && !value.data.entries) {
          continue;
        }
        // 绕过拦截器，避免恢复 1178 个条目时触发 1178 次 scheduleSessionCacheSave
        _sessionCacheSet(key, value);
      }
    }
  } catch { /* cache 文件缺失或损坏时忽略 */ }
}

function scheduleSessionCacheSave() {
  sessionCacheDirty = true;
  if (sessionCacheSaveTimer) clearTimeout(sessionCacheSaveTimer);
  sessionCacheSaveTimer = setTimeout(saveSessionMetaCache, SESSION_CACHE_SAVE_DELAY);
  if (sessionCacheSaveTimer.unref) sessionCacheSaveTimer.unref();
}

function saveSessionMetaCache() {
  if (!sessionCacheDirty) return;
  try {
    if (!fs.existsSync(INKSTONE_CACHE_DIR)) {
      fs.mkdirSync(INKSTONE_CACHE_DIR, { recursive: true });
    }
    const obj = {};
    for (const [key, value] of sessionCache) {
      // omp/pi/dsh 缓存含完整消息 entries（单个可达 6MB），持久化只存元数据
      if ((key.startsWith('omp:') || key.startsWith('pi:') || key.startsWith('dsh:')) && value && value.data) {
        const metaOnly = Object.assign({}, value);
        metaOnly.data = Object.assign({}, value.data);
        delete metaOnly.data.entries;
        delete metaOnly.data.events; // dsh 缓存字段为 events
        obj[key] = metaOnly;
        continue;
      }
      obj[key] = value;
    }
    fs.writeFileSync(SESSION_META_CACHE_PATH, JSON.stringify(obj));
    sessionCacheDirty = false;
  } catch { /* 落盘失败不影响运行 */ }
}

// 拦截 set/delete，置脏并调度防抖落盘
const _sessionCacheSet = sessionCache.set.bind(sessionCache);
const _sessionCacheDelete = sessionCache.delete.bind(sessionCache);
sessionCache.set = function (key, value) {
  _sessionCacheSet(key, value);
  scheduleSessionCacheSave();
  return this;
};
sessionCache.delete = function (key) {
  const result = _sessionCacheDelete(key);
  scheduleSessionCacheSave();
  return result;
};

loadSessionMetaCache();
process.on('exit', () => saveSessionMetaCache());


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
// List Claude project directories from WSL distributions
// 缓存策略：持久化到文件 + 5min 内存 TTL + 过期后后台异步刷新
// ---------------------------------------------------------------------------
let wslProjectDirsCache = null;
let wslProjectDirsCacheTime = 0;
const WSL_CACHE_TTL = 300000; // 5 minutes
let wslRefreshInProgress = false;

function loadWslProjectsCache() {
  try {
    if (!fs.existsSync(WSL_PROJECTS_CACHE_PATH)) return null;
    const raw = fs.readFileSync(WSL_PROJECTS_CACHE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.projects)) {
      return parsed;
    }
  } catch { /* ignore */ }
  return null;
}

function saveWslProjectsCache(projects) {
  try {
    if (!fs.existsSync(INKSTONE_CACHE_DIR)) {
      fs.mkdirSync(INKSTONE_CACHE_DIR, { recursive: true });
    }
    fs.writeFileSync(WSL_PROJECTS_CACHE_PATH, JSON.stringify({
      timestamp: Date.now(),
      projects,
    }));
  } catch { /* 落盘失败不影响运行 */ }
}

function scanWslProjects() {
  const results = [];
  let distros = [];
  try {
    const output = execSync('wsl.exe -l -q', { encoding: 'utf-16le', timeout: 5000 });
    const NUL = String.fromCharCode(0);
    distros = output.split(NUL).join('').split(/\r?\n/).map(d => d.trim()).filter(Boolean);
  } catch { /* WSL not available */ }

  for (const distro of distros) {
    // docker-desktop 没有 /home/ 目录，跳过节省 9P 遍历
    if (distro === 'docker-desktop' || distro === 'docker-desktop-data') continue;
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
  return results;
}

function _refreshWslCache() {
  if (wslRefreshInProgress) return;
  wslRefreshInProgress = true;
  // 子进程执行扫描，主进程事件循环零阻塞（9P 遍历可达 3.8s）
  const script = `
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const { execSync } = require('child_process');
    const results = [];
    let distros = [];
    try {
      const output = execSync('wsl.exe -l -q', { encoding: 'utf-16le', timeout: 5000 });
      const NUL = String.fromCharCode(0);
      distros = output.split(NUL).join('').split(/\\r?\\n/).map(d => d.trim()).filter(Boolean);
    } catch {}
    for (const distro of distros) {
      if (distro === 'docker-desktop' || distro === 'docker-desktop-data') continue;
      const homeDir = path.join('//wsl.localhost/' + distro, 'home');
      try {
        const users = fs.readdirSync(homeDir, { withFileTypes: true }).filter(u => u.isDirectory());
        for (const user of users) {
          const projectsDir = path.join(homeDir, user.name, '.claude', 'projects');
          try {
            const entries = fs.readdirSync(projectsDir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.'));
            for (const entry of entries) {
              results.push({ dirName: entry.name, dirPath: path.join(projectsDir, entry.name), distroName: distro });
            }
          } catch {}
        }
      } catch {}
    }
    const cacheDir = path.join(os.homedir(), '.inkstone');
    try {
      if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'wsl-projects.json'),
        JSON.stringify({ timestamp: Date.now(), projects: results }));
    } catch {}
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  child.on('exit', () => {
    wslRefreshInProgress = false;
    const fc = loadWslProjectsCache();
    if (fc && Array.isArray(fc.projects)) {
      wslProjectDirsCache = fc.projects;
      wslProjectDirsCacheTime = Date.now();
    }
  });
  child.on('error', () => { wslRefreshInProgress = false; });
}

function listWslProjectDirs() {
  const now = Date.now();

  // 内存缓存有效 → 直接返回
  if (wslProjectDirsCache && now - wslProjectDirsCacheTime < WSL_CACHE_TTL) {
    return wslProjectDirsCache;
  }

  // 尝试从文件缓存加载（冷启动时快速恢复）
  const fileCache = loadWslProjectsCache();
  if (fileCache && Array.isArray(fileCache.projects) && fileCache.projects.length > 0) {
    wslProjectDirsCache = fileCache.projects;
    wslProjectDirsCacheTime = now;
    // 文件缓存可能有 5min 以上的延迟，在后台异步刷新使下次请求命中
    _refreshWslCache();
    return wslProjectDirsCache;
  }

  // 纯冷启动（无文件缓存）→ 同步扫描（不可避免，但后续请求走缓存）
  const projects = scanWslProjects();
  wslProjectDirsCache = projects;
  wslProjectDirsCacheTime = now;
  saveWslProjectsCache(projects);
  return projects;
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
 * Extract session ID (UUID) from a Codex rollout filename.
 * Filenames look like rollout-<timestamp>-<uuid>.jsonl, where the timestamp
 * segment itself contains hyphens (e.g. 2026-01-08T19-39-36), so we locate the
 * UUID directly rather than splitting on the 'rollout-' prefix.
 */
function codexSessionIdFromPath(filePath) {
  const base = path.basename(filePath, '.jsonl');
  const match = base.match(CODEX_UUID_RE);
  return match ? match[0] : base;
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
    let isSubagent = false;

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
        // Detect subagent sessions (guardian/delegated — internal traces, not
        // user conversations) so they can be filtered out at the list level.
        const src = obj.payload.source;
        if (src && typeof src === 'object' && src.subagent) {
          isSubagent = true;
          break;
        }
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

    const head = { id, cwd, model, cli_version: cliVersion, isSubagent };
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, data: head });
    return head;
  } catch { /* ignore */ }
  return null;
}

/**
 * List Codex sessions grouped by cwd (project).
 * Returns an array of { projectId, projectPath, sessions[] }.
 * Each session: { sessionId, filePath, displayName, modified, ... }
 *
 * Scans both the active `sessions/` and the `archived_sessions/` roots. A
 * session can exist in both (the archived copy is older); the active copy wins.
 */
function listCodexProjects() {
  const roots = [CODEX_SESSIONS_DIR, CODEX_ARCHIVED_SESSIONS_DIR];
  const exists = roots.filter((root) => fs.existsSync(root));
  if (exists.length === 0) return [];

  const indexMap = readCodexSessionIndex();
  const projectMap = new Map(); // cwd -> { sessions[] }
  const seenSessionIds = new Set(); // prefer active copy over archived

  for (const root of exists) {
    const files = findCodexJsonlFiles(root);
    for (const filePath of files) {
      const head = readCodexSessionHead(filePath);
      if (!head || head.isSubagent) continue; // skip internal subagent traces
      // Prefer the authoritative session id from session_meta; fall back to the
      // UUID parsed from the rollout filename.
      const sessionId = head.id || codexSessionIdFromPath(filePath);
      if (seenSessionIds.has(sessionId)) continue; // active copy already listed
      seenSessionIds.add(sessionId);

      const cwd = head.cwd || 'unknown';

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

    let isSubagent = false;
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
        // Skip subagent (guardian/delegated) sessions — they are internal
        // review traces, not user conversations. Forks (parent_thread_id)
        // remain valid user sessions.
        const src = obj.payload.source;
        if (src && typeof src === 'object' && src.subagent) {
          isSubagent = true;
          break;
        }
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

      if (obj.type === 'response_item' && obj.payload) {
        const p = obj.payload;
        if (obj.timestamp) {
          if (!created || obj.timestamp < created) created = obj.timestamp;
          if (!modified || obj.timestamp > modified) modified = obj.timestamp;
        }
        // Authenticated message content (content is an array of blocks with
        // input_text / output_text); harness-injected prompts (AGENTS.md,
        // environment context, user instructions) are not typed by the user.
        if (p.type === 'message') {
          if (p.role === 'user') {
            messageCount++;
            const text = extractCodexMessageText(p.content);
            if (!firstPrompt && text && !isCodexHarnessInjectedPrompt(text)) {
              firstPrompt = text;
            }
          } else if (p.role === 'assistant') {
            messageCount++;
          }
        }
      } else if (obj.type === 'event_msg' && obj.payload) {
        const p = obj.payload;
        // Fallback for old rollout formats that only log event_msg.
        if (obj.timestamp) {
          if (!created || obj.timestamp < created) created = obj.timestamp;
          if (!modified || obj.timestamp > modified) modified = obj.timestamp;
        }
        if (p.type === 'user_message' || p.type === 'agent_message') {
          messageCount++;
        }
      }
    }

    if (isSubagent) return null;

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
 * Extract concatenated text from a Codex response_item message content array.
 * Content blocks are { type: 'input_text'|'output_text', text } objects.
 */
function extractCodexMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/**
 * Detect Codex harness-injected user prompts that are not typed by the user:
 * AGENTS.md instruction blocks, <environment_context>, and <user_instructions>.
 */
function isCodexHarnessInjectedPrompt(text) {
  return (
    text.startsWith('# AGENTS.md instructions') ||
    text.startsWith('<environment_context>') ||
    text.startsWith('<user_instructions>') ||
    text.startsWith('<skills_instructions>')
  );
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

  // Detect the modern rollout format: response_item rows carry the canonical
  // message stream. In that format the event_msg user_message/agent_message/
  // agent_reasoning rows are UI duplicates of the response_item content and
  // would double-render, so they are skipped (matches cc-switch & Codex docs).
  let hasResponseItem = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const probe = JSON.parse(line);
      if (probe.type === 'response_item' && probe.payload && probe.payload.type === 'message') {
        hasResponseItem = true;
        break;
      }
    } catch { /* bad line */ }
  }

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }

    if (obj.type === 'session_meta') {
      sessionMeta = obj.payload || {};
      continue;
    }

    if (obj.type === 'response_item') {
      rawEvents.push(obj);
      continue;
    }

    if (obj.type === 'turn_context') {
      rawEvents.push(obj);
      continue;
    }

    if (obj.type === 'event_msg' && obj.payload) {
      const pt = obj.payload.type;
      if (hasResponseItem && (pt === 'user_message' || pt === 'agent_message' || pt === 'agent_reasoning')) {
        continue; // duplicated UI view of response_item content in modern format
      }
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
  const metaPath = path.join(OPENCODE_SESSION_META_DIR, sessionId + '.json');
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
// Reasonix (DeepSeek-Reasonix Go v1.8.1+) 数据源
// 目录布局（Windows: %APPDATA%\reasonix, macOS/Linux: ~/.reasonix）：
//   sessions/                     — 全局平铺会话 <YYYYMMDD-HHMMSS.mmm>[-<model>].jsonl
//   projects/<slug>/sessions/     — 项目级会话（slug = 路径分隔符替换为 -）
//   archive/                      — compaction 存档（不纳入，避免重复计数）
// 消息行格式：{"role":"user|assistant|tool","content":"...","createdAt":<ms>,
//              "reasoning_content":"...","tool_calls":[{id,name,arguments}],...}
// ---------------------------------------------------------------------------

function isReasonixProject(pid) {
  return pid.startsWith('reasonix:');
}

/**
 * 递归查找 Reasonix 会话 .jsonl 文件。
 * - 排除旁车目录：subagents/（子代理会话）、*.ckpt/、*.jobs/ 及点开头目录
 * - 排除旁车文件：*.conflicts.jsonl（分支冲突日志，非消息）
 * - 当 <stem>.events.jsonl 存在时它才是权威 transcript（主 .jsonl 只是兼容 checkpoint），
 *   此时返回 events 文件；否则返回主 .jsonl
 */
function findReasonixJsonlFiles(dir) {
  const results = [];
  const stemToFile = new Map(); // stem -> 会话文件（events 优先）
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'subagents') continue;
        if (/\.(ckpt|jobs)$/.test(entry.name)) continue;
        results.push(...findReasonixJsonlFiles(fullPath));
      } else if (entry.name.endsWith('.jsonl')
        && !entry.name.endsWith('.events.jsonl')
        && !entry.name.endsWith('.conflicts.jsonl')) {
        const stem = entry.name.slice(0, -'.jsonl'.length);
        stemToFile.set(stem, fullPath);
      }
    }
    // events 文件：存在即权威 transcript，覆盖主文件
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.events.jsonl')) {
        const stem = entry.name.slice(0, -'.events.jsonl'.length);
        stemToFile.set(stem, path.join(dir, entry.name));
      }
    }
    // 只有 .events.jsonl 没有主文件的 stem 也已覆盖；收集最终结果
    for (const fp of stemToFile.values()) {
      results.push(fp);
    }
  } catch { /* directory doesn't exist */ }
  return results;
}

/**
 * 读取 Reasonix 的 desktop-projects.json（桌面端维护的项目索引：topic_id -> root）。
 * 用于 workspace_root 缺失时解析项目路径。带模块级缓存。
 */
let reasonixDesktopProjectMap = null;
function readReasonixDesktopProjects() {
  if (reasonixDesktopProjectMap) return reasonixDesktopProjectMap;
  const map = new Map(); // topic_id -> root
  try {
    const data = JSON.parse(fs.readFileSync(path.join(REASONIX_DIR, 'desktop-projects.json'), 'utf-8'));
    for (const proj of (data.projects || [])) {
      for (const topic of (proj.topics || [])) {
        if (proj.root) map.set(topic, proj.root);
      }
    }
  } catch { /* ignore */ }
  reasonixDesktopProjectMap = map;
  return map;
}

/**
 * 从会话文件内容探测项目根路径（workspace_root / desktop-projects 均缺失时的兜底）。
 * 逐行 JSON.parse 后递归收集字符串中的 Windows 绝对路径（避免 JSON 转义干扰），
 * 取公共前缀；若落在常见源码目录（src/lib/cmd/...）则向上取一级作为项目根。
 */
const REASONIX_SRC_DIRS = new Set(['src', 'lib', 'libs', 'cmd', 'internal', 'bin', 'build', 'test', 'tests', 'scripts', 'app', 'pkg', 'dist', 'public']);
function detectReasonixProjectPath(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return null;
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.min(262144, stat.size));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const content = buf.toString('utf-8', 0, bytesRead);

    const paths = [];
    const re = /[A-Za-z]:\\[^\\\s"']+(?:\\[^\\\s"']+){1,}/g;
    for (const line of content.split(/\r?\n/)) {
      if (paths.length >= 30) break;
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      // 递归收集对象/数组中的字符串
      const stack = [obj];
      while (stack.length > 0 && paths.length < 30) {
        const cur = stack.pop();
        if (cur === null || cur === undefined) continue;
        if (typeof cur === 'string') {
          let m;
          while ((m = re.exec(cur)) !== null && paths.length < 30) {
            let p = m[0].replace(/\\/g, '/').replace(/\/{2,}/g, '/');
            p = p.replace(/(:\d+){1,3}$/, '').replace(/[),;:']$/, '');
            if (p && p.length > 8) paths.push(p);
          }
        } else if (Array.isArray(cur)) {
          for (const item of cur) stack.push(item);
        } else if (typeof cur === 'object') {
          for (const v of Object.values(cur)) stack.push(v);
        }
      }
    }
    if (paths.length === 0) return null;

    const segments = paths.map(p => p.split('/').filter(Boolean));
    let common = segments[0];
    for (const segs of segments) {
      let i = 0;
      while (i < common.length && i < segs.length && common[i].toLowerCase() === segs[i].toLowerCase()) i++;
      common = common.slice(0, i);
    }
    if (common.length < 2) return null;

    if (REASONIX_SRC_DIRS.has(common[common.length - 1].toLowerCase())) {
      common = common.slice(0, -1);
    }
    const sep = process.platform === 'win32' ? '\\' : '/';
    return common.join(sep) || null;
  } catch {
    return null;
  }
}

/**
 * Reasonix 会话 ID：文件名 stem（如 20260807-110405.123456789-deepseek-v4-flash）。
 */
function reasonixSessionIdFromPath(filePath) {
  return path.basename(filePath, '.jsonl').replace(/\.events$/, '');
}

/**
 * 读取 Reasonix 会话旁车 .meta 文件（Go 版 BranchMeta，JSON PascalCase 字段）。
 * 包含 WorkspaceRoot / CustomTitle / TopicTitle / CreatedAt / UpdatedAt / Turns / Preview / Scope 等。
 * .meta 始终位于 <stem>.jsonl.meta（即使权威 transcript 是 <stem>.events.jsonl）。
 */
function readReasonixBranchMeta(filePath) {
  const candidates = [filePath + '.meta'];
  if (filePath.endsWith('.events.jsonl')) {
    candidates.push(filePath.slice(0, -'.events.jsonl'.length) + '.jsonl.meta');
  }
  for (const metaPath of candidates) {
    try {
      if (fs.existsSync(metaPath)) {
        return JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      }
    } catch { /* try next candidate */ }
  }
  return null;
}

/**
 * 将 Reasonix 目录 slug（路径分隔符替换为 -）近似解码为可读路径。
 * 如 "D--Documents-x" -> "D:\Documents\x"；优先使用 .meta 的 WorkspaceRoot 准确值。
 */
function decodeReasonixSlug(slug) {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const m = slug.match(/^([A-Za-z])--(.*)$/);
  if (m) return m[1] + ':' + sep + m[2].replace(/-/g, sep);
  return slug.replace(/-/g, sep);
}

/**
 * 从 Reasonix JSONL 行中收集消息对象。
 * 兼容两种格式：
 *   1) 每行一个消息：{"role":"user","content":"...",...}（主 .jsonl / archive）
 *   2) events 批次：{"schema_version":1,"type":"append|replace","revision":N,"messages":[{...},...]}
 * events 中 `replace` 表示全量快照（compact/重写后），`append` 表示追加；
 * 按 revision 排序处理，遇到 replace 时重置已收集消息，避免重复/陈旧消息。
 */
function collectReasonixMessageObjs(lines) {
  const batches = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj) continue;
    if (Array.isArray(obj.messages)) {
      batches.push({ revision: obj.revision || 0, type: obj.type || null, messages: obj.messages });
    } else if (typeof obj.role === 'string') {
      batches.push({ revision: 0, type: null, messages: [obj] });
    }
  }
  // 稳定排序：单消息行（revision 0）保持原顺序；events 批次按 revision 递增
  batches.sort((a, b) => a.revision - b.revision);
  const objs = [];
  for (const b of batches) {
    if (b.type === 'replace') objs.length = 0;
    for (const m of b.messages) {
      if (m && typeof m.role === 'string') objs.push(m);
    }
  }
  return objs;
}

/**
 * Reasonix 注入型系统文本（capability-route / reasoning-language / response-language），
 * 出现在 user turn 中，不作为 firstPrompt / 会话标题。
 */
const REASONIX_INJECT_PREFIXES = ['<capability-route', '<reasoning-language', '<response-language'];
function isReasonixInjectedUserText(text) {
  const t = String(text || '').trim();
  return REASONIX_INJECT_PREFIXES.some(p => t.startsWith(p));
}

/**
 * 统一读取 Reasonix BranchMeta 字段（实际落地为 snake_case，兼容 PascalCase）。
 */
function reasonixBranchMetaField(branchMeta, snakeKey, pascalKey) {
  if (!branchMeta) return null;
  const v = branchMeta[snakeKey];
  if (v !== undefined && v !== null && v !== '') return v;
  return branchMeta[pascalKey] || null;
}

/**
 * Reasonix 消息行 -> 内部消息格式（与 parseSessionMessages 输出一致，前端默认渲染器可直接渲染）。
 */
function reasonixMessageToInternal(obj, fallbackTs) {
  const ts = obj.createdAt ? new Date(obj.createdAt).toISOString() : (fallbackTs ? new Date(fallbackTs).toISOString() : null);
  if (obj.role === 'user') {
    const text = stripXmlTags(String(obj.content || obj.raw_content || ''));
    if (!text) return null;
    return { type: 'user', timestamp: ts, text };
  }
  if (obj.role === 'assistant') {
    const blocks = [];
    if (obj.reasoning_content) blocks.push({ type: 'thinking', thinking: obj.reasoning_content });
    if (obj.content) blocks.push({ type: 'text', text: obj.content });
    for (const tc of (Array.isArray(obj.tool_calls) ? obj.tool_calls : [])) {
      let input = tc.arguments;
      if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { /* keep raw string */ }
      }
      blocks.push({ type: 'tool_use', name: tc.name || 'tool', input: input === undefined ? null : input });
    }
    if (blocks.length === 0) return null;
    return { type: 'assistant', timestamp: ts, model: null, usage: null, blocks };
  }
  if (obj.role === 'tool') {
    return { type: 'tool', timestamp: ts, name: obj.name || 'tool', toolCallId: obj.tool_call_id || null, text: String(obj.content || '') };
  }
  return null;
}

/**
 * 合并连续 assistant 消息为一个 turn（blocks 拼接，取较新的时间戳）。
 */
function mergeAssistantTurns(rawMessages) {
  const merged = [];
  for (const msg of rawMessages) {
    if (msg.type === 'assistant' && merged.length > 0 && merged[merged.length - 1].type === 'assistant') {
      const prev = merged[merged.length - 1];
      prev.blocks = (prev.blocks || []).concat(msg.blocks || []);
      if (msg.timestamp && (!prev.timestamp || msg.timestamp > prev.timestamp)) prev.timestamp = msg.timestamp;
    } else {
      merged.push(msg);
    }
  }
  return merged;
}

/**
 * 解析 Reasonix 会话文件为内部消息格式。
 * 模型名来自 .meta（会话级），填充到每条 assistant 消息（消息本身无 model 字段）。
 */
function parseReasonixMessages(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const rawMessages = [];
  let fallbackTs = null;
  try { fallbackTs = fs.statSync(filePath).mtimeMs; } catch { /* ignore */ }
  const branchMeta = readReasonixBranchMeta(filePath);
  const sessionModel = reasonixBranchMetaField(branchMeta, 'model', 'Model') || null;
  for (const obj of collectReasonixMessageObjs(content.split(/\r?\n/))) {
    const msg = reasonixMessageToInternal(obj, fallbackTs);
    if (msg) {
      if (msg.type === 'assistant' && !msg.model) msg.model = sessionModel;
      rawMessages.push(msg);
    }
  }
  return { messages: mergeAssistantTurns(rawMessages), customNameFromJsonl: null };
}

/**
 * 提取 Reasonix 会话元数据（带 mtime + sidecar mtime 缓存）。
 */
function extractReasonixSessionMeta(filePath, sessionId) {
  const cacheKey = 'reasonix:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(REASONIX_SESSION_META_DIR, sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

  // BranchMeta（.jsonl.meta）也参与失效：标题/模型来自该文件
  let branchMetaMtime = 0;
  const branchMetaPath = filePath.endsWith('.events.jsonl')
    ? filePath.slice(0, -'.events.jsonl'.length) + '.jsonl.meta'
    : filePath + '.meta';
  try { branchMetaMtime = fs.statSync(branchMetaPath).mtimeMs; } catch { /* no meta */ }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime
      && cached.branchMetaMtime === branchMetaMtime) {
    return cached.data;
  }

  try {
    const branchMeta = readReasonixBranchMeta(filePath);
    // 从文件名提取时间戳: 20260807-110405.123456789-deepseek-v4-flash
    const base = reasonixSessionIdFromPath(filePath);
    const tsMatch = base.match(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.(\d+)/);
    let created = null;
    if (tsMatch) {
      const ms = parseInt(tsMatch[7].padEnd(3, '0').slice(0, 3), 10);
      created = new Date(Date.UTC(
        parseInt(tsMatch[1], 10), parseInt(tsMatch[2], 10) - 1, parseInt(tsMatch[3], 10),
        parseInt(tsMatch[4], 10), parseInt(tsMatch[5], 10), parseInt(tsMatch[6], 10), ms
      )).toISOString();
    }
    const metaCreatedAt = reasonixBranchMetaField(branchMeta, 'created_at', 'CreatedAt');
    if (metaCreatedAt) created = new Date(metaCreatedAt).toISOString();

    // 读取消息流统计（限流：只统计前 N 行即可，但为准确 messageCount 需要全读）
    let firstPrompt = null;
    let messageCount = 0;
    let lastTs = null;
    const content = fs.readFileSync(filePath, 'utf-8');
    for (const obj of collectReasonixMessageObjs(content.split(/\r?\n/))) {
      if (obj.role === 'user' || obj.role === 'assistant') {
        messageCount++;
        if (!firstPrompt && obj.role === 'user') {
          const t = String(obj.content || obj.raw_content || '').trim();
          if (t && !isInternalFirstPrompt(t) && !isReasonixInjectedUserText(t)) firstPrompt = t.substring(0, 100);
        }
      }
      if (obj.createdAt && (!lastTs || obj.createdAt > lastTs)) lastTs = obj.createdAt;
    }

    const modified = lastTs ? new Date(lastTs).toISOString() : stat.mtime.toISOString();
    const sidecar = readSidecarMeta(REASONIX_SESSION_META_DIR, sessionId);
    const topicTitle = reasonixBranchMetaField(branchMeta, 'topic_title', 'TopicTitle')
      || reasonixBranchMetaField(branchMeta, 'custom_title', 'CustomTitle');
    const branchName = reasonixBranchMetaField(branchMeta, 'name', 'Name');
    const preview = reasonixBranchMetaField(branchMeta, 'preview', 'Preview');
    const meta = {
      sessionId,
      firstPrompt: firstPrompt || 'No prompt',
      customName: sidecar.customName || null,
      displayName: sidecar.customName
        || topicTitle
        || branchName
        || preview
        || (firstPrompt || 'Untitled'),
      messageCount,
      created,
      modified,
      gitBranch: null,
      projectPath: reasonixBranchMetaField(branchMeta, 'workspace_root', 'WorkspaceRoot'),
      tags: sidecar.tags || [],
      isFavorite: sidecar.isFavorite || false,
      isDeleted: sidecar.isDeleted || false,
      source: 'reasonix',
      model: reasonixBranchMetaField(branchMeta, 'model', 'Model'),
    };
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, sidecarMtime, branchMetaMtime, data: meta });
    return meta;
  } catch {
    return null;
  }
}

// Reasonix 项目缓存（30 秒 TTL）
const reasonixProjectCache = new Map();
let reasonixProjectCacheTime = 0;
const REASONIX_CACHE_TTL = 30000;

/**
 * 列出 Reasonix 项目（按 项目目录/全局 分组）。
 * 返回 [{ projectId, projectPath, sessions: [{ sessionId, filePath, displayName, modified }] }]
 */
function listReasonixProjects() {
  const projectMap = new Map();
  const desktopMap = readReasonixDesktopProjects();

  // 1) 项目级会话: projects/<slug>/sessions/
  try {
    if (fs.existsSync(REASONIX_PROJECTS_DIR)) {
      for (const slugDir of fs.readdirSync(REASONIX_PROJECTS_DIR, { withFileTypes: true })) {
        if (!slugDir.isDirectory() || slugDir.name.startsWith('.')) continue;
        const sessionsDir = path.join(REASONIX_PROJECTS_DIR, slugDir.name, 'sessions');
        if (!fs.existsSync(sessionsDir)) continue;

        // 先收集该目录下所有会话与各自的候选项目路径
        const collected = [];
        let bestPath = null;
        for (const filePath of findReasonixJsonlFiles(sessionsDir)) {
          const sessionId = reasonixSessionIdFromPath(filePath);
          let stat;
          try { stat = fs.statSync(filePath); } catch { continue; }
          const branchMeta = readReasonixBranchMeta(filePath);
          collected.push({ filePath, sessionId, stat, branchMeta });
          if (!bestPath) {
            const ws = reasonixBranchMetaField(branchMeta, 'workspace_root', 'WorkspaceRoot');
            if (ws) bestPath = ws;
            else if (branchMeta && desktopMap.get(branchMeta.topic_id)) bestPath = desktopMap.get(branchMeta.topic_id);
          }
        }
        // 内容探测兜底（任意一个会话探测到路径即用，取最长的更稳）
        if (!bestPath) {
          for (const c of collected) {
            const p = detectReasonixProjectPath(c.filePath);
            if (p) {
              bestPath = p;
              break;
            }
          }
        }
        const projectPath = bestPath || decodeReasonixSlug(slugDir.name);
        const projectId = 'reasonix:' + slugDir.name;
        if (collected.length === 0) continue;
        const sessions = collected.map(({ filePath, sessionId, stat, branchMeta }) => ({
          sessionId,
          filePath,
          displayName: reasonixBranchMetaField(branchMeta, 'topic_title', 'TopicTitle')
            || reasonixBranchMetaField(branchMeta, 'custom_title', 'CustomTitle')
            || reasonixBranchMetaField(branchMeta, 'name', 'Name')
            || reasonixBranchMetaField(branchMeta, 'preview', 'Preview'),
          modified: stat.mtime.toISOString(),
          model: reasonixBranchMetaField(branchMeta, 'model', 'Model'),
        }));
        projectMap.set(projectId, { projectId, projectPath, sessions });
      }
    }
  } catch { /* ignore */ }

  // 2) 全局平铺会话: sessions/ —— 按 workspace_root 细分（避免把多项目会话挂到同一项目）
  try {
    if (fs.existsSync(REASONIX_SESSIONS_DIR)) {
      const globalByRoot = new Map(); // root(或 '') -> { root, sessions[] }
      for (const filePath of findReasonixJsonlFiles(REASONIX_SESSIONS_DIR)) {
        const sessionId = reasonixSessionIdFromPath(filePath);
        let stat;
        try { stat = fs.statSync(filePath); } catch { continue; }
        const branchMeta = readReasonixBranchMeta(filePath);
        const root = reasonixBranchMetaField(branchMeta, 'workspace_root', 'WorkspaceRoot')
          || (branchMeta && desktopMap.get(branchMeta.topic_id))
          || detectReasonixProjectPath(filePath);
        const key = root || '';
        if (!globalByRoot.has(key)) globalByRoot.set(key, { root: root || null, sessions: [] });
        globalByRoot.get(key).sessions.push({
          sessionId,
          filePath,
          displayName: reasonixBranchMetaField(branchMeta, 'topic_title', 'TopicTitle')
            || reasonixBranchMetaField(branchMeta, 'custom_title', 'CustomTitle')
            || reasonixBranchMetaField(branchMeta, 'name', 'Name')
            || reasonixBranchMetaField(branchMeta, 'preview', 'Preview'),
          modified: stat.mtime.toISOString(),
          model: reasonixBranchMetaField(branchMeta, 'model', 'Model'),
        });
      }
      for (const [key, g] of globalByRoot) {
        if (g.sessions.length === 0) continue;
        const projectId = g.root
          ? 'reasonix:global:' + g.root.replace(/[\\/:]/g, '-').replace(/^-/, '')
          : 'reasonix:global';
        projectMap.set(projectId, {
          projectId,
          projectPath: g.root || 'unknown',
          sessions: g.sessions,
        });
      }
    }
  } catch { /* ignore */ }

  return Array.from(projectMap.values());
}

function getReasonixProjects() {
  const now = Date.now();
  if (now - reasonixProjectCacheTime < REASONIX_CACHE_TTL && reasonixProjectCache.size > 0) {
    return Array.from(reasonixProjectCache.values());
  }
  const projects = listReasonixProjects();
  reasonixProjectCache.clear();
  for (const p of projects) {
    reasonixProjectCache.set(p.projectId, p);
  }
  reasonixProjectCacheTime = now;
  return projects;
}

function findReasonixSessionFile(sessionId) {
  const projects = getReasonixProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return sess.filePath;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Oh My PI (omp) 数据源
// 目录布局: ~/.omp/agent/sessions/<cwd编码目录>/<ISO时间戳(冒号点->-) >_<uuidv7>.jsonl
// 文件结构（JSONL）：
//   第1行  title slot: {"type":"title","v":1,"title":"...","source":"auto|user","updatedAt":"ISO"}
//   第2行  session header: {"type":"session","version":3,"id":"<uuidv7>","timestamp":"ISO",
//                            "cwd":"D:\\...","title":"...","titleSource":"auto"}
//   第3行起 entries: {"type":"message|model_change|custom|...","id":"<8hex>","parentId":"...",
//                      "timestamp":"ISO", "message":{role,content:[...],timestamp:<ms>,usage?}}
// ---------------------------------------------------------------------------

function isOmpProject(pid) {
  return pid.startsWith('omp:');
}

/**
 * 找 omp 会话文件：<sessions>/<项目目录>/*.jsonl（两层）。
 * 跳过顶层非项目目录（session-meta、点开头目录）。
 * 子代理 artifacts 目录在第三层，天然不匹配。
 */
function findOmpJsonlFiles() {
  const results = [];
  try {
    for (const projDir of fs.readdirSync(OMP_SESSIONS_DIR, { withFileTypes: true })) {
      if (!projDir.isDirectory() || projDir.name.startsWith('.') || projDir.name === 'session-meta') continue;
      let files;
      try {
        files = fs.readdirSync(path.join(OMP_SESSIONS_DIR, projDir.name));
      } catch { continue; }
      for (const f of files) {
        if (f.endsWith('.jsonl')) {
          results.push(path.join(OMP_SESSIONS_DIR, projDir.name, f));
        }
      }
    }
  } catch { /* directory doesn't exist */ }
  return results;
}

/**
 * omp 会话 ID：文件名 "_" 后的 UUIDv7 段。
 * 如 "2026-08-07T08-12-02-788Z_019fdb47-7b64-7000-9063-f60be50ff549.jsonl" -> "019fdb47-..."
 */
function ompSessionIdFromPath(filePath) {
  const base = path.basename(filePath, '.jsonl');
  const idx = base.lastIndexOf('_');
  return idx >= 0 ? base.substring(idx + 1) : base;
}

/**
 * 读取 omp 会话头（title slot + session header），带 mtime 缓存。
 * 返回 { id, title, titleSource, timestamp, cwd }。
 */
function readOmpSessionHead(filePath) {
  const cacheKey = 'omp-head:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs) return cached.data;

  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.min(65536, stat.size));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const content = buf.toString('utf-8', 0, bytesRead);

    const head = { id: null, title: null, titleSource: null, timestamp: null, cwd: null };
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'title') {
        head.title = obj.title || head.title;
        head.titleSource = obj.source || head.titleSource;
      } else if (obj.type === 'session') {
        head.id = obj.id || head.id;
        head.timestamp = obj.timestamp || head.timestamp;
        head.cwd = obj.cwd || head.cwd;
        if (!head.title) head.title = obj.title || null;
        break;
      }
    }
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, data: head });
    return head;
  } catch { /* ignore */ }
  return null;
}

/**
 * 将 omp 项目目录名解码为可读路径。
 *   "--D--Documents-x--" -> "D:\Documents\x"（Windows 绝对路径）
 *   "-Documents-foo"     -> "~/Documents/foo"（home 内相对路径）
 *   "abs-<name>-<hash>"  -> null（旧哈希目录名，无法解码，用 header.cwd）
 */
function decodeOmpDirName(name) {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const absMatch = name.match(/^--([A-Za-z])--(.*)--$/);
  if (absMatch) return absMatch[1] + ':' + sep + absMatch[2].replace(/-/g, sep);
  if (name.startsWith('-') && !name.startsWith('--')) {
    return path.join(os.homedir(), name.replace(/^-/, '').replace(/-/g, sep));
  }
  return null;
}

/**
 * omp message entry -> 内部消息格式。
 */
function ompMessageToInternal(entry) {
  const msg = entry.message;
  const ts = entry.timestamp
    ? new Date(entry.timestamp).toISOString()
    : (msg.timestamp ? new Date(msg.timestamp).toISOString() : null);
  const textOf = (blocks) => (Array.isArray(blocks) ? blocks
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text).join('\n') : '');

  if (msg.role === 'user' || msg.role === 'developer') {
    const text = stripXmlTags(textOf(msg.content));
    if (!text) return null;
    return { type: 'user', timestamp: ts, text };
  }

  if (msg.role === 'assistant') {
    const blocks = [];
    for (const b of (Array.isArray(msg.content) ? msg.content : [])) {
      if (!b) continue;
      if (b.type === 'thinking' && b.thinking) {
        blocks.push({ type: 'thinking', thinking: b.thinking });
      } else if (b.type === 'text' && b.text) {
        blocks.push({ type: 'text', text: b.text });
      } else if (b.type === 'toolCall' && b.name) {
        let input = b.arguments;
        if (typeof input === 'string') {
          try { input = JSON.parse(input); } catch { /* keep raw */ }
        }
        blocks.push({ type: 'tool_use', name: b.name, input: input === undefined ? null : input });
      }
    }
    if (blocks.length === 0) return null;
    const usage = msg.usage ? {
      input_tokens: msg.usage.input || 0,
      output_tokens: msg.usage.output || 0,
      cache_creation_input_tokens: msg.usage.cacheWrite || 0,
      cache_read_input_tokens: msg.usage.cacheRead || 0,
    } : null;
    return { type: 'assistant', timestamp: ts, model: entry._model || null, usage, blocks };
  }

  if (msg.role === 'toolResult') {
    return {
      type: 'tool', timestamp: ts,
      name: msg.toolName || 'tool', toolCallId: msg.toolCallId || null,
      text: textOf(msg.content) || '', isError: !!msg.isError,
    };
  }

  if (msg.role === 'bashExecution' || msg.role === 'pythonExecution') {
    const isBash = msg.role === 'bashExecution';
    const label = isBash ? 'bash' : 'python';
    let text = '';
    if (isBash) {
      text = (msg.command ? '$ ' + msg.command : '') + (msg.output ? '\n' + msg.output : '');
    } else {
      text = (msg.code ? msg.code : '') + (msg.output ? '\n' + msg.output : '');
    }
    return { type: 'tool', timestamp: ts, name: label, toolCallId: null, text: text || '', isError: !!msg.exitCode };
  }

  return null;
}

/**
 * 读取 omp 会话完整数据（头 + 消息 + 统计），带缓存。供 meta 提取与消息解析复用。
 */
function readOmpSessionData(filePath) {
  const sessionId = ompSessionIdFromPath(filePath);
  const cacheKey = 'omp:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(OMP_SESSION_META_DIR, sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime) {
    return cached.data;
  }

  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const entries = [];
    let head = { id: null, title: null, titleSource: null, timestamp: null, cwd: null };
    let currentModel = null;
    let firstTs = null;
    let lastTs = null;
    let firstUserText = null;

    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'title') {
        head.title = obj.title || head.title;
        head.titleSource = obj.source || head.titleSource;
        continue;
      }
      if (obj.type === 'session') {
        head.id = obj.id || head.id;
        head.timestamp = obj.timestamp || head.timestamp;
        head.cwd = obj.cwd || head.cwd;
        if (!head.title) head.title = obj.title || null;
        continue;
      }
      if (obj.type === 'model_change' && obj.model) {
        currentModel = obj.model; // 记录切换后的模型，供后续 assistant 消息使用
        continue;
      }
      if (obj.type === 'message' && obj.message && typeof obj.message.role === 'string') {
        obj._model = currentModel;
        entries.push(obj);
        if (obj.timestamp) {
          if (!firstTs || obj.timestamp < firstTs) firstTs = obj.timestamp;
          if (!lastTs || obj.timestamp > lastTs) lastTs = obj.timestamp;
        }
        if (!firstUserText && obj.message.role === 'user' && Array.isArray(obj.message.content)) {
          const t = obj.message.content
            .filter(b => b && b.type === 'text' && typeof b.text === 'string')
            .map(b => b.text).join('\n').trim();
          if (t) firstUserText = t.substring(0, 100);
        }
      }
    }

    // Token 用量聚合（assistant usage）
    const usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let messageCount = 0;
    for (const e of entries) {
      const m = e.message;
      if (m.role === 'user' || m.role === 'assistant') messageCount++;
      if (m.role === 'assistant' && m.usage) {
        usageTotals.input += m.usage.input || 0;
        usageTotals.output += m.usage.output || 0;
        usageTotals.cacheRead += m.usage.cacheRead || 0;
        usageTotals.cacheWrite += m.usage.cacheWrite || 0;
      }
    }

    const data = {
      head,
      entries,
      messageCount,
      usageTotals,
      model: currentModel, // 会话内最后一次 model_change 的模型
      created: head.timestamp || (firstTs ? new Date(firstTs).toISOString() : stat.birthtime.toISOString()),
      modified: lastTs ? new Date(lastTs).toISOString() : stat.mtime.toISOString(),
      firstPrompt: firstUserText || null,
    };
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, sidecarMtime, data });
    return data;
  } catch {
    return null;
  }
}

/**
 * 提取 omp 会话元数据。
 */
function extractOmpSessionMeta(filePath, sessionId, projectPath) {
  const data = readOmpSessionData(filePath);
  if (!data) return null;
  const sidecar = readSidecarMeta(OMP_SESSION_META_DIR, sessionId);
  const headTitle = data.head.title || null;
  return {
    sessionId,
    firstPrompt: data.firstPrompt || 'No prompt',
    customName: sidecar.customName || null,
    displayName: sidecar.customName || headTitle || data.firstPrompt || 'Untitled',
    messageCount: data.messageCount,
    created: data.created,
    modified: data.modified,
    gitBranch: null,
    projectPath: projectPath || data.head.cwd || null,
    tags: sidecar.tags || [],
    isFavorite: sidecar.isFavorite || false,
    isDeleted: sidecar.isDeleted || false,
    source: 'omp',
    model: data.model || null,
  };
}

/**
 * 解析 omp 会话为内部消息格式。
 */
function parseOmpSession(filePath) {
  const data = readOmpSessionData(filePath);
  if (!data) return { messages: [], customNameFromJsonl: null };
  const rawMessages = [];
  for (const entry of data.entries) {
    const msg = ompMessageToInternal(entry);
    if (msg) rawMessages.push(msg);
  }
  return { messages: mergeAssistantTurns(rawMessages), customNameFromJsonl: data.head.title || null };
}

// omp 项目缓存（30 秒 TTL）
const ompProjectCache = new Map();
let ompProjectCacheTime = 0;
const OMP_CACHE_TTL = 30000;

/**
 * 列出 omp 项目（按 cwd 编码目录分组）。
 */
function listOmpProjects() {
  const projectMap = new Map();
  if (!fs.existsSync(OMP_SESSIONS_DIR)) return [];

  for (const filePath of findOmpJsonlFiles()) {
    const head = readOmpSessionHead(filePath);
    const sessionId = ompSessionIdFromPath(filePath);
    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }

    const projDirName = path.basename(path.dirname(filePath));
    const projectId = 'omp:' + projDirName;
    // 项目路径优先取 session header 的 cwd（最准确），否则解码目录名
    const projectPath = (head && head.cwd) || decodeOmpDirName(projDirName) || 'unknown';

    if (!projectMap.has(projectId)) {
      projectMap.set(projectId, { projectId, projectPath, sessions: [] });
    }
    projectMap.get(projectId).sessions.push({
      sessionId,
      filePath,
      displayName: (head && head.title) || null,
      modified: stat.mtime.toISOString(),
      model: null,
    });
  }
  return Array.from(projectMap.values());
}

function getOmpProjects() {
  const now = Date.now();
  if (now - ompProjectCacheTime < OMP_CACHE_TTL && ompProjectCache.size > 0) {
    return Array.from(ompProjectCache.values());
  }
  const projects = listOmpProjects();
  ompProjectCache.clear();
  for (const p of projects) {
    ompProjectCache.set(p.projectId, p);
  }
  ompProjectCacheTime = now;
  return projects;
}

function findOmpSessionFile(sessionId) {
  const projects = getOmpProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return sess.filePath;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// pi coding agent 数据源
// 目录布局: ~/.pi/agent/sessions/<cwd编码目录>/<ISO时间戳>_<uuid>.jsonl
// 文件结构（JSONL，与 omp 同源但字段有差异）：
//   第1行  session header: {"type":"session","version":3,"id":"<uuid>","timestamp":"ISO",
//                            "cwd":"D:\\..."}（无 title slot；显示名来自 session_info entry）
//   之后   entries: {"type":"message|model_change|session_info|compaction|custom|...",
//                     "id":"<8hex>","parentId":"...","timestamp":"ISO", ...}
//   - model_change 字段为 modelId（omp 为 model）：{"type":"model_change","provider":"...","modelId":"..."}
//   - session_info 设置会话显示名：{"type":"session_info","name":"..."}（最后一个生效）
//   - assistant 消息自带 provider/model；usage 含 input/output/cacheRead/cacheWrite
// ---------------------------------------------------------------------------

function isPiProject(pid) {
  return pid.startsWith('pi:');
}

/**
 * 找 pi 会话文件：<sessions>/<项目目录>/*.jsonl（两层）。
 * 跳过顶层非项目目录（session-meta、点开头目录）。
 */
function findPiJsonlFiles() {
  const results = [];
  try {
    for (const projDir of fs.readdirSync(PI_SESSIONS_DIR, { withFileTypes: true })) {
      if (!projDir.isDirectory() || projDir.name.startsWith('.') || projDir.name === 'session-meta') continue;
      let files;
      try {
        files = fs.readdirSync(path.join(PI_SESSIONS_DIR, projDir.name));
      } catch { continue; }
      for (const f of files) {
        if (f.endsWith('.jsonl')) {
          results.push(path.join(PI_SESSIONS_DIR, projDir.name, f));
        }
      }
    }
  } catch { /* directory doesn't exist */ }
  return results;
}

/**
 * pi 会话 ID：文件名 "_" 后的 UUID 段。
 * 如 "2026-08-13T08-38-56-357Z_019ffa46-4265-7acb-bb03-8fc5fe356a20.jsonl" -> "019ffa46-..."
 */
function piSessionIdFromPath(filePath) {
  const base = path.basename(filePath, '.jsonl');
  const idx = base.lastIndexOf('_');
  return idx >= 0 ? base.substring(idx + 1) : base;
}

/**
 * 读取 pi 会话头（session header + 头部 session_info），带 mtime 缓存。
 * 返回 { id, name, timestamp, cwd }。
 * 只读前 64KB：session_info（显示名）可能出现在文件任意位置，
 * 完整扫描由 extractPiSessionMeta 的全量读取兜底，此处仅作列表标题的快速回退。
 */
function readPiSessionHead(filePath) {
  const cacheKey = 'pi-head:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs) return cached.data;

  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.min(65536, stat.size));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const content = buf.toString('utf-8', 0, bytesRead);

    const head = { id: null, name: null, timestamp: null, cwd: null };
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'session') {
        head.id = obj.id || head.id;
        head.timestamp = obj.timestamp || head.timestamp;
        head.cwd = obj.cwd || head.cwd;
        continue; // 头在第 1 行；继续扫描本缓冲内的 session_info（显示名）
      }
      if (obj.type === 'session_info' && obj.name) {
        head.name = obj.name;
      }
    }
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, data: head });
    return head;
  } catch { /* ignore */ }
  return null;
}

/**
 * pi message entry -> 内部消息格式。
 * 与 omp 的差异：content 可为 string；assistant 自带 model；
 * usage 字段为 input/output/cacheRead/cacheWrite（另有 reasoning/cost 忽略）。
 */
function piMessageToInternal(entry) {
  const msg = entry.message;
  const ts = entry.timestamp
    ? new Date(entry.timestamp).toISOString()
    : (msg.timestamp ? new Date(msg.timestamp).toISOString() : null);
  const textOf = (blocks) => (Array.isArray(blocks) ? blocks
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text).join('\n') : '');

  if (msg.role === 'user' || msg.role === 'developer') {
    let text;
    if (typeof msg.content === 'string') {
      text = stripXmlTags(msg.content);
    } else {
      text = stripXmlTags(textOf(msg.content));
    }
    if (!text) return null;
    return { type: 'user', timestamp: ts, text };
  }

  if (msg.role === 'assistant') {
    const blocks = [];
    for (const b of (Array.isArray(msg.content) ? msg.content : [])) {
      if (!b) continue;
      if (b.type === 'thinking' && b.thinking) {
        blocks.push({ type: 'thinking', thinking: b.thinking });
      } else if (b.type === 'text' && b.text) {
        blocks.push({ type: 'text', text: b.text });
      } else if (b.type === 'toolCall' && b.name) {
        let input = b.arguments;
        if (typeof input === 'string') {
          try { input = JSON.parse(input); } catch { /* keep raw */ }
        }
        blocks.push({ type: 'tool_use', name: b.name, input: input === undefined ? null : input });
      }
    }
    if (blocks.length === 0) return null;
    const usage = msg.usage ? {
      input_tokens: msg.usage.input || 0,
      output_tokens: msg.usage.output || 0,
      cache_creation_input_tokens: msg.usage.cacheWrite || 0,
      cache_read_input_tokens: msg.usage.cacheRead || 0,
    } : null;
    return {
      type: 'assistant', timestamp: ts,
      model: msg.model || entry._model || null,
      usage, blocks,
    };
  }

  if (msg.role === 'toolResult') {
    return {
      type: 'tool', timestamp: ts,
      name: msg.toolName || 'tool', toolCallId: msg.toolCallId || null,
      text: textOf(msg.content) || '', isError: !!msg.isError,
    };
  }

  if (msg.role === 'bashExecution' || msg.role === 'pythonExecution') {
    const isBash = msg.role === 'bashExecution';
    const label = isBash ? 'bash' : 'python';
    let text = '';
    if (isBash) {
      text = (msg.command ? '$ ' + msg.command : '') + (msg.output ? '\n' + msg.output : '');
    } else {
      text = (msg.code ? msg.code : '') + (msg.output ? '\n' + msg.output : '');
    }
    return { type: 'tool', timestamp: ts, name: label, toolCallId: null, text: text || '', isError: !!msg.exitCode };
  }

  return null;
}

/**
 * 读取 pi 会话完整数据（头 + 消息 + 统计），带缓存。供 meta 提取与消息解析复用。
 */
function readPiSessionData(filePath) {
  const sessionId = piSessionIdFromPath(filePath);
  const cacheKey = 'pi:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(PI_SESSION_META_DIR, sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime) {
    return cached.data;
  }

  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const entries = [];
    let head = { id: null, name: null, timestamp: null, cwd: null };
    let currentModel = null;
    let firstTs = null;
    let lastTs = null;
    let firstUserText = null;

    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'session') {
        head.id = obj.id || head.id;
        head.timestamp = obj.timestamp || head.timestamp;
        head.cwd = obj.cwd || head.cwd;
        continue;
      }
      if (obj.type === 'session_info' && obj.name) {
        head.name = obj.name; // 最后一个 session_info 生效（与 pi getSessionName 一致）
        continue;
      }
      if (obj.type === 'model_change') {
        // pi 字段为 modelId（omp 为 model），兼容两者
        currentModel = obj.modelId || obj.model || currentModel;
        continue;
      }
      if (obj.type === 'message' && obj.message && typeof obj.message.role === 'string') {
        obj._model = currentModel;
        entries.push(obj);
        if (obj.timestamp) {
          if (!firstTs || obj.timestamp < firstTs) firstTs = obj.timestamp;
          if (!lastTs || obj.timestamp > lastTs) lastTs = obj.timestamp;
        }
        if (!firstUserText && obj.message.role === 'user') {
          let t = '';
          if (typeof obj.message.content === 'string') {
            t = obj.message.content;
          } else if (Array.isArray(obj.message.content)) {
            t = obj.message.content
              .filter(b => b && b.type === 'text' && typeof b.text === 'string')
              .map(b => b.text).join('\n');
          }
          t = stripXmlTags(t).trim();
          if (t) firstUserText = t.substring(0, 100);
        }
      }
    }

    // Token 用量聚合（assistant usage）
    const usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let messageCount = 0;
    for (const e of entries) {
      const m = e.message;
      if (m.role === 'user' || m.role === 'assistant') messageCount++;
      if (m.role === 'assistant' && m.usage) {
        usageTotals.input += m.usage.input || 0;
        usageTotals.output += m.usage.output || 0;
        usageTotals.cacheRead += m.usage.cacheRead || 0;
        usageTotals.cacheWrite += m.usage.cacheWrite || 0;
      }
    }

    const data = {
      head,
      entries,
      messageCount,
      usageTotals,
      model: currentModel, // 会话内最后一次 model_change 的模型
      created: head.timestamp || (firstTs ? new Date(firstTs).toISOString() : stat.birthtime.toISOString()),
      modified: lastTs ? new Date(lastTs).toISOString() : stat.mtime.toISOString(),
      firstPrompt: firstUserText || null,
    };
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, sidecarMtime, data });
    return data;
  } catch {
    return null;
  }
}

/**
 * 提取 pi 会话元数据。
 */
function extractPiSessionMeta(filePath, sessionId, projectPath) {
  const data = readPiSessionData(filePath);
  if (!data) return null;
  const sidecar = readSidecarMeta(PI_SESSIONS_DIR, sessionId);
  return {
    sessionId,
    firstPrompt: data.firstPrompt || 'No prompt',
    customName: sidecar.customName || null,
    displayName: sidecar.customName || data.head.name || data.firstPrompt || 'Untitled',
    messageCount: data.messageCount,
    created: data.created,
    modified: data.modified,
    gitBranch: null,
    projectPath: projectPath || data.head.cwd || null,
    tags: sidecar.tags || [],
    isFavorite: sidecar.isFavorite || false,
    isDeleted: sidecar.isDeleted || false,
    source: 'pi',
    model: data.model || null,
  };
}

/**
 * 解析 pi 会话为内部消息格式。
 */
function parsePiSession(filePath) {
  const data = readPiSessionData(filePath);
  if (!data) return { messages: [], customNameFromJsonl: null };
  const rawMessages = [];
  for (const entry of data.entries) {
    const msg = piMessageToInternal(entry);
    if (msg) rawMessages.push(msg);
  }
  return { messages: mergeAssistantTurns(rawMessages), customNameFromJsonl: data.head.name || null };
}

// pi 项目缓存（30 秒 TTL）
const piProjectCache = new Map();
let piProjectCacheTime = 0;
const PI_CACHE_TTL = 30000;

/**
 * 列出 pi 项目（按 cwd 编码目录分组）。
 */
function listPiProjects() {
  const projectMap = new Map();
  if (!fs.existsSync(PI_SESSIONS_DIR)) return [];

  for (const filePath of findPiJsonlFiles()) {
    const head = readPiSessionHead(filePath);
    const sessionId = piSessionIdFromPath(filePath);
    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }

    const projDirName = path.basename(path.dirname(filePath));
    const projectId = 'pi:' + projDirName;
    // 项目路径优先取 session header 的 cwd（最准确），否则解码目录名（编码与 omp 相同）
    const projectPath = (head && head.cwd) || decodeOmpDirName(projDirName) || 'unknown';

    if (!projectMap.has(projectId)) {
      projectMap.set(projectId, { projectId, projectPath, sessions: [] });
    }
    projectMap.get(projectId).sessions.push({
      sessionId,
      filePath,
      displayName: (head && head.name) || null,
      modified: stat.mtime.toISOString(),
      model: null,
    });
  }
  return Array.from(projectMap.values());
}

function getPiProjects() {
  const now = Date.now();
  if (now - piProjectCacheTime < PI_CACHE_TTL && piProjectCache.size > 0) {
    return Array.from(piProjectCache.values());
  }
  const projects = listPiProjects();
  piProjectCache.clear();
  for (const p of projects) {
    piProjectCache.set(p.projectId, p);
  }
  piProjectCacheTime = now;
  return projects;
}

function findPiSessionFile(sessionId) {
  const projects = getPiProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return sess.filePath;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// DeepSeek Harness (dsh) 数据源
// 目录布局: ~/.dsh/sessions/<projectKey>/<sessionId>/session.jsonl.zstd
// 文件结构: Zstandard 多帧串联容器（每帧一个独立可解码的完整帧，尾部可能有
//   正在写入的未完成帧），解码后为 JSONL：
//   第1行  session header: {"type":"session","version":0,"id":"<uuid>","createdAt":<ms>,"cwd":"D:\\..."}
//   之后   events: {"type":"user/message|assistant/message|tool/call|tool/result|
//                     session/title|request/header|turn/start|step/start|...","seq":N,"time":<ms>,"data":{...}}
//   - 用户输入事件的 source.kind === 'user'；plugin/skill-catalog 等为系统注入（过滤掉）
//   - session/title 事件提供会话标题（provider 生成优先，fallback 截断标题次之）
//   - assistant/message 自带 usage: inputTokens/outputTokens/cacheReadTokens/reasoningTokens
//   - 会话被 fork 时含 seed 事件（session/end-seed 之前的为继承历史，一并展示）
// ---------------------------------------------------------------------------

// zstd 支持自 Node 22.2（node:zlib.zstdDecompressSync）；旧版本自动停用该数据源
const DSH_HAS_ZSTD = typeof require('zlib').zstdDecompressSync === 'function';
const DSH_ZSTD_MAGIC = 4247762216; // 0xFD2FB528 little-endian

/**
 * 扫描 zstd 串联帧边界（与 dsh-session-persistence-jsonl 的 scanZstdFrames 同构）。
 * @returns {{ frames: Array<{start:number,end:number}>, tornStart?: number }}
 */
function scanDshZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== DSH_ZSTD_MAGIC) {
      return { frames, tornStart: start }; // 损坏或非 zstd，丢弃后续
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) return { frames, tornStart: start };
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = blockHeader >>> 1 & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) return { frames, tornStart: start };
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}

/**
 * 同步解码 session.jsonl.zstd 为明文 JSONL。
 * 完整帧用同步 API 解码；尾部未完成帧（活跃会话的 flush 帧）跳过——
 * 会话结束写入后帧即完整，故仅活跃会话可能缺失最后一批增量。
 */
function decodeDshSessionFile(filePath) {
  if (!DSH_HAS_ZSTD) throw new Error('DSH 会话读取需要 Node >= 22.2（node:zlib zstd 支持）');
  const zlib = require('zlib');
  const buf = fs.readFileSync(filePath);
  const { frames } = scanDshZstdFrames(buf);
  let out = '';
  for (const f of frames) {
    out += zlib.zstdDecompressSync(buf.subarray(f.start, f.end)).toString('utf-8');
  }
  return out;
}

/** 将 DSH content blocks（OpenAI 风格）拼接为纯文本。 */
function dshBlocksToText(blocks) {
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  const walk = (bs) => {
    for (const b of bs) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'tool-result' && Array.isArray(b.content)) walk(b.content);
    }
  };
  walk(blocks);
  return parts.join('\n');
}

/**
 * DSH event -> 内部消息格式（与 omp/pi 相同的统一结构）。
 * user 只保留真实用户输入（source.kind === 'user'，过滤插件/系统注入）。
 */
function dshEventToInternal(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data || {};
  const ts = typeof event.time === 'number' ? new Date(event.time).toISOString() : null;

  if (event.type === 'user/message') {
    const kind = data.source && data.source.kind;
    if (kind && kind !== 'user') return null;
    const text = dshBlocksToText(data.content);
    if (!text || !text.trim()) return null;
    return { type: 'user', timestamp: ts, text: stripXmlTags(text) };
  }

  if (event.type === 'assistant/message') {
    const message = data.message || {};
    const blocks = [];
    for (const b of (Array.isArray(message.content) ? message.content : [])) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'reasoning' && b.text) {
        blocks.push({ type: 'thinking', thinking: b.text });
      } else if (b.type === 'text' && b.text) {
        blocks.push({ type: 'text', text: b.text });
      } else if (b.type === 'tool-call' && b.name) {
        let input = b.arguments;
        if (typeof input === 'string') {
          try { input = JSON.parse(input); } catch { /* keep raw */ }
        }
        blocks.push({ type: 'tool_use', name: b.name, input: input === undefined ? null : input });
      }
    }
    if (blocks.length === 0) return null;
    const usage = data.usage ? {
      input_tokens: data.usage.inputTokens || 0,
      output_tokens: data.usage.outputTokens || 0,
      cache_creation_input_tokens: data.usage.cacheWriteTokens || data.usage.cacheCreationTokens || 0,
      cache_read_input_tokens: data.usage.cacheReadTokens || 0,
    } : null;
    const model = (message.source && message.source.model) || null;
    return { type: 'assistant', timestamp: ts, model, usage, blocks };
  }

  if (event.type === 'tool/result') {
    const message = data.message || {};
    const callId = (message.source && message.source.callId) || null;
    let isError = false;
    let text = '';
    if (Array.isArray(message.content)) {
      const parts = [];
      for (const b of message.content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool-result') {
          if (b.isError) isError = true;
          if (Array.isArray(b.content)) {
            for (const inner of b.content) {
              if (inner && inner.type === 'text' && typeof inner.text === 'string') parts.push(inner.text);
            }
          }
        }
      }
      text = parts.join('\n');
    }
    return { type: 'tool', timestamp: ts, name: data.name || 'tool', toolCallId: callId, text, isError };
  }

  return null;
}

/**
 * 读取 DSH 会话完整数据（头 + 事件 + 统计），带 mtime + sidecar mtime 缓存。
 */
function readDshSessionData(filePath) {
  const sessionId = path.basename(path.dirname(filePath));
  const cacheKey = 'dsh:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(DSH_SESSION_META_DIR, sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime) {
    return cached.data;
  }

  try {
    const content = decodeDshSessionFile(filePath);
    const head = { id: null, createdAt: null, cwd: null, delegationDepth: 0, agentPreset: null };
    const events = [];
    let currentModel = null;
    let currentProvider = null;
    let firstTs = null;
    let lastTs = null;
    let firstUserText = null;
    let title = null;
    let titleKind = null;

    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (!obj || typeof obj !== 'object') continue;

      if (obj.type === 'session') {
        head.id = obj.id || head.id;
        head.createdAt = obj.createdAt != null ? obj.createdAt : head.createdAt;
        head.cwd = obj.cwd || head.cwd;
        head.delegationDepth = obj.delegationDepth || 0;
        head.agentPreset = obj.agentPreset || null;
        continue;
      }

      const data = obj.data || {};
      const time = typeof obj.time === 'number' ? obj.time : null;
      if (time) {
        if (!firstTs || time < firstTs) firstTs = time;
        if (!lastTs || time > lastTs) lastTs = time;
      }

      if (obj.type === 'session/title' && data.title) {
        // 最后写入的标题生效；provider（LLM 生成）优先于 fallback 截断
        if (!title || (data.source && data.source.kind === 'provider') || titleKind !== 'provider') {
          title = data.title;
          titleKind = (data.source && data.source.kind) || null;
        }
        continue;
      }

      if (obj.type === 'request/header' && data.header && data.header.config) {
        currentModel = data.header.config.model || currentModel;
        currentProvider = data.header.config.provider || currentProvider;
        continue;
      }
      if (obj.type === 'request/context') {
        currentModel = data.model || currentModel;
        currentProvider = data.provider || currentProvider;
        continue;
      }

      if (obj.type === 'user/message') {
        const kind = data.source && data.source.kind;
        if (kind && kind !== 'user') continue;
        if (!firstUserText) {
          const t = dshBlocksToText(data.content);
          if (t && t.trim()) firstUserText = stripXmlTags(t).trim().substring(0, 100);
        }
      }

      if (obj.type === 'assistant/message') {
        const m = data.message || {};
        if (m.source && m.source.model) currentModel = m.source.model;
        if (m.source && m.source.provider) currentProvider = m.source.provider;
      }

      events.push(obj);
    }

    // Token 用量聚合
    const usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let messageCount = 0;
    for (const e of events) {
      const d = e.data || {};
      if (e.type === 'user/message') {
        const kind = d.source && d.source.kind;
        if (kind && kind !== 'user') continue;
        messageCount++;
      } else if (e.type === 'assistant/message') {
        messageCount++;
        if (d.usage) {
          usageTotals.input += d.usage.inputTokens || 0;
          usageTotals.output += d.usage.outputTokens || 0;
          usageTotals.cacheRead += d.usage.cacheReadTokens || 0;
          usageTotals.cacheWrite += d.usage.cacheWriteTokens || d.usage.cacheCreationTokens || 0;
        }
      }
    }

    const data = {
      head,
      events,
      messageCount,
      usageTotals,
      model: currentModel || null,
      provider: currentProvider || null,
      title: title || null,
      created: head.createdAt != null
        ? new Date(head.createdAt).toISOString()
        : (firstTs ? new Date(firstTs).toISOString() : stat.birthtime.toISOString()),
      modified: lastTs ? new Date(lastTs).toISOString() : stat.mtime.toISOString(),
      firstPrompt: firstUserText || null,
    };
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, sidecarMtime, data });
    return data;
  } catch {
    return null;
  }
}

/**
 * 提取 DSH 会话元数据。
 */
function extractDshSessionMeta(filePath, sessionId, projectPath) {
  const data = readDshSessionData(filePath);
  if (!data) return null;
  const sidecar = readSidecarMeta(DSH_SESSIONS_DIR, sessionId);
  return {
    sessionId,
    firstPrompt: data.firstPrompt || 'No prompt',
    customName: sidecar.customName || null,
    displayName: sidecar.customName || data.title || data.firstPrompt || 'Untitled',
    messageCount: data.messageCount,
    created: data.created,
    modified: data.modified,
    gitBranch: null,
    projectPath: projectPath || data.head.cwd || null,
    tags: sidecar.tags || [],
    isFavorite: sidecar.isFavorite || false,
    isDeleted: sidecar.isDeleted || false,
    source: 'dsh',
    model: data.model || null,
    provider: data.provider || null,
  };
}

/**
 * 解析 DSH 会话为内部消息格式。
 */
function parseDshSession(filePath) {
  const data = readDshSessionData(filePath);
  if (!data) return { messages: [], customNameFromJsonl: null };
  const rawMessages = [];
  for (const event of data.events) {
    const msg = dshEventToInternal(event);
    if (msg) rawMessages.push(msg);
  }
  return { messages: mergeAssistantTurns(rawMessages), customNameFromJsonl: data.title || null };
}

/**
 * 读取 DSH 会话头部信息（仅解码第一帧，快速列表标题回退）。
 * 返回 { id, createdAt, cwd }；标题需完整读取（session/title 事件可能在任意位置）。
 */
function readDshSessionHead(filePath) {
  const cacheKey = 'dsh-head:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs) return cached.data;

  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.min(64 * 1024, stat.size));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);

    // 从缓冲区开头扫描完整 zstd 帧并解码（header 行位于第一帧）
    let head = { id: null, createdAt: null, cwd: null };
    const zlib = require('zlib');
    const { frames } = scanDshZstdFrames(buf.subarray(0, bytesRead));
    if (frames.length > 0) {
      const decoded = zlib.zstdDecompressSync(buf.subarray(frames[0].start, frames[0].end)).toString('utf-8');
      const firstLine = decoded.split(/\r?\n/)[0];
      if (firstLine && firstLine.trim()) {
        const obj = JSON.parse(firstLine);
        if (obj && obj.type === 'session') {
          head = {
            id: obj.id || null,
            createdAt: obj.createdAt != null ? obj.createdAt : null,
            cwd: obj.cwd || null,
          };
        }
      }
    }
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, data: head });
    return head;
  } catch {
    return null;
  }
}

// dsh 项目缓存（30 秒 TTL）
const dshProjectCache = new Map();
let dshProjectCacheTime = 0;
const DSH_CACHE_TTL = 30000;

/**
 * 列出 dsh 项目（按 projectKey 目录分组）。
 * projectKey 是 cwd 的有损编码（分隔符变 '-'），项目路径优先取 header.cwd。
 */
function listDshProjects() {
  const projectMap = new Map();
  if (!DSH_HAS_ZSTD || !fs.existsSync(DSH_SESSIONS_DIR)) return [];

  for (const projDir of fs.readdirSync(DSH_SESSIONS_DIR, { withFileTypes: true })) {
    if (!projDir.isDirectory() || projDir.name.startsWith('.') || projDir.name === 'session-meta') continue;
    const projPath = path.join(DSH_SESSIONS_DIR, projDir.name);
    let sessionDirs;
    try {
      sessionDirs = fs.readdirSync(projPath, { withFileTypes: true });
    } catch { continue; }

    const projectId = 'dsh:' + projDir.name;
    let projectPath = null;

    for (const sessDir of sessionDirs) {
      if (!sessDir.isDirectory() || sessDir.name.startsWith('.')) continue;
      const sessPath = path.join(projPath, sessDir.name);
      let files;
      try {
        files = fs.readdirSync(sessPath);
      } catch { continue; }
      const logFile = files.find(f => f === 'session.jsonl.zstd' || f === 'session.jsonl');
      if (!logFile) continue;
      const filePath = path.join(sessPath, logFile);

      const head = readDshSessionHead(filePath);
      if (head && head.cwd) projectPath = projectPath || head.cwd;

      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }

      if (!projectMap.has(projectId)) {
        projectMap.set(projectId, { projectId, projectPath: projectPath || 'unknown', sessions: [] });
      }
      projectMap.get(projectId).sessions.push({
        sessionId: sessDir.name,
        filePath,
        displayName: null, // 标题需完整读取（extractDshSessionMeta 兜底）
        modified: stat.mtime.toISOString(),
        model: null,
      });
    }
  }
  return Array.from(projectMap.values());
}

function getDshProjects() {
  const now = Date.now();
  if (now - dshProjectCacheTime < DSH_CACHE_TTL && dshProjectCache.size > 0) {
    return Array.from(dshProjectCache.values());
  }
  const projects = listDshProjects();
  dshProjectCache.clear();
  for (const p of projects) {
    dshProjectCache.set(p.projectId, p);
  }
  dshProjectCacheTime = now;
  return projects;
}

function findDshSessionFile(sessionId) {
  const projects = getDshProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return sess.filePath;
    }
  }
  return null;
}

function isDshProject(pid) {
  return pid.startsWith('dsh:');
}

/**
 * dsh resume 命令：优先 tui profile（官方支持 --resume），否则退回 web profile。
 */
function dshResumeCommand(sessionId) {
  let profiles = [];
  try {
    profiles = fs.readdirSync(path.join(DSH_DIR, 'profiles')).filter(p => p !== 'node_modules');
  } catch { /* no profiles */ }
  if (profiles.includes('tui')) return 'dsh --profile tui --resume ' + sessionId;
  return 'dsh --profile web';
}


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

  // Reasonix 项目（按路径合并）
  const reasonixMap = new Map();
  const reasonixProjects = getReasonixProjects();
  for (const rp of reasonixProjects) {
    const sessionCount = rp.sessions.filter(s => {
      const meta = extractReasonixSessionMeta(s.filePath, s.sessionId);
      return meta && meta.messageCount > 0 && !meta.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(rp.projectPath || 'unknown');

    if (reasonixMap.has(displayPath)) {
      reasonixMap.get(displayPath).sessionCount += sessionCount;
      reasonixMap.get(displayPath).ids.push(rp.projectId);
    } else {
      reasonixMap.set(displayPath, {
        id: rp.projectId,
        ids: [rp.projectId],
        name: displayPath,
        shortName: displayPath,
        sessionCount,
        source: 'reasonix',
      });
    }
  }
  for (const [key, proj] of reasonixMap) {
    projects.push(proj);
    if (proj.ids.length > 1) {
      mergedProjectIds.set(proj.id, proj.ids);
    }
  }

  // omp 项目（按路径合并）
  const ompMap = new Map();
  const ompProjects = getOmpProjects();
  for (const op of ompProjects) {
    const sessionCount = op.sessions.filter(s => {
      const sidecar = readSidecarMeta(OMP_SESSION_META_DIR, s.sessionId);
      return !sidecar.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(op.projectPath || 'unknown');

    if (ompMap.has(displayPath)) {
      ompMap.get(displayPath).sessionCount += sessionCount;
      ompMap.get(displayPath).ids.push(op.projectId);
    } else {
      ompMap.set(displayPath, {
        id: op.projectId,
        ids: [op.projectId],
        name: displayPath,
        shortName: displayPath,
        sessionCount,
        source: 'omp',
      });
    }
  }
  for (const [key, proj] of ompMap) {
    projects.push(proj);
    if (proj.ids.length > 1) {
      mergedProjectIds.set(proj.id, proj.ids);
    }
  }

  // pi 项目（按路径合并）
  const piMap = new Map();
  const piProjects = getPiProjects();
  for (const pp of piProjects) {
    const sessionCount = pp.sessions.filter(s => {
      const sidecar = readSidecarMeta(PI_SESSIONS_DIR, s.sessionId);
      return !sidecar.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(pp.projectPath || 'unknown');

    if (piMap.has(displayPath)) {
      piMap.get(displayPath).sessionCount += sessionCount;
      piMap.get(displayPath).ids.push(pp.projectId);
    } else {
      piMap.set(displayPath, {
        id: pp.projectId,
        ids: [pp.projectId],
        name: displayPath,
        shortName: displayPath,
        sessionCount,
        source: 'pi',
      });
    }
  }
  for (const [key, proj] of piMap) {
    projects.push(proj);
    if (proj.ids.length > 1) {
      mergedProjectIds.set(proj.id, proj.ids);
    }
  }

  // dsh 项目（按路径合并）
  const dshMap = new Map();
  const dshProjects = getDshProjects();
  for (const dp of dshProjects) {
    const sessionCount = dp.sessions.filter(s => {
      const meta = extractDshSessionMeta(s.filePath, s.sessionId, dp.projectPath);
      return meta && meta.messageCount > 0 && !meta.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(dp.projectPath || 'unknown');

    if (dshMap.has(displayPath)) {
      dshMap.get(displayPath).sessionCount += sessionCount;
      dshMap.get(displayPath).ids.push(dp.projectId);
    } else {
      dshMap.set(displayPath, {
        id: dp.projectId,
        ids: [dp.projectId],
        name: displayPath,
        shortName: displayPath,
        sessionCount,
        source: 'dsh',
      });
    }
  }
  for (const [key, proj] of dshMap) {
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

  // --- Reasonix ---
  if (!sourceFilter || sourceFilter === 'reasonix') {
    const reasonixProjects = getReasonixProjects();
    for (const rp of reasonixProjects) {
      for (const sess of rp.sessions) {
        if (lite) {
          const sidecar = readSidecarMeta(REASONIX_SESSION_META_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: rp.projectId,
            projectDir: rp.projectPath || null,
            source: 'reasonix',
            createdAt: null,
            lastActiveAt: sess.modified || null,
            messageCount: 0,
            tags: sidecar.tags || [],
            isFavorite: !!sidecar.isFavorite,
            resumeCommand: `reasonix --resume ${sess.sessionId}`,
            sourcePath: sess.filePath,
            lite: true,
          });
        } else {
          const meta = extractReasonixSessionMeta(sess.filePath, sess.sessionId);
          if (!meta || meta.messageCount === 0 || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: rp.projectId,
            projectDir: rp.projectPath || null,
            source: 'reasonix',
            createdAt: meta.created,
            lastActiveAt: meta.modified,
            messageCount: meta.messageCount,
            tags: meta.tags,
            isFavorite: meta.isFavorite,
            resumeCommand: `reasonix --resume ${meta.sessionId}`,
            sourcePath: sess.filePath,
          });
        }
      }
    }
  }

  // --- omp ---
  if (!sourceFilter || sourceFilter === 'omp') {
    const ompProjects = getOmpProjects();
    for (const op of ompProjects) {
      for (const sess of op.sessions) {
        if (lite) {
          const sidecar = readSidecarMeta(OMP_SESSION_META_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: op.projectId,
            projectDir: op.projectPath || null,
            source: 'omp',
            createdAt: null,
            lastActiveAt: sess.modified || null,
            messageCount: 0,
            tags: sidecar.tags || [],
            isFavorite: !!sidecar.isFavorite,
            resumeCommand: `omp --resume ${sess.sessionId}`,
            sourcePath: sess.filePath,
            lite: true,
          });
        } else {
          const meta = extractOmpSessionMeta(sess.filePath, sess.sessionId, op.projectPath);
          if (!meta || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: op.projectId,
            projectDir: op.projectPath || null,
            source: 'omp',
            createdAt: meta.created,
            lastActiveAt: meta.modified,
            messageCount: meta.messageCount,
            tags: meta.tags,
            isFavorite: meta.isFavorite,
            resumeCommand: `omp --resume ${meta.sessionId}`,
            sourcePath: sess.filePath,
          });
        }
      }
    }
  }

  // --- pi ---
  if (!sourceFilter || sourceFilter === 'pi') {
    const piProjects = getPiProjects();
    for (const pp of piProjects) {
      for (const sess of pp.sessions) {
        if (lite) {
          const sidecar = readSidecarMeta(PI_SESSIONS_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: pp.projectId,
            projectDir: pp.projectPath || null,
            source: 'pi',
            createdAt: null,
            lastActiveAt: sess.modified || null,
            messageCount: 0,
            tags: sidecar.tags || [],
            isFavorite: !!sidecar.isFavorite,
            resumeCommand: `pi --session ${sess.sessionId}`,
            sourcePath: sess.filePath,
            lite: true,
          });
        } else {
          const meta = extractPiSessionMeta(sess.filePath, sess.sessionId, pp.projectPath);
          if (!meta || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: pp.projectId,
            projectDir: pp.projectPath || null,
            source: 'pi',
            createdAt: meta.created,
            lastActiveAt: meta.modified,
            messageCount: meta.messageCount,
            tags: meta.tags,
            isFavorite: meta.isFavorite,
            resumeCommand: `pi --session ${meta.sessionId}`,
            sourcePath: sess.filePath,
          });
        }
      }
    }
  }

  // --- dsh ---
  if (!sourceFilter || sourceFilter === 'dsh') {
    const dshProjects = getDshProjects();
    for (const dp of dshProjects) {
      for (const sess of dp.sessions) {
        if (lite) {
          const sidecar = readSidecarMeta(DSH_SESSIONS_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: dp.projectId,
            projectDir: dp.projectPath || null,
            source: 'dsh',
            createdAt: null,
            lastActiveAt: sess.modified || null,
            messageCount: 0,
            tags: sidecar.tags || [],
            isFavorite: !!sidecar.isFavorite,
            resumeCommand: dshResumeCommand(sess.sessionId),
            sourcePath: sess.filePath,
            lite: true,
          });
        } else {
          const meta = extractDshSessionMeta(sess.filePath, sess.sessionId, dp.projectPath);
          if (!meta || meta.messageCount === 0 || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: dp.projectId,
            projectDir: dp.projectPath || null,
            source: 'dsh',
            createdAt: meta.created,
            lastActiveAt: meta.modified,
            messageCount: meta.messageCount,
            tags: meta.tags,
            isFavorite: meta.isFavorite,
            resumeCommand: dshResumeCommand(meta.sessionId),
            sourcePath: sess.filePath,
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

    // Handle Reasonix projects
    if (isReasonixProject(pid)) {
      const reasonixProjects = getReasonixProjects();
      const allIds = mergedProjectIds.get(pid) || [pid];
      const sessions = [];
      for (const rp of reasonixProjects) {
        if (allIds.includes(rp.projectId)) {
          for (const sess of rp.sessions) {
            const meta = extractReasonixSessionMeta(sess.filePath, sess.sessionId);
            if (meta && meta.messageCount > 0 && !meta.isDeleted) {
              sessions.push(meta);
            }
          }
        }
      }
      sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
      return res.json(sessions);
    }

    // Handle omp projects
    if (isOmpProject(pid)) {
      const ompProjects = getOmpProjects();
      const allIds = mergedProjectIds.get(pid) || [pid];
      const sessions = [];
      for (const op of ompProjects) {
        if (allIds.includes(op.projectId)) {
          for (const sess of op.sessions) {
            const meta = extractOmpSessionMeta(sess.filePath, sess.sessionId, op.projectPath);
            if (!meta.isDeleted) {
              sessions.push(meta);
            }
          }
        }
      }
      sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
      return res.json(sessions);
    }

    // Handle pi projects
    if (isPiProject(pid)) {
      const piProjects = getPiProjects();
      const allIds = mergedProjectIds.get(pid) || [pid];
      const sessions = [];
      for (const pp of piProjects) {
        if (allIds.includes(pp.projectId)) {
          for (const sess of pp.sessions) {
            const meta = extractPiSessionMeta(sess.filePath, sess.sessionId, pp.projectPath);
            if (!meta.isDeleted) {
              sessions.push(meta);
            }
          }
        }
      }
      sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
      return res.json(sessions);
    }

    // Handle dsh projects
    if (isDshProject(pid)) {
      const dshProjects = getDshProjects();
      const allIds = mergedProjectIds.get(pid) || [pid];
      const sessions = [];
      for (const dp of dshProjects) {
        if (allIds.includes(dp.projectId)) {
          for (const sess of dp.sessions) {
            const meta = extractDshSessionMeta(sess.filePath, sess.sessionId, dp.projectPath);
            if (meta && meta.messageCount > 0 && !meta.isDeleted) {
              sessions.push(meta);
            }
          }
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

      // Subagent sessions are filtered out of the list; guard the detail route too.
      if (sessionMeta && sessionMeta.source && typeof sessionMeta.source === 'object' && sessionMeta.source.subagent) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const sidecar = readSidecarMeta(CODEX_SESSIONS_DIR, sid);
      return res.json({
        source,
        sessionMeta,
        rawEvents,
        customName: sidecar.customName || null,
        tags: sidecar.tags || [],
        isFavorite: sidecar.isFavorite || false,
        totalMessages: rawEvents.filter(e =>
          (e.type === 'response_item' && e.payload && e.payload.type === 'message') ||
          (e.type === 'event_msg' && e.payload && (e.payload.type === 'user_message' || e.payload.type === 'agent_message'))
        ).length,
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

    // Handle Reasonix sessions
    if (isReasonixProject(pid)) {
      const reasonixFile = findReasonixSessionFile(sid);
      if (!reasonixFile || !fs.existsSync(reasonixFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parseReasonixMessages(reasonixFile);
      const sidecar = readSidecarMeta(REASONIX_SESSION_META_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const branchMeta = readReasonixBranchMeta(reasonixFile);

      return res.json({
        source: 'reasonix',
        messages,
        model: reasonixBranchMetaField(branchMeta, 'model', 'Model'),
        customName,
        tags,
        isFavorite,
        fileChanges: [], // Reasonix 不记录文件变更（Diff 视图不适用）
        totalMessages: messages.length,
        page: 1,
        pageSize: messages.length,
        totalPages: 1,
      });
    }

    // Handle omp sessions
    if (isOmpProject(pid)) {
      const ompFile = findOmpSessionFile(sid);
      if (!ompFile || !fs.existsSync(ompFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parseOmpSession(ompFile);
      const sidecar = readSidecarMeta(OMP_SESSION_META_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const ompData = readOmpSessionData(ompFile);

      return res.json({
        source: 'omp',
        messages,
        model: ompData && ompData.model || null,
        customName,
        tags,
        isFavorite,
        fileChanges: [], // omp 不记录文件变更（Diff 视图不适用）
        totalMessages: messages.length,
        page: 1,
        pageSize: messages.length,
        totalPages: 1,
      });
    }

    // Handle pi sessions
    if (isPiProject(pid)) {
      const piFile = findPiSessionFile(sid);
      if (!piFile || !fs.existsSync(piFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parsePiSession(piFile);
      const sidecar = readSidecarMeta(PI_SESSIONS_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const piData = readPiSessionData(piFile);

      return res.json({
        source: 'pi',
        messages,
        model: piData && piData.model || null,
        customName,
        tags,
        isFavorite,
        fileChanges: [], // pi 不记录文件变更（Diff 视图不适用）
        totalMessages: messages.length,
        page: 1,
        pageSize: messages.length,
        totalPages: 1,
      });
    }

    // Handle dsh sessions
    if (isDshProject(pid)) {
      const dshFile = findDshSessionFile(sid);
      if (!dshFile || !fs.existsSync(dshFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parseDshSession(dshFile);
      const sidecar = readSidecarMeta(DSH_SESSIONS_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const dshData = readDshSessionData(dshFile);

      return res.json({
        source: 'dsh',
        messages,
        model: dshData && dshData.model || null,
        customName,
        tags,
        isFavorite,
        fileChanges: [], // dsh 不记录文件变更（Diff 视图不适用）
        totalMessages: messages.length,
        page: 1,
        pageSize: messages.length,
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
        } else if (isReasonixProject(pid)) {
          existing = readSidecarMeta(REASONIX_SESSION_META_DIR, sid);
          if (patch.customName !== undefined) existing.customName = patch.customName;
          if (patch.tags !== undefined) existing.tags = patch.tags;
          if (patch.isFavorite !== undefined) existing.isFavorite = patch.isFavorite;
          if (patch.isDeleted !== undefined) existing.isDeleted = patch.isDeleted;
          existing.updatedAt = new Date().toISOString();
          writeSidecarMeta(REASONIX_SESSION_META_DIR, sid, existing);
          for (const [key] of sessionCache) {
            if (String(key).includes(sid)) sessionCache.delete(key);
          }
        } else if (isOmpProject(pid)) {
          existing = readSidecarMeta(OMP_SESSION_META_DIR, sid);
          if (patch.customName !== undefined) existing.customName = patch.customName;
          if (patch.tags !== undefined) existing.tags = patch.tags;
          if (patch.isFavorite !== undefined) existing.isFavorite = patch.isFavorite;
          if (patch.isDeleted !== undefined) existing.isDeleted = patch.isDeleted;
          existing.updatedAt = new Date().toISOString();
          writeSidecarMeta(OMP_SESSION_META_DIR, sid, existing);
          for (const [key] of sessionCache) {
            if (String(key).includes(sid)) sessionCache.delete(key);
          }
        } else if (isPiProject(pid)) {
          existing = readSidecarMeta(PI_SESSIONS_DIR, sid);
          if (patch.customName !== undefined) existing.customName = patch.customName;
          if (patch.tags !== undefined) existing.tags = patch.tags;
          if (patch.isFavorite !== undefined) existing.isFavorite = patch.isFavorite;
          if (patch.isDeleted !== undefined) existing.isDeleted = patch.isDeleted;
          existing.updatedAt = new Date().toISOString();
          writeSidecarMeta(PI_SESSIONS_DIR, sid, existing);
          for (const [key] of sessionCache) {
            if (String(key).includes(sid)) sessionCache.delete(key);
          }
        } else if (isDshProject(pid)) {
          existing = readSidecarMeta(DSH_SESSIONS_DIR, sid);
          if (patch.customName !== undefined) existing.customName = patch.customName;
          if (patch.tags !== undefined) existing.tags = patch.tags;
          if (patch.isFavorite !== undefined) existing.isFavorite = patch.isFavorite;
          if (patch.isDeleted !== undefined) existing.isDeleted = patch.isDeleted;
          existing.updatedAt = new Date().toISOString();
          writeSidecarMeta(DSH_SESSIONS_DIR, sid, existing);
          for (const [key] of sessionCache) {
            if (String(key).includes(sid)) sessionCache.delete(key);
          }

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

    // Handle Reasonix sessions
    if (isReasonixProject(pid)) {
      const reasonixFile = findReasonixSessionFile(sid);
      if (!reasonixFile) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const { customName, tags, isFavorite, isDeleted } = req.body;
      const existing = readSidecarMeta(REASONIX_SESSION_META_DIR, sid);

      if (customName !== undefined) existing.customName = customName;
      if (tags !== undefined) existing.tags = tags;
      if (isFavorite !== undefined) existing.isFavorite = isFavorite;
      if (isDeleted !== undefined) existing.isDeleted = isDeleted;
      existing.updatedAt = new Date().toISOString();

      writeSidecarMeta(REASONIX_SESSION_META_DIR, sid, existing);
      for (const [key] of sessionCache) {
        if (String(key).includes(sid)) sessionCache.delete(key);
      }
      return res.json({ ok: true, meta: existing });
    }

    // Handle omp sessions
    if (isOmpProject(pid)) {
      const ompFile = findOmpSessionFile(sid);
      if (!ompFile) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const { customName, tags, isFavorite, isDeleted } = req.body;
      const existing = readSidecarMeta(OMP_SESSION_META_DIR, sid);

      if (customName !== undefined) existing.customName = customName;
      if (tags !== undefined) existing.tags = tags;
      if (isFavorite !== undefined) existing.isFavorite = isFavorite;
      if (isDeleted !== undefined) existing.isDeleted = isDeleted;
      existing.updatedAt = new Date().toISOString();

      writeSidecarMeta(OMP_SESSION_META_DIR, sid, existing);
      for (const [key] of sessionCache) {
        if (String(key).includes(sid)) sessionCache.delete(key);
      }
      return res.json({ ok: true, meta: existing });
    }

    // Handle pi sessions
    if (isPiProject(pid)) {
      const piFile = findPiSessionFile(sid);
      if (!piFile) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const { customName, tags, isFavorite, isDeleted } = req.body;
      const existing = readSidecarMeta(PI_SESSIONS_DIR, sid);

      if (customName !== undefined) existing.customName = customName;
      if (tags !== undefined) existing.tags = tags;
      if (isFavorite !== undefined) existing.isFavorite = isFavorite;
      if (isDeleted !== undefined) existing.isDeleted = isDeleted;
      existing.updatedAt = new Date().toISOString();

      writeSidecarMeta(PI_SESSIONS_DIR, sid, existing);
      for (const [key] of sessionCache) {
        if (String(key).includes(sid)) sessionCache.delete(key);
      }
      return res.json({ ok: true, meta: existing });
    }

    // Handle dsh sessions
    if (isDshProject(pid)) {
      const dshFile = findDshSessionFile(sid);
      if (!dshFile) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const { customName, tags, isFavorite, isDeleted } = req.body;
      const existing = readSidecarMeta(DSH_SESSIONS_DIR, sid);

      if (customName !== undefined) existing.customName = customName;
      if (tags !== undefined) existing.tags = tags;
      if (isFavorite !== undefined) existing.isFavorite = isFavorite;
      if (isDeleted !== undefined) existing.isDeleted = isDeleted;
      existing.updatedAt = new Date().toISOString();

      writeSidecarMeta(DSH_SESSIONS_DIR, sid, existing);
      for (const [key] of sessionCache) {
        if (String(key).includes(sid)) sessionCache.delete(key);
      }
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

            if (!obj.payload) continue;
            const p = obj.payload;
            let searchText = null;

            if (obj.type === 'response_item' && p.type === 'message') {
              // Modern format: message content is an array of text blocks.
              const isSystemRole = p.role === 'developer' || p.role === 'system';
              if (!isSystemRole) {
                searchText = extractCodexMessageText(p.content);
              }
            } else if (obj.type === 'event_msg' && (p.type === 'user_message' || p.type === 'agent_message') && p.message) {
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

    // Search Reasonix sessions
    if (results.length < MAX_RESULTS) {
      const reasonixProjectsSearch = getReasonixProjects();
      const targetReasonix = projectFilter
        ? reasonixProjectsSearch.filter(p => p.projectId === projectFilter)
        : reasonixProjectsSearch;

      outerReasonix:
      for (const rp of targetReasonix) {
        for (const sess of rp.sessions) {
          if (results.length >= MAX_RESULTS) break outerReasonix;

          const reasonixSidecar = readSidecarMeta(REASONIX_SESSION_META_DIR, sess.sessionId);
          if (reasonixSidecar.isDeleted) continue;

          let content;
          try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

          for (const obj of collectReasonixMessageObjs(content.split(/\r?\n/))) {
            if (results.length >= MAX_RESULTS) break;

            let searchText = null;
            if (obj.role === 'user') {
              searchText = String(obj.content || obj.raw_content || '');
            } else if (obj.role === 'assistant') {
              searchText = String(obj.content || '');
            }
            if (!searchText) continue;

            const lowerText = searchText.toLowerCase();
            const idx = lowerText.indexOf(query);
            if (idx !== -1) {
              const contextStart = Math.max(0, idx - 50);
              const contextEnd = Math.min(searchText.length, idx + query.length + 50);
              const matchContext = (contextStart > 0 ? '...' : '') +
                searchText.substring(contextStart, contextEnd) +
                (contextEnd < searchText.length ? '...' : '');

              results.push({
                projectId: rp.projectId,
                projectName: rp.projectPath,
                sessionId: sess.sessionId,
                sessionName: sess.displayName || sess.sessionId.substring(0, 8),
                matchContext,
                timestamp: obj.createdAt ? new Date(obj.createdAt).toISOString() : null,
              });
              break; // 每个会话最多一条命中
            }
          }
        }
      }
    }

    // Search omp sessions
    if (results.length < MAX_RESULTS) {
      const ompProjectsSearch = getOmpProjects();
      const targetOmp = projectFilter
        ? ompProjectsSearch.filter(p => p.projectId === projectFilter)
        : ompProjectsSearch;

      outerOmp:
      for (const op of targetOmp) {
        for (const sess of op.sessions) {
          if (results.length >= MAX_RESULTS) break outerOmp;

          const ompSidecar = readSidecarMeta(OMP_SESSION_META_DIR, sess.sessionId);
          if (ompSidecar.isDeleted) continue;

          let content;
          try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

          for (const line of content.split(/\r?\n/)) {
            if (results.length >= MAX_RESULTS) break;
            if (!line.trim()) continue;

            let obj;
            try { obj = JSON.parse(line); } catch { continue; }
            if (obj.type !== 'message' || !obj.message || typeof obj.message.role !== 'string') continue;
            const m = obj.message;
            if (m.role !== 'user' && m.role !== 'assistant') continue;

            let searchText = '';
            if (Array.isArray(m.content)) {
              searchText = m.content
                .filter(b => b && (b.type === 'text' || b.type === 'thinking'))
                .map(b => b.text || b.thinking || '')
                .join('\n');
            } else if (typeof m.content === 'string') {
              searchText = m.content;
            }
            if (!searchText) continue;

            const lowerText = searchText.toLowerCase();
            const idx = lowerText.indexOf(query);
            if (idx !== -1) {
              const contextStart = Math.max(0, idx - 50);
              const contextEnd = Math.min(searchText.length, idx + query.length + 50);
              const matchContext = (contextStart > 0 ? '...' : '') +
                searchText.substring(contextStart, contextEnd) +
                (contextEnd < searchText.length ? '...' : '');

              results.push({
                projectId: op.projectId,
                projectName: op.projectPath,
                sessionId: sess.sessionId,
                sessionName: sess.displayName || sess.sessionId.substring(0, 8),
                matchContext,
                timestamp: obj.timestamp || null,
              });
              break; // 每个会话最多一条命中
            }
          }
        }
      }
    }

    // Search pi sessions
    if (results.length < MAX_RESULTS) {
      const piProjectsSearch = getPiProjects();
      const targetPi = projectFilter
        ? piProjectsSearch.filter(p => p.projectId === projectFilter)
        : piProjectsSearch;

      outerPi:
      for (const pp of targetPi) {
        for (const sess of pp.sessions) {
          if (results.length >= MAX_RESULTS) break outerPi;

          const piSidecar = readSidecarMeta(PI_SESSIONS_DIR, sess.sessionId);
          if (piSidecar.isDeleted) continue;

          let content;
          try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

          for (const line of content.split(/\r?\n/)) {
            if (results.length >= MAX_RESULTS) break;
            if (!line.trim()) continue;

            let obj;
            try { obj = JSON.parse(line); } catch { continue; }
            if (obj.type !== 'message' || !obj.message || typeof obj.message.role !== 'string') continue;
            const m = obj.message;
            if (m.role !== 'user' && m.role !== 'assistant') continue;

            let searchText = '';
            if (Array.isArray(m.content)) {
              searchText = m.content
                .filter(b => b && (b.type === 'text' || b.type === 'thinking'))
                .map(b => b.text || b.thinking || '')
                .join('\n');
            } else if (typeof m.content === 'string') {
              searchText = m.content;
            }
            if (!searchText) continue;

            const lowerText = searchText.toLowerCase();
            const idx = lowerText.indexOf(query);
            if (idx !== -1) {
              const contextStart = Math.max(0, idx - 50);
              const contextEnd = Math.min(searchText.length, idx + query.length + 50);
              const matchContext = (contextStart > 0 ? '...' : '') +
                searchText.substring(contextStart, contextEnd) +
                (contextEnd < searchText.length ? '...' : '');

              results.push({
                projectId: pp.projectId,
                projectName: pp.projectPath,
                sessionId: sess.sessionId,
                sessionName: sess.displayName || sess.sessionId.substring(0, 8),
                matchContext,
                timestamp: obj.timestamp || null,
              });
              break; // 每个会话最多一条命中
            }
          }
        }
      }
    }


    // Search dsh sessions
    if (results.length < MAX_RESULTS) {
      const dshProjectsSearch = getDshProjects();
      const targetDsh = projectFilter
        ? dshProjectsSearch.filter(p => p.projectId === projectFilter)
        : dshProjectsSearch;

      outerDsh:
      for (const dp of targetDsh) {
        for (const sess of dp.sessions) {
          if (results.length >= MAX_RESULTS) break outerDsh;

          const dshSidecar = readSidecarMeta(DSH_SESSIONS_DIR, sess.sessionId);
          if (dshSidecar.isDeleted) continue;

          const data = readDshSessionData(sess.filePath);
          if (!data) continue;

          let sessionName = null;
          for (const event of data.events) {
            if (results.length >= MAX_RESULTS) break;
            if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;

            if (event.type === 'user/message') {
              const kind = event.data && event.data.source && event.data.source.kind;
              if (kind && kind !== 'user') continue;
            }

            const text = dshBlocksToText(event.data && event.data.message ? event.data.message.content : (event.data ? event.data.content : null));
            if (!text) continue;

            const lowerText = text.toLowerCase();
            const idx = lowerText.indexOf(query);
            if (idx !== -1) {
              const contextStart = Math.max(0, idx - 50);
              const contextEnd = Math.min(text.length, idx + query.length + 50);
              const matchContext = (contextStart > 0 ? '...' : '') +
                text.substring(contextStart, contextEnd) +
                (contextEnd < text.length ? '...' : '');

              results.push({
                projectId: dp.projectId,
                projectName: dp.projectPath,
                sessionId: sess.sessionId,
                sessionName: sessionName || data.title || sess.sessionId.substring(0, 8),
                matchContext,
                timestamp: event.time ? new Date(event.time).toISOString() : null,
              });
              break; // 每个会话最多一条命中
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

          if (obj.type === 'response_item' && obj.payload) {
            const p = obj.payload;
            if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
              totalMessages++;
              sessionHasMessages = true;
            }
          } else if (obj.type === 'event_msg' && obj.payload) {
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

    // Aggregate Reasonix stats（Reasonix 消息不记录 per-message usage，只统计会话/消息数）
    const reasonixStatsProjects = getReasonixProjects();
    const targetReasonixStats = projectFilter
      ? reasonixStatsProjects.filter(p => p.projectId === projectFilter)
      : reasonixStatsProjects;

    for (const rp of targetReasonixStats) {
      for (const sess of rp.sessions) {
        const reasonixStatsSidecar = readSidecarMeta(REASONIX_SESSION_META_DIR, sess.sessionId);
        if (reasonixStatsSidecar.isDeleted) continue;
        const meta = extractReasonixSessionMeta(sess.filePath, sess.sessionId);
        if (!meta || meta.messageCount === 0) continue;
        totalSessions++;
        totalMessages += meta.messageCount;
      }
    }

    // Aggregate omp stats（usage 挂在 assistant 消息的 usage 字段）
    const ompStatsProjects = getOmpProjects();
    const targetOmpStats = projectFilter
      ? ompStatsProjects.filter(p => p.projectId === projectFilter)
      : ompStatsProjects;

    for (const op of targetOmpStats) {
      let projectInput = 0;
      let projectOutput = 0;
      let projectSessionCount = 0;

      for (const sess of op.sessions) {
        const ompStatsSidecar = readSidecarMeta(OMP_SESSION_META_DIR, sess.sessionId);
        if (ompStatsSidecar.isDeleted) continue;

        const data = readOmpSessionData(sess.filePath);
        if (!data || data.messageCount === 0) continue;
        projectSessionCount++;
        totalMessages += data.messageCount;

        const u = data.usageTotals;
        totalTokens.input += u.input;
        totalTokens.output += u.output;
        totalTokens.cacheRead += u.cacheRead;
        totalTokens.cacheCreation += u.cacheWrite;
        projectInput += u.input;
        projectOutput += u.output;

        // 每日聚合（按会话最后活动时间近似归属）
        if (data.modified) {
          const ts = new Date(data.modified);
          if (ts >= thirtyDaysAgo) {
            const dateStr = ts.toISOString().split('T')[0];
            const existing = dailyMap.get(dateStr) || { input: 0, output: 0 };
            existing.input += u.input;
            existing.output += u.output;
            dailyMap.set(dateStr, existing);
          }
        }

        const model = data.model || 'omp';
        const modelEntry = byModelMap.get(model) || { count: 0, input: 0, output: 0 };
        modelEntry.count += 1;
        modelEntry.input += u.input;
        modelEntry.output += u.output;
        byModelMap.set(model, modelEntry);
      }

      totalSessions += projectSessionCount;

      if (projectInput > 0 || projectOutput > 0) {
        byProjectMap.set(op.projectId, {
          projectId: op.projectId,
          projectName: op.projectPath,
          input: projectInput,
          output: projectOutput,
          source: 'omp',
        });
      }
    }

    // Aggregate pi stats（usage 挂在 assistant 消息的 usage 字段）
    const piStatsProjects = getPiProjects();
    const targetPiStats = projectFilter
      ? piStatsProjects.filter(p => p.projectId === projectFilter)
      : piStatsProjects;

    for (const pp of targetPiStats) {
      let projectInput = 0;
      let projectOutput = 0;
      let projectSessionCount = 0;

      for (const sess of pp.sessions) {
        const piStatsSidecar = readSidecarMeta(PI_SESSIONS_DIR, sess.sessionId);
        if (piStatsSidecar.isDeleted) continue;

        const data = readPiSessionData(sess.filePath);
        if (!data || data.messageCount === 0) continue;
        projectSessionCount++;
        totalMessages += data.messageCount;

        const u = data.usageTotals;
        totalTokens.input += u.input;
        totalTokens.output += u.output;
        totalTokens.cacheRead += u.cacheRead;
        totalTokens.cacheCreation += u.cacheWrite;
        projectInput += u.input;
        projectOutput += u.output;

        // 每日聚合（按会话最后活动时间近似归属）
        if (data.modified) {
          const ts = new Date(data.modified);
          if (ts >= thirtyDaysAgo) {
            const dateStr = ts.toISOString().split('T')[0];
            const existing = dailyMap.get(dateStr) || { input: 0, output: 0 };
            existing.input += u.input;
            existing.output += u.output;
            dailyMap.set(dateStr, existing);
          }
        }

        const model = data.model || 'pi';
        const modelEntry = byModelMap.get(model) || { count: 0, input: 0, output: 0 };
        modelEntry.count += 1;
        modelEntry.input += u.input;
        modelEntry.output += u.output;
        byModelMap.set(model, modelEntry);
      }

      totalSessions += projectSessionCount;

      if (projectInput > 0 || projectOutput > 0) {
        byProjectMap.set(pp.projectId, {
          projectId: pp.projectId,
          projectName: pp.projectPath,
          input: projectInput,
          output: projectOutput,
          source: 'pi',
        });
      }
    }

    // Aggregate dsh stats（usage 挂在 assistant/message 事件的 usage 字段）
    const dshStatsProjects = getDshProjects();
    const targetDshStats = projectFilter
      ? dshStatsProjects.filter(p => p.projectId === projectFilter)
      : dshStatsProjects;

    for (const dp of targetDshStats) {
      let projectInput = 0;
      let projectOutput = 0;
      let projectSessionCount = 0;

      for (const sess of dp.sessions) {
        const dshStatsSidecar = readSidecarMeta(DSH_SESSIONS_DIR, sess.sessionId);
        if (dshStatsSidecar.isDeleted) continue;

        const data = readDshSessionData(sess.filePath);
        if (!data || data.messageCount === 0) continue;
        projectSessionCount++;
        totalMessages += data.messageCount;

        const u = data.usageTotals;
        totalTokens.input += u.input;
        totalTokens.output += u.output;
        totalTokens.cacheRead += u.cacheRead;
        totalTokens.cacheCreation += u.cacheWrite;
        projectInput += u.input;
        projectOutput += u.output;

        // 每日聚合（按会话最后活动时间近似归属）
        if (data.modified) {
          const ts = new Date(data.modified);
          if (ts >= thirtyDaysAgo) {
            const dateStr = ts.toISOString().split('T')[0];
            const existing = dailyMap.get(dateStr) || { input: 0, output: 0 };
            existing.input += u.input;
            existing.output += u.output;
            dailyMap.set(dateStr, existing);
          }
        }

        const model = data.model || 'dsh';
        const modelEntry = byModelMap.get(model) || { count: 0, input: 0, output: 0 };
        modelEntry.count += 1;
        modelEntry.input += u.input;
        modelEntry.output += u.output;
        byModelMap.set(model, modelEntry);
      }

      totalSessions += projectSessionCount;

      if (projectInput > 0 || projectOutput > 0) {
        byProjectMap.set(dp.projectId, {
          projectId: dp.projectId,
          projectName: dp.projectPath,
          input: projectInput,
          output: projectOutput,
          source: 'dsh',
        });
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

    // Add Reasonix sessions to the timeline
    const reasonixProjectsTimeline = getReasonixProjects();
    for (const rp of reasonixProjectsTimeline) {
      const shortName = normalizePath(rp.projectPath);

      for (const sess of rp.sessions) {
        const meta = extractReasonixSessionMeta(sess.filePath, sess.sessionId);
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
          projectId: rp.projectId,
          projectName: shortName,
          title: meta.displayName || 'Untitled',
          messageCount: meta.messageCount || 0,
        });
      }
    }

    // Add omp sessions to the timeline
    const ompProjectsTimeline = getOmpProjects();
    for (const op of ompProjectsTimeline) {
      const shortName = normalizePath(op.projectPath);

      for (const sess of op.sessions) {
        const meta = extractOmpSessionMeta(sess.filePath, sess.sessionId, op.projectPath);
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
          projectId: op.projectId,
          projectName: shortName,
          title: meta.displayName || 'Untitled',
          messageCount: meta.messageCount || 0,
        });
      }
    }

    // Add pi sessions to the timeline
    const piProjectsTimeline = getPiProjects();
    for (const pp of piProjectsTimeline) {
      const shortName = normalizePath(pp.projectPath);

      for (const sess of pp.sessions) {
        const meta = extractPiSessionMeta(sess.filePath, sess.sessionId, pp.projectPath);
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
          projectId: pp.projectId,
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

    // Reasonix / omp / pi / Codex / OpenCode 的 sidecar 标签
    const extraMetaDirs = [
      REASONIX_SESSION_META_DIR,
      OMP_SESSION_META_DIR,
      PI_SESSION_META_DIR,
      path.join(CODEX_SESSIONS_DIR, 'session-meta'),
      OPENCODE_SESSION_META_DIR,
      DSH_SESSION_META_DIR,
    ];
    for (const metaDir of extraMetaDirs) {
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

          // Support both the modern response_item.message format and the legacy
          // event_msg.user_message format. Skip harness-injected prompts.
          let promptText = null;
          let promptTs = null;
          if (obj.type === 'response_item' && obj.payload && obj.payload.type === 'message' && obj.payload.role === 'user') {
            promptText = extractCodexMessageText(obj.payload.content);
            promptTs = obj.timestamp || null;
          } else if (obj.type === 'event_msg' && obj.payload && obj.payload.type === 'user_message') {
            promptText = typeof obj.payload.message === 'string'
              ? obj.payload.message
              : JSON.stringify(obj.payload.message);
            promptTs = obj.timestamp || null;
          }
          if (promptText && !isCodexHarnessInjectedPrompt(promptText)) {
            allPrompts.push({
              projectId: cp.projectId,
              projectName: cp.projectPath,
              sessionId: sess.sessionId,
              sessionName: sess.displayName || sess.sessionId.substring(0, 8),
              text: promptText,
              timestamp: promptTs,
            });
          }
        }
      }
    }

    // Add Reasonix prompts
    const reasonixProjectsPrompts = getReasonixProjects();
    const targetReasonixPrompts = projectFilter
      ? reasonixProjectsPrompts.filter(p => p.projectId === projectFilter)
      : reasonixProjectsPrompts;

    for (const rp of targetReasonixPrompts) {
      for (const sess of rp.sessions) {
        if (sessionFilter && sess.sessionId !== sessionFilter) continue;

        let content;
        try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

        for (const obj of collectReasonixMessageObjs(content.split(/\r?\n/))) {
          if (obj.role === 'user') {
            const text = String(obj.content || obj.raw_content || '').trim();
            if (text) {
              allPrompts.push({
                projectId: rp.projectId,
                projectName: rp.projectPath,
                sessionId: sess.sessionId,
                sessionName: sess.displayName || sess.sessionId.substring(0, 8),
                text,
                timestamp: obj.createdAt ? new Date(obj.createdAt).toISOString() : null,
              });
            }
          }
        }
      }
    }

    // Add omp prompts
    const ompProjectsPrompts = getOmpProjects();
    const targetOmpPrompts = projectFilter
      ? ompProjectsPrompts.filter(p => p.projectId === projectFilter)
      : ompProjectsPrompts;

    for (const op of targetOmpPrompts) {
      for (const sess of op.sessions) {
        if (sessionFilter && sess.sessionId !== sessionFilter) continue;

        let content;
        try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          if (obj.type === 'message' && obj.message && obj.message.role === 'user' && Array.isArray(obj.message.content)) {
            const text = obj.message.content
              .filter(b => b && b.type === 'text' && typeof b.text === 'string')
              .map(b => b.text).join('\n').trim();
            if (text) {
              allPrompts.push({
                projectId: op.projectId,
                projectName: op.projectPath,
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

    // Add pi prompts
    const piProjectsPrompts = getPiProjects();
    const targetPiPrompts = projectFilter
      ? piProjectsPrompts.filter(p => p.projectId === projectFilter)
      : piProjectsPrompts;

    for (const pp of targetPiPrompts) {
      for (const sess of pp.sessions) {
        if (sessionFilter && sess.sessionId !== sessionFilter) continue;

        let content;
        try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          if (obj.type === 'message' && obj.message && obj.message.role === 'user') {
            let text = '';
            if (typeof obj.message.content === 'string') {
              text = obj.message.content;
            } else if (Array.isArray(obj.message.content)) {
              text = obj.message.content
                .filter(b => b && b.type === 'text' && typeof b.text === 'string')
                .map(b => b.text).join('\n');
            }
            text = text.trim();
            if (text) {
              allPrompts.push({
                projectId: pp.projectId,
                projectName: pp.projectPath,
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
      exec(`start "Inkstone" cmd /k "${wslCmd}"`, { windowsHide: false });
      return;
    }
    // Windows：使用 start 命令打开新窗口并执行命令
    // 直接使用 start 命令，不需要嵌套 cmd.exe
    const cmd = `start "Inkstone" cmd /k "cd /d "${projectPath}" && ${command}"`;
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
    } else if (isReasonixProject(projectId)) {
      // Reasonix 项目：从缓存中查找项目路径
      const reasonixProjects = getReasonixProjects();
      const rp = reasonixProjects.find(p => p.projectId === projectId);
      if (!rp || !rp.projectPath) {
        return res.status(404).json({ error: 'Reasonix project not found' });
      }
      projectPath = rp.projectPath;
      command = `reasonix --resume ${sessionId}`;
    } else if (isOmpProject(projectId)) {
      // omp 项目：从缓存中查找项目路径
      const ompProjects = getOmpProjects();
      const op = ompProjects.find(p => p.projectId === projectId);
      if (!op || !op.projectPath) {
        return res.status(404).json({ error: 'OMP project not found' });
      }
      projectPath = op.projectPath;
      command = `omp --resume ${sessionId}`;
    } else if (isPiProject(projectId)) {
      // pi 项目：从缓存中查找项目路径
      const piProjects = getPiProjects();
      const pp = piProjects.find(p => p.projectId === projectId);
      if (!pp || !pp.projectPath) {
        return res.status(404).json({ error: 'Pi project not found' });
      }
      projectPath = pp.projectPath;
      // pi 支持全局按 ID 解析（resolveSessionPath 走 SessionManager.listAll）
      command = `pi --session ${sessionId}`;
    } else if (isDshProject(projectId)) {
      // dsh 项目：从缓存中查找项目路径
      const dshProjects = getDshProjects();
      const dp = dshProjects.find(p => p.projectId === projectId);
      if (!dp || !dp.projectPath) {
        return res.status(404).json({ error: 'DSH project not found' });
      }
      projectPath = dp.projectPath;
      command = dshResumeCommand(sessionId);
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
    } else if (isReasonixProject(projectId)) {
      command = `reasonix --resume ${sessionId}`;
    } else if (isOmpProject(projectId)) {
      command = `omp --resume ${sessionId}`;
    } else if (isPiProject(projectId)) {
      command = `pi --session ${sessionId}`;
    } else if (isDshProject(projectId)) {
      command = dshResumeCommand(sessionId);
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
    } else if (isReasonixProject(pid)) {
      const reasonixProjects = getReasonixProjects();
      const rp = reasonixProjects.find(p => p.projectId === pid);
      if (!rp) return res.status(404).json({ error: 'Project not found' });
      sessions = rp.sessions.filter(s => {
        const meta = extractReasonixSessionMeta(s.filePath, s.sessionId);
        return meta && meta.messageCount > 0 && !meta.isDeleted;
      }).map(s => s.sessionId);
    } else if (isOmpProject(pid)) {
      const ompProjects = getOmpProjects();
      const op = ompProjects.find(p => p.projectId === pid);
      if (!op) return res.status(404).json({ error: 'Project not found' });
      sessions = op.sessions.filter(s => {
        const sidecar = readSidecarMeta(OMP_SESSION_META_DIR, s.sessionId);
        return !sidecar.isDeleted;
      }).map(s => s.sessionId);
    } else if (isPiProject(pid)) {
      const piProjects = getPiProjects();
      const pp = piProjects.find(p => p.projectId === pid);
      if (!pp) return res.status(404).json({ error: 'Project not found' });
      sessions = pp.sessions.filter(s => {
        const sidecar = readSidecarMeta(PI_SESSIONS_DIR, s.sessionId);
        return !sidecar.isDeleted;
      }).map(s => s.sessionId);
    } else if (isDshProject(pid)) {
      const dshProjects = getDshProjects();
      const dp = dshProjects.find(p => p.projectId === pid);
      if (!dp) return res.status(404).json({ error: 'Project not found' });
      sessions = dp.sessions.filter(s => {
        const sidecar = readSidecarMeta(DSH_SESSIONS_DIR, s.sessionId);
        return !sidecar.isDeleted;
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
        } else if (isReasonixProject(pid)) {
          content = buildReasonixMarkdown(sid);
        } else if (isOmpProject(pid)) {
          content = buildOmpMarkdown(sid);
        } else if (isPiProject(pid)) {
          content = buildPiMarkdown(sid);
        } else if (isDshProject(pid)) {
          content = buildDshMarkdown(sid);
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
        } else if (isReasonixProject(pid)) {
          const filePath = findReasonixSessionFile(sid);
          if (filePath && fs.existsSync(filePath)) {
            content = fs.readFileSync(filePath, 'utf-8');
          }
        } else if (isOmpProject(pid)) {
          const filePath = findOmpSessionFile(sid);
          if (filePath && fs.existsSync(filePath)) {
            content = fs.readFileSync(filePath, 'utf-8');
          }
        } else if (isPiProject(pid)) {
          const filePath = findPiSessionFile(sid);
          if (filePath && fs.existsSync(filePath)) {
            content = fs.readFileSync(filePath, 'utf-8');
          }
        } else if (isDshProject(pid)) {
          const filePath = findDshSessionFile(sid);
          if (filePath && fs.existsSync(filePath)) {
            content = decodeDshSessionFile(filePath); // 解码后的明文 JSONL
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
            lines.push('> *[Thinking]*: ' + (block.thinking || block.text || '').substring(0, 200) + '...');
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

  // Reuse the same passthrough/dedup logic as the detail view so export matches
  // what is displayed (modern response_item format + legacy event_msg).
  const { rawEvents } = parseCodexMessages(filePath);
  const lines = [];
  lines.push('# Session: ' + sid);
  lines.push('---');
  lines.push('');

  rawEvents.forEach(function (evt) {
    if (!evt.payload) return;
    var p = evt.payload;

    if (evt.type === 'response_item') {
      if (p.type === 'message') {
        var roleLabel = p.role === 'user' ? 'User' : 'Assistant';
        lines.push('## ' + roleLabel);
        lines.push('');
        lines.push(extractCodexMessageText(p.content) || '');
        lines.push('');
      } else if (p.type === 'reasoning') {
        var summary = extractCodexReasoningSummary(p.summary);
        if (summary) {
          lines.push('> *[Thinking]*: ' + summary.substring(0, 200) + '...');
          lines.push('');
        }
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        lines.push('> *[Tool: ' + (p.name || 'unknown') + ']*');
        lines.push('');
      }
    } else if (evt.type === 'event_msg') {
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
  });

  return lines.join('\n');
}

/**
 * Extract Codex reasoning summary preview text. Modern Codex stores the
 * summary as an array of { type:'summary_text', text } blocks.
 */
function extractCodexReasoningSummary(summary) {
  if (Array.isArray(summary)) {
    return summary
      .filter((s) => s && typeof s.text === 'string')
      .map((s) => s.text)
      .join('\n')
      .trim();
  }
  if (typeof summary === 'string') return summary.trim();
  return '';
}

// 辅助函数：构建 Reasonix 会话的 Markdown
function buildReasonixMarkdown(sid) {
  const filePath = findReasonixSessionFile(sid);
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages } = parseReasonixMessages(filePath);
  const sidecar = readSidecarMeta(REASONIX_SESSION_META_DIR, sid);
  const title = sidecar.customName || sid;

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
      lines.push('## Assistant');
      lines.push('');
      (msg.blocks || []).forEach(function (block) {
        if (block.type === 'text' && block.text) {
          lines.push(block.text);
          lines.push('');
        } else if (block.type === 'thinking') {
          lines.push('> *[Thinking]*: ' + (block.thinking || '').substring(0, 200) + '...');
          lines.push('');
        } else if (block.type === 'tool_use') {
          lines.push('> *[Tool: ' + (block.name || 'unknown') + ']*');
          lines.push('');
        }
      });
    } else if (msg.type === 'tool') {
      lines.push('> *[Tool: ' + (msg.name || 'tool') + ']*');
      lines.push('');
    }
  });

  return lines.join('\n');
}

// 辅助函数：构建 omp 会话的 Markdown
function buildOmpMarkdown(sid) {
  const filePath = findOmpSessionFile(sid);
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages, customNameFromJsonl } = parseOmpSession(filePath);
  const sidecar = readSidecarMeta(OMP_SESSION_META_DIR, sid);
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
      lines.push('## Assistant');
      lines.push('');
      (msg.blocks || []).forEach(function (block) {
        if (block.type === 'text' && block.text) {
          lines.push(block.text);
          lines.push('');
        } else if (block.type === 'thinking') {
          lines.push('> *[Thinking]*: ' + (block.thinking || '').substring(0, 200) + '...');
          lines.push('');
        } else if (block.type === 'tool_use') {
          lines.push('> *[Tool: ' + (block.name || 'unknown') + ']*');
          lines.push('');
        }
      });
    } else if (msg.type === 'tool') {
      lines.push('> *[Tool: ' + (msg.name || 'tool') + ']*');
      lines.push('');
    }
  });

  return lines.join('\n');
}

// 辅助函数：构建 pi 会话的 Markdown
function buildPiMarkdown(sid) {
  const filePath = findPiSessionFile(sid);
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages, customNameFromJsonl } = parsePiSession(filePath);
  const sidecar = readSidecarMeta(PI_SESSIONS_DIR, sid);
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
      lines.push('## Assistant');
      lines.push('');
      (msg.blocks || []).forEach(function (block) {
        if (block.type === 'text' && block.text) {
          lines.push(block.text);
          lines.push('');
        } else if (block.type === 'thinking') {
          lines.push('> *[Thinking]*: ' + (block.thinking || '').substring(0, 200) + '...');
          lines.push('');
        } else if (block.type === 'tool_use') {
          lines.push('> *[Tool: ' + (block.name || 'unknown') + ']*');
          lines.push('');
        }
      });
    } else if (msg.type === 'tool') {
      lines.push('> *[Tool: ' + (msg.name || 'tool') + ']*');
      lines.push('');
    }
  });

  return lines.join('\n');
}

// 辅助函数：构建 dsh 会话的 Markdown
function buildDshMarkdown(sid) {
  const filePath = findDshSessionFile(sid);
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages, customNameFromJsonl } = parseDshSession(filePath);
  const sidecar = readSidecarMeta(DSH_SESSIONS_DIR, sid);
  const title = sidecar.customName || customNameFromJsonl || sid;
  const dshData = readDshSessionData(filePath);

  const lines = [];
  lines.push('# Session: ' + title);
  lines.push('---');
  lines.push('');
  if (dshData && dshData.model) {
    lines.push('> Model: ' + dshData.model);
    lines.push('');
  }

  messages.forEach(function (msg) {
    if (msg.type === 'user') {
      lines.push('## User');
      lines.push('');
      lines.push(msg.text || '');
      lines.push('');
    } else if (msg.type === 'assistant') {
      var modelLabel = msg.model || 'DSH';
      lines.push('## Assistant (' + modelLabel + ')');
      lines.push('');

      if (msg.blocks && msg.blocks.length > 0) {
        msg.blocks.forEach(function (block) {
          if (block.type === 'text') {
            lines.push(block.text || '');
            lines.push('');
          } else if (block.type === 'thinking') {
            lines.push('> *[Thinking]*: ' + (block.thinking || block.text || '').substring(0, 200) + '...');
            lines.push('');
          } else if (block.type === 'tool_use') {
            lines.push('> *[Tool: ' + (block.name || 'unknown') + ']*');
            lines.push('');
          }
        });
      }
    } else if (msg.type === 'tool') {
      lines.push('> *[Tool Result: ' + (msg.name || 'tool') + ']*');
      lines.push('');
      if (msg.text) {
        lines.push(msg.text.substring(0, 500));
        lines.push('');
      }
    }
  });

  return lines.join('\n');
}

// ===========================================================================
// Start server
// ===========================================================================
app.listen(PORT, () => {
  console.log(`Inkstone running at http://localhost:${PORT}`);
  console.log(`Reading data from: ${CLAUDE_DIR}`);
  if (fs.existsSync(CODEX_DIR)) {
    console.log(`Reading Codex data from: ${CODEX_DIR}`);
  }
  if (fs.existsSync(OPENCODE_DB_PATH)) {
    console.log(`Reading OpenCode data from: ${OPENCODE_DB_PATH}`);
  }
  if (fs.existsSync(REASONIX_DIR)) {
    console.log(`Reading Reasonix data from: ${REASONIX_DIR}`);
  }
  if (fs.existsSync(OMP_SESSIONS_DIR)) {
    console.log(`Reading OMP data from: ${OMP_SESSIONS_DIR}`);
  }
  if (fs.existsSync(PI_SESSIONS_DIR)) {
    console.log(`Reading Pi data from: ${PI_SESSIONS_DIR}`);
  }
  // 初始化合并项目 ID 映射
  getMergedProjects();
});
