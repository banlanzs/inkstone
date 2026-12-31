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
// WorkBuddy (CodeBuddy 系桌面/CLI): 会话存储在 ~/.workbuddy/projects/<项目slug>/<sessionId>.jsonl
// （项目目录名为 cwd 的有损编码；会话文件为 JSONL，记录类型见下方 WorkBuddy 数据源一节）
const WORKBUDDY_DIR = path.join(os.homedir(), '.workbuddy');
const WORKBUDDY_PROJECTS_DIR = path.join(WORKBUDDY_DIR, 'projects');
const INKSTONE_CACHE_DIR = path.join(os.homedir(), '.inkstone');
const WSL_PROJECTS_CACHE_PATH = path.join(INKSTONE_CACHE_DIR, 'wsl-projects.json');
const WSL_ROOTS_CACHE_PATH = path.join(INKSTONE_CACHE_DIR, 'wsl-roots.json');
const SESSION_META_CACHE_PATH = path.join(INKSTONE_CACHE_DIR, 'session-meta-cache.json');

// ---------------------------------------------------------------------------
// Data roots: Windows host home + every user home of every WSL distribution.
// All agent integrations (Claude/Codex/OpenCode/Reasonix/omp/pi/dsh/Gemini)
// enumerate their directories relative to these roots, so no distro or path
// is hardcoded.
// ---------------------------------------------------------------------------
const HOST_DATA_ROOT = {
  key: 'host',
  distroName: null,
  userName: null,
  linuxHome: null,
  wsl: false,
  homePath: os.homedir(),
};

function parseWslDistroList() {
  if (process.platform !== 'win32') return [];
  try {
    const output = execSync('wsl.exe -l -q', { encoding: 'utf-16le', timeout: 5000 });
    const NUL = String.fromCharCode(0);
    const distros = String(output)
      .replace(/^﻿/, '')
      .split(NUL).join('')
      .split(/\r?\n/)
      .map(d => d.trim())
      .filter(Boolean);
    if (distros.length > 0) return distros;
  } catch { /* wsl.exe unavailable or WSL not installed */ }

  // Fallback: enumerate \wsl.localhost directly. This still discovers
  // distros when wsl.exe is missing/stale and is the exact UNC root we read.
  try {
    return fs.readdirSync('//wsl.localhost', { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name);
  } catch {
    return [];
  }
}

function scanWslDataRoots() {
  const roots = [];
  const distros = parseWslDistroList();
  for (const distro of distros) {
    const distroBase = `//wsl.localhost/${distro}`;
    // Normal users under /home/<user>, plus /root for root-only installs.
    try {
      const homeDir = `${distroBase}/home`;
      const users = fs.readdirSync(homeDir, { withFileTypes: true })
        .filter(u => u.isDirectory());
      for (const user of users) {
        roots.push({
          key: `wsl:${distro}:${user.name}`,
          distroName: distro,
          userName: user.name,
          linuxHome: `/home/${user.name}`,
          wsl: true,
          homePath: `${homeDir}/${user.name}`,
        });
      }
    } catch { /* no /home for this distro */ }

    const rootHome = `${distroBase}/root`;
    try {
      if (fs.statSync(rootHome).isDirectory()) {
        roots.push({
          key: `wsl:${distro}:root`,
          distroName: distro,
          userName: 'root',
          linuxHome: '/root',
          wsl: true,
          homePath: rootHome,
        });
      }
    } catch { /* no /root */ }
  }
  return roots;
}

function makeDataRoots() {
  return [HOST_DATA_ROOT].concat(scanWslDataRoots());
}

// WSL root list cache (file + 5 min in-memory). Listing a distro's /home via
// the 9P network path can take seconds, so it is never done per request.
let dataRootsCache = null;
let dataRootsCacheTime = 0;
const DATA_ROOTS_CACHE_TTL = 300000; // 5 minutes
let dataRootsRefreshInProgress = false;

function loadWslRootsCache() {
  try {
    if (!fs.existsSync(WSL_ROOTS_CACHE_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(WSL_ROOTS_CACHE_PATH, 'utf-8'));
    if (parsed && Array.isArray(parsed.roots)) return parsed.roots;
  } catch { /* ignore */ }
  return null;
}

function saveWslRootsCache(wslRoots) {
  try {
    if (!fs.existsSync(INKSTONE_CACHE_DIR)) {
      fs.mkdirSync(INKSTONE_CACHE_DIR, { recursive: true });
    }
    // Persist only the WSL roots; the host root is always derived from os.homedir().
    fs.writeFileSync(WSL_ROOTS_CACHE_PATH, JSON.stringify({
      timestamp: Date.now(),
      roots: wslRoots,
    }));
  } catch { /* 落盘失败不影响运行 */ }
}

function wslRootFromCached(raw) {
  if (!raw || !raw.distroName || !raw.linuxHome) return null;
  return {
    key: `wsl:${raw.distroName}:${raw.userName || raw.linuxHome.split('/').pop()}`,
    distroName: raw.distroName,
    userName: raw.userName || raw.linuxHome.split('/').pop() || null,
    linuxHome: raw.linuxHome,
    wsl: true,
    homePath: `//wsl.localhost/${raw.distroName}${raw.linuxHome}`,
  };
}

function refreshDataRootsCache() {
  if (dataRootsRefreshInProgress) return;
  dataRootsRefreshInProgress = true;
  const script = `
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const { execSync } = require('child_process');
    function parseWslDistroList() {
      try {
        const output = execSync('wsl.exe -l -q', { encoding: 'utf-16le', timeout: 5000 });
        const NUL = String.fromCharCode(0);
        return String(output).replace(/^﻿/, '').split(NUL).join('').split(/\r?\n/).map(d => d.trim()).filter(Boolean);
      } catch { return []; }
    }
    function scanWslDataRoots() {
      const roots = [];
      for (const distro of parseWslDistroList()) {
        const distroBase = '//wsl.localhost/' + distro;
        try {
          const homeDir = distroBase + '/home';
          const users = fs.readdirSync(homeDir, { withFileTypes: true }).filter(u => u.isDirectory());
          for (const user of users) {
            roots.push({ distroName: distro, userName: user.name, linuxHome: '/home/' + user.name });
          }
        } catch {}
        const rootHome = distroBase + '/root';
        try {
          if (fs.statSync(rootHome).isDirectory()) roots.push({ distroName: distro, userName: 'root', linuxHome: '/root' });
        } catch {}
      }
      return roots;
    }
    const cacheDir = path.join(os.homedir(), '.inkstone');
    try {
      if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'wsl-roots.json'),
        JSON.stringify({ timestamp: Date.now(), roots: scanWslDataRoots() }));
    } catch {}
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  child.on('exit', () => {
    dataRootsRefreshInProgress = false;
    const cached = loadWslRootsCache();
    if (cached) {
      dataRootsCache = [HOST_DATA_ROOT].concat(cached.map(wslRootFromCached).filter(Boolean));
      dataRootsCacheTime = Date.now();
    }
  });
  child.on('error', () => { dataRootsRefreshInProgress = false; });
}

function getDataRoots() {
  const now = Date.now();
  if (dataRootsCache && now - dataRootsCacheTime < DATA_ROOTS_CACHE_TTL) {
    return dataRootsCache;
  }

  const cachedWsl = loadWslRootsCache();
  if (cachedWsl && cachedWsl.length > 0) {
    dataRootsCache = [HOST_DATA_ROOT].concat(cachedWsl.map(wslRootFromCached).filter(Boolean));
    dataRootsCacheTime = now;
    refreshDataRootsCache();
    return dataRootsCache;
  }

  dataRootsCache = makeDataRoots();
  dataRootsCacheTime = now;
  saveWslRootsCache(dataRootsCache.filter(r => r.wsl).map(r => ({
    distroName: r.distroName,
    userName: r.userName,
    linuxHome: r.linuxHome,
  })));
  return dataRootsCache;
}

function getDataRootByKey(key) {
  if (!key || key === 'host') return HOST_DATA_ROOT;
  const roots = getDataRoots();
  return roots.find(r => r.key === key) || HOST_DATA_ROOT;
}

/** Parse a //wsl.localhost/<distro>/<linux path> display path. */
function parseWslUncPath(p) {
  if (!p) return null;
  const norm = String(p).replaceAll(String.fromCharCode(92), '/');
  const m = norm.match(/^\/\/wsl\.localhost\/([^/]+)(\/.*)$/);
  if (!m) return null;
  return { distroName: m[1], linuxPath: m[2] };
}

/**
 * Resolve WSL context for a raw agent project path. Two cases:
 *  - data comes from a WSL distro root and cwd is a plain Linux path
 *  - data comes from the Windows host but cwd is already a UNC
 *    //wsl.localhost/<distro>/... path (still belongs to that distro)
 */
function resolveWslProjectContext(rawPath, root) {
  if (!rawPath) return null;
  if (root && root.wsl && String(rawPath).startsWith('/') && !String(rawPath).startsWith('//')) {
    return { distroName: root.distroName, linuxPath: rawPath };
  }
  return parseWslUncPath(rawPath);
}

/** Project id marker: <agent>:wsl:<distro>:<user>:<slug> */
function makeWslProjectId(prefix, context, root, innerSlug) {
  const distro = context && context.distroName ? context.distroName : (root && root.distroName);
  const user = (root && root.userName) || (root && root.wsl ? 'user' : 'host');
  return `${prefix}:wsl:${distro || 'unknown'}:${user}:${innerSlug}`;
}

/** Display label used by project filters so WSL projects are visibly marked. */
function wslProjectDisplayPath(wslDistro, displayPath) {
  return wslDistro ? `[wsl:${wslDistro}] ${displayPath}` : displayPath;
}

function linuxProjectPathForRoot(rawPath, root) {
  if (root && root.wsl && typeof rawPath === 'string' &&
      rawPath.startsWith('/') && !rawPath.startsWith('//')) {
    return rawPath;
  }
  return null;
}

/** Normalize an agent-reported project/cwd path for the root it was found in. */
function projectPathForRoot(rawPath, root) {
  if (!rawPath) return rawPath;
  // Only normalize a plain Linux absolute path (/home/...). UNC-style
  // //wsl.localhost/... paths are already in Windows display form.
  if (root && root.wsl && String(rawPath).startsWith('/') && !String(rawPath).startsWith('//')) {
    return normalizeWslProjectPath(rawPath, root.distroName);
  }
  return rawPath;
}

/** Build a collision-resistant project id from a normalized path. */
function makeProjectId(prefix, projectPath, fallback) {
  const raw = projectPath || fallback || 'unknown';
  const slug = normalizePath(String(raw)).replace(/[\/:]/g, '-').replace(/^-/, '');
  return `${prefix}:${slug}`;
}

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
        if ((key.startsWith('omp:') || key.startsWith('pi:') || key.startsWith('dsh:') || key.startsWith('workbuddy:')) && value && value.data && !value.data.entries) {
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
      // omp/pi/dsh/workbuddy 缓存含完整消息 entries/records（单个可达 6MB），持久化只存元数据
      if ((key.startsWith('omp:') || key.startsWith('pi:') || key.startsWith('dsh:') || key.startsWith('workbuddy:')) && value && value.data) {
        const metaOnly = Object.assign({}, value);
        metaOnly.data = Object.assign({}, value.data);
        delete metaOnly.data.entries;
        delete metaOnly.data.events; // dsh 缓存字段为 events
        delete metaOnly.data.records; // workbuddy 缓存字段为 records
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
// Read sidecar meta file for a session.
// Accepts either a project/sessions base directory (which has a session-meta
// child, used by Claude/Codex/omp/pi/dsh) or an actual session-meta directory
// (used by Reasonix/OpenCode).
// ---------------------------------------------------------------------------
function sidecarMetaPath(projectDir, sessionId) {
  if (path.basename(projectDir) === 'session-meta') {
    return path.join(projectDir, `${sessionId}.json`);
  }
  return path.join(projectDir, 'session-meta', `${sessionId}.json`);
}

function readSidecarMeta(projectDir, sessionId) {
  const metaPath = sidecarMetaPath(projectDir, sessionId);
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
  const metaPath = sidecarMetaPath(projectDir, sessionId);
  const metaDir = path.dirname(metaPath);
  if (!fs.existsSync(metaDir)) {
    fs.mkdirSync(metaDir, { recursive: true });
  }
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
          const usage = readClaudeUsage(prev.usage);
          addUsage(usage, readClaudeUsage(msg.usage));
          prev.usage.input_tokens = usage.input;
          prev.usage.output_tokens = usage.output;
          prev.usage.cache_creation_input_tokens = usage.cacheWrite;
          prev.usage.cache_read_input_tokens = usage.cacheRead;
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

/**
 * Canonical per-session token usage shape used by the detail API.
 * Field names match the frontend display: input / output / cacheRead / cacheWrite.
 */
function emptyUsageTotals() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function tokenNumber(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizeUsage(input, output, cacheRead, cacheWrite) {
  return {
    input: tokenNumber(input) ?? 0,
    output: tokenNumber(output) ?? 0,
    cacheRead: tokenNumber(cacheRead) ?? 0,
    cacheWrite: tokenNumber(cacheWrite) ?? 0,
  };
}

function addUsage(totals, usage) {
  totals.input += usage.input;
  totals.output += usage.output;
  totals.cacheRead += usage.cacheRead;
  totals.cacheWrite += usage.cacheWrite;
}

function hasUsage(usage) {
  return usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0;
}

function roundCredits(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function normalizeCredits(value) {
  return roundCredits(tokenNumber(value) ?? 0);
}

function addCredits(totals, credits) {
  totals.credits = roundCredits((totals.credits || 0) + normalizeCredits(credits));
}

function readClaudeUsage(usage) {
  return normalizeUsage(usage.input_tokens, usage.output_tokens,
    usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
}

/**
 * Aggregate Anthropic-style usage attached to parsed assistant messages.
 * Claude sessions carry `input_tokens`, `output_tokens`,
 * `cache_creation_input_tokens` and `cache_read_input_tokens`.
 */
function usageTotalsFromMessages(messages) {
  const totals = emptyUsageTotals();
  for (const msg of messages || []) {
    if (msg.type !== 'assistant' || !msg.usage) continue;
    addUsage(totals, readClaudeUsage(msg.usage));
  }
  return totals;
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
  // Enumerate every discovered WSL data root (all distros, all /home users,
  // plus /root) instead of hardcoding a distro or only scanning /home.
  for (const root of getDataRoots()) {
    if (!root.wsl) continue;
    const projectsDir = path.join(root.homePath, '.claude', 'projects');
    try {
      const entries = fs.readdirSync(projectsDir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith('.'));
      for (const entry of entries) {
        results.push({
          dirName: entry.name,
          projectId: claudeProjectIdForDir(entry.name, root.distroName, root.userName, null),
          dirPath: path.join(projectsDir, entry.name),
          distroName: root.distroName,
          userName: root.userName,
          rootKey: root.key,
        });
      }
    } catch { /* no .claude/projects/ for this user */ }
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
    function parseWslDistroList() {
      try {
        const output = execSync('wsl.exe -l -q', { encoding: 'utf-16le', timeout: 5000 });
        const NUL = String.fromCharCode(0);
        return String(output).replace(/^\uFEFF/, '').split(NUL).join('').split(/\r?\n/).map(d => d.trim()).filter(Boolean);
      } catch { return []; }
    }
    const results = [];
    for (const distro of parseWslDistroList()) {
      const homeCandidates = [];
      const homeDir = '//wsl.localhost/' + distro + '/home';
      try {
        const users = fs.readdirSync(homeDir, { withFileTypes: true }).filter(u => u.isDirectory());
        for (const user of users) homeCandidates.push({ homePath: homeDir + '/' + user.name, userName: user.name });
      } catch {}
      try {
        if (fs.statSync('//wsl.localhost/' + distro + '/root').isDirectory()) {
          homeCandidates.push({ homePath: '//wsl.localhost/' + distro + '/root', userName: 'root' });
        }
      } catch {}
      for (const home of homeCandidates) {
        const projectsDir = path.join(home.homePath, '.claude', 'projects');
        try {
          const entries = fs.readdirSync(projectsDir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.'));
          for (const entry of entries) {
            results.push({ dirName: entry.name, projectId: 'wsl:' + distro + ':' + (home.userName || 'user') + ':' + entry.name, dirPath: path.join(projectsDir, entry.name), distroName: distro, userName: home.userName });
          }
        } catch {}
      }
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

// Resolve the externally-visible Claude project id for any dir entry,
// including host-side projects whose cwd is a \wsl.localhost path.
function getClaudeProjectIdForEntry(entry) {
  if (entry.projectId) return entry.projectId;
  if (entry.distroName) {
    return claudeProjectIdForDir(entry.dirName, entry.distroName, entry.userName, entry.projectId);
  }
  // Host-side Claude encodes //wsl.localhost/<distro>/... in the dir name
  // itself (--wsl-localhost-<distro>-...). Decode and mark it without
  // re-reading session files.
  const decoded = entry.dirName.replace(/^-/, '/').replace(/-/g, '/');
  const parsedDir = parseWslUncPath(decoded);
  if (parsedDir) return `wsl:${parsedDir.distroName}:${entry.dirName}`;
  return entry.dirName;
}

// All Claude project directories: Windows host + all WSL distro users.
function listAllClaudeProjectDirs() {
  return listProjectDirs().concat(listWslProjectDirs());
}

// WSL Claude project ids must be unique per distro/user; the encoded dirName
// alone can repeat across distros (e.g. -home-user-work in Debian and Ubuntu).
function claudeProjectIdForDir(dirName, distroName, userName, projectId) {
  if (projectId) return projectId;
  if (distroName) return `wsl:${distroName}:${userName || 'user'}:${dirName}`;
  return dirName;
}

// Fallback display path when a Claude JSONL has no cwd. For WSL this becomes
// //wsl.localhost/<distro>/<decoded linux path> instead of colliding globally.
function claudeFallbackDisplayPath(dirName, distroName) {
  const decoded = dirName.replace(/^-/, '/').replace(/-/g, '/');
  if (distroName) return `//wsl.localhost/${distroName}${decoded}`;
  return decoded;
}

// Display path for a Claude project directory. WSL cwd values are Linux
// paths inside a distro; convert them to the Windows UNC form for display.
function getClaudeProjectDisplayPath(dirPath, dirName) {
  const projectPath = getProjectPath(dirPath);
  let distro = getWslDistroFromDir(dirPath);
  if (!distro && projectPath) {
    const parsed = parseWslUncPath(projectPath);
    if (parsed) distro = parsed.distroName;
  }
  if (projectPath) {
    const displayPath = distro ? normalizeWslProjectPath(projectPath, distro) : projectPath;
    return wslProjectDisplayPath(distro || null, displayPath);
  }
  const fallback = distro ? claudeFallbackDisplayPath(dirName, distro) : dirName.replace(/^-/, '/').replace(/-/g, '/');
  return wslProjectDisplayPath(distro || null, fallback);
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
  if (linuxPath && linuxPath.startsWith('/') && !linuxPath.startsWith('//') && distroName) {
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

function readGeminiProjectRoots(projectsPath) {
  try {
    const data = JSON.parse(fs.readFileSync(projectsPath || GEMINI_PROJECTS_PATH, 'utf-8'));
    return Object.keys(data.projects || {});
  } catch {
    return [];
  }
}

function collectKnownProjectPaths() {
  const known = new Set();

  for (const root of getDataRoots()) {
    known.add(root.homePath);
    const projectsPath = path.join(root.homePath, '.gemini', 'projects.json');
    for (const projectPath of readGeminiProjectRoots(projectsPath)) {
      known.add(projectPath);
      if (root.wsl) known.add(projectPathForRoot(projectPath, root));
    }
  }

  for (const entry of listAllClaudeProjectDirs()) {
    const projectPath = getProjectPath(entry.dirPath);
    if (projectPath) {
      known.add(projectPath);
      if (entry.distroName) known.add(normalizeWslProjectPath(projectPath, entry.distroName));
    }
  }

  for (const cp of getCodexProjects()) {
    if (cp.projectPath) known.add(cp.projectPath);
    if (cp.linuxProjectPath) known.add(cp.linuxProjectPath);
  }
  for (const rp of getReasonixProjects()) {
    if (rp.projectPath) known.add(rp.projectPath);
    if (rp.linuxProjectPath) known.add(rp.linuxProjectPath);
  }
  for (const op of getOmpProjects()) {
    if (op.projectPath) known.add(op.projectPath);
    if (op.linuxProjectPath) known.add(op.linuxProjectPath);
  }
  for (const pp of getPiProjects()) {
    if (pp.projectPath) known.add(pp.projectPath);
    if (pp.linuxProjectPath) known.add(pp.linuxProjectPath);
  }
  for (const pdp of getPideskProjects()) {
    if (pdp.projectPath) known.add(pdp.projectPath);
    if (pdp.linuxProjectPath) known.add(pdp.linuxProjectPath);
  }
  for (const dp of getDshProjects()) {
    if (dp.projectPath) known.add(dp.projectPath);
    if (dp.linuxProjectPath) known.add(dp.linuxProjectPath);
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

function resolveGeminiProjectPath(projectHash, sessionData, knownPaths, hashToPath, root) {
  if (projectHash && hashToPath.has(projectHash)) {
    const resolved = hashToPath.get(projectHash);
    return (root && root.wsl && String(resolved).startsWith('/'))
      ? projectPathForRoot(resolved, root)
      : resolved;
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
      if (matchedRoot) {
        return (root && root.wsl && matchedRoot.startsWith('/'))
          ? projectPathForRoot(matchedRoot, root)
          : matchedRoot;
      }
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
 * Codex data directories for a given data root.
 */
function getCodexSessionsDir(root) {
  return path.join(root.homePath, '.codex', 'sessions');
}
function getCodexArchivedSessionsDir(root) {
  return path.join(root.homePath, '.codex', 'archived_sessions');
}
function getCodexIndexPath(root) {
  return path.join(root.homePath, '.codex', 'session_index.jsonl');
}

/**
 * Read the Codex session_index.jsonl to build a map of session ID -> thread_name.
 */
function readCodexSessionIndex(root) {
  const indexMap = new Map(); // id -> { thread_name, updated_at }
  const indexRoot = root || HOST_DATA_ROOT;
  const indexPath = getCodexIndexPath(indexRoot);
  try {
    if (!fs.existsSync(indexPath)) return indexMap;
    const content = fs.readFileSync(indexPath, 'utf-8');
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

      if (obj?.type === 'session_meta' && obj.payload) {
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
      } else if (obj?.type === 'turn_context' && obj.payload) {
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

function listCodexProjects() {
  const projectMap = new Map();
  const seenSessionIds = new Set(); // prefer active copy over archived (within a root)

  for (const dataRoot of getDataRoots()) {
    const sessionsDir = getCodexSessionsDir(dataRoot);
    const archivedDir = getCodexArchivedSessionsDir(dataRoot);
    const sessionRoots = [sessionsDir, archivedDir].filter((dir) => fs.existsSync(dir));
    if (sessionRoots.length === 0) continue;

    const indexMap = readCodexSessionIndex(dataRoot);

    for (const root of sessionRoots) {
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

        // Keep the original Linux cwd for WSL resume, and expose a UNC path
        // (//wsl.localhost/<distro>...) for display and cross-root merging.
        const wslContext = resolveWslProjectContext(cwd, dataRoot);
        const projectPath = projectPathForRoot(cwd, dataRoot);
        const linuxProjectPath = wslContext ? wslContext.linuxPath : null;
        const baseProjectId = cwd === 'unknown'
          ? makeProjectId('codex', null, dataRoot.key)
          : makeProjectId('codex', projectPath, dataRoot.key);
        const projectId = wslContext
          ? makeWslProjectId('codex', wslContext, dataRoot, baseProjectId.slice('codex:'.length))
          : baseProjectId;

        if (!projectMap.has(projectId)) {
          projectMap.set(projectId, {
            projectId,
            projectPath,
            linuxProjectPath,
            wslDistro: wslContext ? wslContext.distroName : null,
            rootKey: dataRoot.key,
            sessions: [],
          });
        }
        projectMap.get(projectId).sessions.push({
          sessionId,
          filePath,
          displayName,
          modified,
          model: head ? head.model : null,
          sidecarDir: getCodexSessionsDir(dataRoot),
          wslDistro: wslContext ? wslContext.distroName : null,
          linuxProjectPath,
        });
      }
    }
  }

  const projects = Array.from(projectMap.values());
  for (const project of projects) {
    project.sessions.sort((a, b) => String(b.modified || '').localeCompare(String(a.modified || '')));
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
function extractCodexSessionMeta(filePath, sessionId, displayName, sidecarDir) {
  const cacheKey = 'codex:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const sidecarBaseDir = sidecarDir || getCodexSessionsDir(HOST_DATA_ROOT);
  const sidecarPath = path.join(sidecarBaseDir, 'session-meta', `${sessionId}.json`);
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

    const sidecar = readSidecarMeta(sidecarBaseDir, sessionId);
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

    if (!obj || typeof obj !== 'object') continue;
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
 * Extract Codex token usage from raw events.
 *
 * Codex `event_msg`/`token_count` rows normally carry cumulative
 * `total_token_usage`, so the final row is used directly to avoid
 * double-counting. Older files only expose per-event `last_token_usage`,
 * in which case the rows are summed.
 */
function readCodexUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const fields = [
    usage.input_tokens,
    usage.output_tokens,
    usage.cached_input_tokens ?? usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens ?? usage.cache_write_input_tokens ?? usage.cache_write_tokens,
  ];
  if (!fields.some(value => tokenNumber(value) !== null)) return null;
  return normalizeUsage(...fields);
}

function collectCodexUsage(rawEvents) {
  const snapshots = [];
  const legacy = [];
  const legacyTotals = emptyUsageTotals();
  for (const event of rawEvents) {
    const payload = event.payload;
    if (event.type !== 'event_msg' || payload?.type !== 'token_count' || !payload.info) continue;

    const cumulative = readCodexUsage(payload.info.total_token_usage);
    if (cumulative) {
      snapshots.push({ timestamp: event.timestamp, usage: cumulative });
    } else {
      const usage = readCodexUsage(payload.info.last_token_usage);
      if (!usage) continue;
      legacy.push({ timestamp: event.timestamp, usage });
      addUsage(legacyTotals, usage);
    }
  }

  const last = snapshots[snapshots.length - 1];
  return last
    ? { totals: last.usage, samples: snapshots, cumulative: true }
    : { totals: legacyTotals, samples: legacy, cumulative: false };
}

function codexUsageIncrements(samples) {
  const increments = [];
  const remaining = { ...samples[samples.length - 1].usage };
  for (let i = samples.length - 1; i >= 0; i--) {
    const previous = samples[i - 1]?.usage;
    const usage = emptyUsageTotals();
    // Walk backwards so a lower snapshot removes the most recent usage first.
    // The resulting allocations are nonnegative and sum to the final snapshot.
    for (const field of Object.keys(usage)) {
      const before = Math.min(remaining[field], previous?.[field] ?? 0);
      usage[field] = remaining[field] - before;
      remaining[field] = before;
    }
    increments.push({ timestamp: samples[i].timestamp, usage });
  }
  return increments;
}

function countCodexMessages(rawEvents) {
  return rawEvents.filter(({ type, payload }) =>
    (type === 'response_item' && payload?.type === 'message') ||
    (type === 'event_msg' && (payload?.type === 'user_message' || payload?.type === 'agent_message'))
  ).length;
}

/**
 * Check if a project ID is a Codex project.
 */
function isCodexProject(pid) {
  return pid.startsWith('codex:');
}

/**
 * Find the Codex session record (file + sidecar root) for a given session ID.
 */
function findCodexSessionRecord(sessionId) {
  const projects = getCodexProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) {
        return { proj, sess };
      }
    }
  }
  return null;
}

/**
 * Find the Codex JSONL file path for a given session ID.
 */
function findCodexSessionFile(sessionId) {
  const record = findCodexSessionRecord(sessionId);
  return record ? record.sess.filePath : null;
}

// ---------------------------------------------------------------------------
// OpenCode SQLite database helpers
// ---------------------------------------------------------------------------
function getOpenCodeDbPath(root) {
  return path.join(root.homePath, '.local', 'share', 'opencode', 'opencode.db');
}
function getOpenCodeSessionMetaDir(root) {
  return path.join(root.homePath, '.local', 'share', 'opencode', 'storage', 'session-meta');
}

// dbPath -> readonly better-sqlite3 handle. One handle per root because each
// WSL distro/user has its own opencode.db.
const opencodeDbCache = new Map();

function openOpenCodeDb(dbPath) {
  if (opencodeDbCache.has(dbPath)) return opencodeDbCache.get(dbPath);
  let db = null;
  try {
    if (fs.existsSync(dbPath)) {
      const Database = require('better-sqlite3');
      db = new Database(dbPath, { readonly: true });
    }
  } catch (err) {
    console.error(`Failed to open OpenCode database ${dbPath}:`, err.message);
  }
  // Do not cache misses: a WSL distro may come online / create its db later.
  if (db) opencodeDbCache.set(dbPath, db);
  return db;
}

/**
 * SQLite cannot reliably open files directly through the WSL 9P UNC path
 * (SQLITE_BUSY on the first read). Shadow the db (+ -wal/-shm) into the local
 * Inkstone cache whenever size/mtime changes, then open the local copy.
 */
function getWslOpenCodeLocalDbPath(root) {
  const safeKey = String(root.key).replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(INKSTONE_CACHE_DIR, 'wsl-opencode', safeKey, 'opencode.db');
}

function syncWslOpenCodeDb(root) {
  const remoteDb = getOpenCodeDbPath(root);
  try {
    if (!fs.existsSync(remoteDb)) return null;
  } catch { return null; }

  const localDb = getWslOpenCodeLocalDbPath(root);
  const localDir = path.dirname(localDb);
  try {
    if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
  } catch { return null; }

  const candidates = ['opencode.db', 'opencode.db-wal', 'opencode.db-shm', 'opencode.db-journal'];
  for (const name of candidates) {
    const remotePath = path.join(path.dirname(remoteDb), name);
    const localPath = path.join(localDir, name);
    try {
      const rstat = fs.statSync(remotePath);
      let needsCopy = false;
      try {
        const lstat = fs.statSync(localPath);
        needsCopy = lstat.size !== rstat.size || lstat.mtimeMs !== rstat.mtimeMs;
      } catch {
        needsCopy = true;
      }
      if (needsCopy) {
        // A cached readonly handle on the previous local copy would keep
        // reading the old file pages after overwrite; close it first.
        const staleDb = opencodeDbCache.get(localDb);
        if (staleDb) {
          try { staleDb.close(); } catch { /* ignore */ }
          opencodeDbCache.delete(localDb);
        }
        fs.copyFileSync(remotePath, localPath);
        const now = new Date(rstat.mtimeMs);
        try { fs.utimesSync(localPath, now, now); } catch { /* ignore */ }
      }
    } catch {
      // -wal/-shm may not exist; the main db must already exist.
      continue;
    }
  }
  return localDb;
}

function getOpenCodeDataSources() {
  const sources = [];
  for (const root of getDataRoots()) {
    let dbPath;
    if (root.wsl) {
      dbPath = syncWslOpenCodeDb(root);
    } else {
      dbPath = getOpenCodeDbPath(root);
    }
    const db = dbPath ? openOpenCodeDb(dbPath) : null;
    if (db) {
      sources.push({ root, dbPath, db, sidecarDir: getOpenCodeSessionMetaDir(root) });
    }
  }
  return sources;
}

function listOpenCodeProjects({ stats = false } = {}) {
  const projectMap = new Map();

  for (const source of getOpenCodeDataSources()) {
    try {
      const columns = new Set(source.db.prepare('PRAGMA table_info(session)').all().map(column => column.name));
      const usageColumns = ['model', 'tokens_input', 'tokens_output', 'tokens_cache_read', 'tokens_cache_write'];
      const optionalColumns = (stats ? usageColumns : [...usageColumns, 'tokens_reasoning', 'cost'])
        .map(column => columns.has(column) ? `s.${column}` : `NULL AS ${column}`);
      const extraColumns = stats
        ? '(SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS message_count'
        : 's.title, s.time_created';
      const archiveFilter = columns.has('time_archived') ? 'WHERE time_archived IS NULL' : '';
      const sessions = source.db.prepare(`
        SELECT s.id AS session_id, s.directory, s.time_updated, ${optionalColumns.join(', ')}, ${extraColumns}
        FROM session s
        ${archiveFilter}
        ORDER BY time_updated DESC
      `).all();

      for (const sess of sessions) {
        const rawProjectPath = sess.directory || 'unknown';
        const wslContext = resolveWslProjectContext(rawProjectPath, source.root);
        const projectPath = projectPathForRoot(rawProjectPath, source.root);
        const linuxProjectPath = wslContext ? wslContext.linuxPath : null;
        // Use directory-based project ID to avoid conflicts when multiple
        // directories share the same project_id (e.g., 'global'). WSL paths
        // include an explicit wsl:<distro> marker.
        const baseProjectId = rawProjectPath === 'unknown'
          ? makeProjectId('opencode', null, source.root.key)
          : makeProjectId('opencode', projectPath, source.root.key);
        const projectId = wslContext
          ? makeWslProjectId('opencode', wslContext, source.root, baseProjectId.slice('opencode:'.length))
          : baseProjectId;

        if (!projectMap.has(projectId)) {
          projectMap.set(projectId, {
            projectId,
            projectPath,
            linuxProjectPath,
            wslDistro: wslContext ? wslContext.distroName : null,
            rootKey: source.root.key,
            dbPath: source.dbPath,
            sidecarDir: source.sidecarDir,
            sessions: [],
          });
        }

        let modelInfo = null;
        if (sess.model) {
          try { modelInfo = JSON.parse(sess.model); } catch { /* ignore */ }
        }

        const usageTotals = readOpenCodeUsage(sess);
        const record = {
          sessionId: sess.session_id,
          model: modelInfo,
          modified: new Date(sess.time_updated).toISOString(),
        };
        projectMap.get(projectId).sessions.push(stats
          ? { ...record, usageTotals, messageCount: sess.message_count, sidecarDir: source.sidecarDir }
          : {
              ...record,
              title: sess.title,
              tokensInput: usageTotals.input,
              tokensOutput: usageTotals.output,
              tokensReasoning: sess.tokens_reasoning || 0,
              cost: sess.cost || 0,
              created: new Date(sess.time_created).toISOString(),
            });

      }
    } catch (err) {
      console.error(`Failed to list OpenCode projects for ${source.dbPath}:`, err.message);
    }
  }

  return Array.from(projectMap.values());
}

// OpenCode project cache
const opencodeProjectCache = new Map();
let opencodeProjectCacheTime = 0;
const OPENCODE_CACHE_TTL = 30000;

function getOpenCodeProjects({ stats = false } = {}) {
  if (stats) return listOpenCodeProjects({ stats });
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
 * Find the OpenCode project + session record that owns a session id.
 */
function findOpenCodeSessionRecord(sessionId) {
  const projects = getOpenCodeProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return { proj, sess };
    }
  }
  return null;
}

/**
 * Resolve the sidecar directory that owns a session for writes/deletes.
 * Returns the value expected by readSidecarMeta()/writeSidecarMeta().
 */
function findAgentSessionSidecarDir(source, sessionId) {
  if (source === 'codex') {
    const rec = findCodexSessionRecord(sessionId);
    return rec ? rec.sess.sidecarDir : CODEX_SESSIONS_DIR;
  }
  if (source === 'opencode') {
    const rec = findOpenCodeSessionRecord(sessionId);
    return rec ? rec.proj.sidecarDir : getOpenCodeSessionMetaDir(HOST_DATA_ROOT);
  }
  if (source === 'reasonix') {
    const rec = findReasonixSessionRecord(sessionId);
    return rec ? rec.sess.sidecarDir : getReasonixSessionMetaDir(HOST_DATA_ROOT);
  }
  if (source === 'omp') {
    const rec = findOmpSessionRecord(sessionId);
    return rec ? rec.sess.sidecarDir : OMP_SESSIONS_DIR;
  }
  if (source === 'pi') {
    const rec = findPiSessionRecord(sessionId);
    return rec ? rec.sess.sidecarDir : PI_SESSIONS_DIR;
  }
  if (source === 'pidesk') {
    const rec = findPideskSessionRecord(sessionId);
    return rec ? rec.sess.sidecarDir : PIDESK_SESSIONS_DIR;
  }
  if (source === 'dsh') {
    const rec = findDshSessionRecord(sessionId);
    return rec ? rec.sess.sidecarDir : DSH_SESSIONS_DIR;
  }
  if (source === 'workbuddy') {
    const rec = findWorkbuddySessionRecord(sessionId);
    return rec ? rec.sess.sidecarDir : WORKBUDDY_PROJECTS_DIR;
  }
  return null;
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
function readOpenCodeSidecarMeta(sessionId, sidecarDir) {
  const metaDir = sidecarDir || getOpenCodeSessionMetaDir(HOST_DATA_ROOT);
  const metaPath = path.join(metaDir, sessionId + '.json');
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
function writeOpenCodeSidecarMeta(sessionId, meta, sidecarDir) {
  const metaDir = sidecarDir || getOpenCodeSessionMetaDir(HOST_DATA_ROOT);
  if (!fs.existsSync(metaDir)) {
    fs.mkdirSync(metaDir, { recursive: true });
  }
  const metaPath = path.join(metaDir, `${sessionId}.json`);
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
}

function readOpenCodeUsage(session) {
  return normalizeUsage(session.tokens_input, session.tokens_output,
    session.tokens_cache_read, session.tokens_cache_write);
}

function openCodeModelName(model) {
  return model ? `${model.providerID || ''}/${model.modelID || model.id || ''}` : null;
}

/**
 * Extract session metadata for an OpenCode session (for sessions-full listing).
 */
function extractOpenCodeSessionMeta(projectId, sessionData, sidecarDir, dbPath) {
  const db = openOpenCodeDb(dbPath || getOpenCodeDbPath(HOST_DATA_ROOT));
  const sidecar = readOpenCodeSidecarMeta(sessionData.sessionId, sidecarDir);
  const modelStr = openCodeModelName(sessionData.model);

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
function getOpenCodeSessionMessages(sessionId, dbPath, sidecarDir) {
  const db = openOpenCodeDb(dbPath || getOpenCodeDbPath(HOST_DATA_ROOT));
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

    const sidecar = readOpenCodeSidecarMeta(sessionId, sidecarDir);
    const usageTotals = readOpenCodeUsage(session);

    return {
      sessionId: session.id,
      title: session.title,
      directory: session.directory,
      model: modelInfo,
      tokensInput: usageTotals.input,
      tokensOutput: usageTotals.output,
      tokensReasoning: session.tokens_reasoning || 0,
      tokensCacheRead: usageTotals.cacheRead,
      tokensCacheWrite: usageTotals.cacheWrite,
      cost: session.cost || 0,
      created: new Date(session.time_created).toISOString(),
      modified: new Date(session.time_updated).toISOString(),
      customName: sidecar.customName || null,
      tags: sidecar.tags || [],
      isFavorite: sidecar.isFavorite || false,
      messages: result,
      messageCount: result.length,
      usageTotals,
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
 * Reasonix data directories for a root. The Windows host uses %APPDATA%\reasonix,
 * WSL roots use the Linux ~/.reasonix inside that distro.
 */
function getReasonixDataDir(root) {
  return root.wsl ? path.join(root.homePath, '.reasonix') : REASONIX_DIR;
}
function getReasonixProjectsDir(root) {
  return path.join(getReasonixDataDir(root), 'projects');
}
function getReasonixSessionsDir(root) {
  return path.join(getReasonixDataDir(root), 'sessions');
}
function getReasonixSessionMetaDir(root) {
  return path.join(getReasonixDataDir(root), 'session-meta');
}

/**
 * 读取 Reasonix 的 desktop-projects.json（桌面端维护的项目索引：topic_id -> root）。
 * 用于 workspace_root 缺失时解析项目路径。按 data dir 缓存。
 */
const reasonixDesktopProjectCache = new Map();
function readReasonixDesktopProjects(dataDir) {
  const cacheKey = dataDir || getReasonixDataDir(HOST_DATA_ROOT);
  if (reasonixDesktopProjectCache.has(cacheKey)) return reasonixDesktopProjectCache.get(cacheKey);
  const map = new Map(); // topic_id -> root
  try {
    const data = JSON.parse(fs.readFileSync(path.join(cacheKey, 'desktop-projects.json'), 'utf-8'));
    for (const proj of (data.projects || [])) {
      for (const topic of (proj.topics || [])) {
        if (proj.root) map.set(topic, proj.root);
      }
    }
  } catch { /* ignore */ }
  reasonixDesktopProjectCache.set(cacheKey, map);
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
function extractReasonixSessionMeta(filePath, sessionId, sidecarMetaDir) {
  const cacheKey = 'reasonix:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const metaDir = sidecarMetaDir || getReasonixSessionMetaDir(HOST_DATA_ROOT);
  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(metaDir, sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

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
    const sidecar = readSidecarMeta(metaDir, sessionId);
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
 * 遍历 Windows host + 所有 WSL 发行版用户根目录。
 * 返回 [{ projectId, projectPath, sessions: [{ sessionId, filePath, displayName, modified }] }]
 */
function listReasonixProjects() {
  const projectMap = new Map();

  for (const root of getDataRoots()) {
    const dataDir = getReasonixDataDir(root);
    const projectsDir = getReasonixProjectsDir(root);
    const sessionsDir = getReasonixSessionsDir(root);
    const metaDir = getReasonixSessionMetaDir(root);
    const desktopMap = readReasonixDesktopProjects(dataDir);

    const sessionFromFile = (filePath) => {
      const sessionId = reasonixSessionIdFromPath(filePath);
      let stat;
      try { stat = fs.statSync(filePath); } catch { return null; }
      const branchMeta = readReasonixBranchMeta(filePath);
      return {
        sessionId,
        filePath,
        displayName: reasonixBranchMetaField(branchMeta, 'topic_title', 'TopicTitle')
          || reasonixBranchMetaField(branchMeta, 'custom_title', 'CustomTitle')
          || reasonixBranchMetaField(branchMeta, 'name', 'Name')
          || reasonixBranchMetaField(branchMeta, 'preview', 'Preview'),
        modified: stat.mtime.toISOString(),
        model: reasonixBranchMetaField(branchMeta, 'model', 'Model'),
        sidecarDir: metaDir,
        wslDistro: root.distroName || null,
      };
    };

    // 1) 项目级会话: projects/<slug>/sessions/
    try {
      if (fs.existsSync(projectsDir)) {
        for (const slugDir of fs.readdirSync(projectsDir, { withFileTypes: true })) {
          if (!slugDir.isDirectory() || slugDir.name.startsWith('.')) continue;
          const projectSessionsDir = path.join(projectsDir, slugDir.name, 'sessions');
          if (!fs.existsSync(projectSessionsDir)) continue;

          // 先收集该目录下所有会话与各自的候选项目路径
          const collected = [];
          let bestPath = null;
          for (const filePath of findReasonixJsonlFiles(projectSessionsDir)) {
            const item = sessionFromFile(filePath);
            if (!item) continue;
            const branchMeta = readReasonixBranchMeta(filePath);
            collected.push(item);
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
          if (collected.length === 0) continue;

          const rawProjectPath = bestPath || decodeReasonixSlug(slugDir.name);
          const wslContext = resolveWslProjectContext(rawProjectPath, root);
          const projectPath = projectPathForRoot(rawProjectPath, root);
          // WSL projects carry an explicit wsl:<distro> marker so identical
          // Linux paths in two distros never collide.
          const projectId = wslContext
            ? makeWslProjectId('reasonix', wslContext, root, slugDir.name)
            : 'reasonix:' + slugDir.name;
          projectMap.set(projectId, {
            projectId,
            projectPath,
            linuxProjectPath: wslContext ? wslContext.linuxPath : null,
            wslDistro: wslContext ? wslContext.distroName : null,
            rootKey: root.key,
            sessions: collected,
          });
        }
      }
    } catch { /* ignore */ }

    // 2) 全局平铺会话: sessions/ —— 按 workspace_root 细分（避免把多项目会话挂到同一项目）
    try {
      if (fs.existsSync(sessionsDir)) {
        const globalByRoot = new Map(); // root(或 '') -> { root, sessions[] }
        for (const filePath of findReasonixJsonlFiles(sessionsDir)) {
          const item = sessionFromFile(filePath);
          if (!item) continue;
          const branchMeta = readReasonixBranchMeta(filePath);
          const rawRoot = reasonixBranchMetaField(branchMeta, 'workspace_root', 'WorkspaceRoot')
            || (branchMeta && desktopMap.get(branchMeta.topic_id))
            || detectReasonixProjectPath(filePath);
          const key = rawRoot || '';
          if (!globalByRoot.has(key)) globalByRoot.set(key, { root: rawRoot || null, sessions: [] });
          globalByRoot.get(key).sessions.push(item);
        }
        for (const [key, g] of globalByRoot) {
          if (g.sessions.length === 0) continue;
          const wslContext = g.root ? resolveWslProjectContext(g.root, root) : null;
          const displayPath = g.root ? projectPathForRoot(g.root, root) : 'unknown';
          const projectId = g.root
            ? (wslContext
                ? `reasonix:global:wsl:${wslContext.distroName}:${normalizePath(displayPath).replace(/[\/:]/g, '-').replace(/^-/, '')}`
                : 'reasonix:global:' + normalizePath(displayPath).replace(/[\/:]/g, '-').replace(/^-/, ''))
            : (root.wsl ? `reasonix:global:${root.distroName}-${root.userName}` : 'reasonix:global');
          projectMap.set(projectId, {
            projectId,
            projectPath: displayPath,
            linuxProjectPath: wslContext ? wslContext.linuxPath : null,
            wslDistro: wslContext ? wslContext.distroName : null,
            rootKey: root.key,
            sessions: g.sessions,
          });
        }
      }
    } catch { /* ignore */ }
  }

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

function findReasonixSessionRecord(sessionId) {
  const projects = getReasonixProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return { proj, sess };
    }
  }
  return null;
}

function findReasonixSessionFile(sessionId) {
  const record = findReasonixSessionRecord(sessionId);
  return record ? record.sess.filePath : null;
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
function findOmpJsonlFiles(sessionsDir) {
  const baseDir = sessionsDir || OMP_SESSIONS_DIR;
  const results = [];
  try {
    for (const projDir of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!projDir.isDirectory() || projDir.name.startsWith('.') || projDir.name === 'session-meta') continue;
      let files;
      try {
        files = fs.readdirSync(path.join(baseDir, projDir.name));
      } catch { continue; }
      for (const f of files) {
        if (f.endsWith('.jsonl')) {
          results.push(path.join(baseDir, projDir.name, f));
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
/**
 * Root-aware omp/pi dir decoding. Linux absolute paths have no drive letter;
 * home-relative paths must resolve against that distro's home, not os.homedir().
 */
function decodeOmpDirNameForRoot(name, root) {
  if (!name) return null;
  if (root && root.wsl) {
    if (name.startsWith('-') && !name.startsWith('--')) {
      return path.join(root.homePath, name.replace(/^-/, '').replace(/-/g, '/'));
    }
    const linuxAbs = name.match(/^--(.*)--$/);
    if (linuxAbs) return '/' + linuxAbs[1].replace(/-/g, '/');
  }
  return decodeOmpDirName(name);
}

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
function readOmpSessionData(filePath, sidecarDir) {
  const sessionId = ompSessionIdFromPath(filePath);
  const cacheKey = 'omp:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const sidecarBaseDir = sidecarDir || OMP_SESSIONS_DIR;
  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(sidecarBaseDir, 'session-meta', sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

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
    const usageTotals = emptyUsageTotals();
    let messageCount = 0;
    for (const e of entries) {
      const m = e.message;
      if (m.role === 'user' || m.role === 'assistant') messageCount++;
      if (m.role === 'assistant' && m.usage) {
        const { input, output, cacheRead, cacheWrite } = m.usage;
        addUsage(usageTotals, normalizeUsage(input, output, cacheRead, cacheWrite));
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
function extractOmpSessionMeta(filePath, sessionId, projectPath, sidecarDir) {
  const data = readOmpSessionData(filePath, sidecarDir);
  if (!data) return null;
  const sidecar = readSidecarMeta(sidecarDir || OMP_SESSIONS_DIR, sessionId);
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
function parseOmpSession(filePath, sidecarDir) {
  const data = readOmpSessionData(filePath, sidecarDir);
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
 * 遍历 Windows host + 所有 WSL 发行版用户根目录。
 */
function listOmpProjects() {
  const projectMap = new Map();

  for (const root of getDataRoots()) {
    const sessionsDir = path.join(root.homePath, '.omp', 'agent', 'sessions');
    if (!fs.existsSync(sessionsDir)) continue;

    for (const filePath of findOmpJsonlFiles(sessionsDir)) {
      const head = readOmpSessionHead(filePath);
      const sessionId = ompSessionIdFromPath(filePath);
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }

      const projDirName = path.basename(path.dirname(filePath));
      // 项目路径优先取 session header 的 cwd（最准确），否则解码目录名
      const rawProjectPath = (head && head.cwd) || decodeOmpDirNameForRoot(projDirName, root) || 'unknown';
      const wslContext = resolveWslProjectContext(rawProjectPath, root);
      const projectPath = projectPathForRoot(rawProjectPath, root);
      const baseProjectId = rawProjectPath === 'unknown'
        ? makeProjectId('omp', null, root.key)
        : makeProjectId('omp', projectPath, root.key);
      const projectId = wslContext
        ? makeWslProjectId('omp', wslContext, root, baseProjectId.slice('omp:'.length))
        : baseProjectId;

      if (!projectMap.has(projectId)) {
        projectMap.set(projectId, {
          projectId,
          projectPath,
          linuxProjectPath: wslContext ? wslContext.linuxPath : null,
          wslDistro: wslContext ? wslContext.distroName : null,
          rootKey: root.key,
          sessions: [],
        });
      }
      projectMap.get(projectId).sessions.push({
        sessionId,
        filePath,
        displayName: (head && head.title) || null,
        modified: stat.mtime.toISOString(),
        model: null,
        sidecarDir: sessionsDir,
        wslDistro: wslContext ? wslContext.distroName : null,
      });
    }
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

function findOmpSessionRecord(sessionId) {
  const projects = getOmpProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return { proj, sess };
    }
  }
  return null;
}

function findOmpSessionFile(sessionId) {
  const record = findOmpSessionRecord(sessionId);
  return record ? record.sess.filePath : null;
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
function findPiJsonlFiles(sessionsDir) {
  const baseDir = sessionsDir || PI_SESSIONS_DIR;
  const results = [];
  try {
    for (const projDir of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!projDir.isDirectory() || projDir.name.startsWith('.') || projDir.name === 'session-meta') continue;
      let files;
      try {
        files = fs.readdirSync(path.join(baseDir, projDir.name));
      } catch { continue; }
      for (const f of files) {
        if (f.endsWith('.jsonl')) {
          results.push(path.join(baseDir, projDir.name, f));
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
function readPiSessionData(filePath, sidecarDir) {
  const sessionId = piSessionIdFromPath(filePath);
  const cacheKey = 'pi:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const sidecarBaseDir = sidecarDir || PI_SESSIONS_DIR;
  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(sidecarBaseDir, 'session-meta', sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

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
    const usageTotals = emptyUsageTotals();
    let messageCount = 0;
    for (const e of entries) {
      const m = e.message;
      if (m.role === 'user' || m.role === 'assistant') messageCount++;
      if (m.role === 'assistant' && m.usage) {
        const { input, output, cacheRead, cacheWrite } = m.usage;
        addUsage(usageTotals, normalizeUsage(input, output, cacheRead, cacheWrite));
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
function extractPiSessionMeta(filePath, sessionId, projectPath, sidecarDir) {
  const data = readPiSessionData(filePath, sidecarDir);
  if (!data) return null;
  const sidecar = readSidecarMeta(sidecarDir || PI_SESSIONS_DIR, sessionId);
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
function parsePiSession(filePath, sidecarDir) {
  const data = readPiSessionData(filePath, sidecarDir);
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
 * 遍历 Windows host + 所有 WSL 发行版用户根目录。
 */
function listPiProjects() {
  const projectMap = new Map();

  for (const root of getDataRoots()) {
    const sessionsDir = path.join(root.homePath, '.pi', 'agent', 'sessions');
    if (!fs.existsSync(sessionsDir)) continue;

    for (const filePath of findPiJsonlFiles(sessionsDir)) {
      const head = readPiSessionHead(filePath);
      const sessionId = piSessionIdFromPath(filePath);
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }

      const projDirName = path.basename(path.dirname(filePath));
      // 项目路径优先取 session header 的 cwd（最准确），否则解码目录名（编码与 omp 相同）
      const rawProjectPath = (head && head.cwd) || decodeOmpDirNameForRoot(projDirName, root) || 'unknown';
      const wslContext = resolveWslProjectContext(rawProjectPath, root);
      const projectPath = projectPathForRoot(rawProjectPath, root);
      const baseProjectId = rawProjectPath === 'unknown'
        ? makeProjectId('pi', null, root.key)
        : makeProjectId('pi', projectPath, root.key);
      const projectId = wslContext
        ? makeWslProjectId('pi', wslContext, root, baseProjectId.slice('pi:'.length))
        : baseProjectId;

      if (!projectMap.has(projectId)) {
        projectMap.set(projectId, {
          projectId,
          projectPath,
          linuxProjectPath: wslContext ? wslContext.linuxPath : null,
          wslDistro: wslContext ? wslContext.distroName : null,
          rootKey: root.key,
          sessions: [],
        });
      }
      projectMap.get(projectId).sessions.push({
        sessionId,
        filePath,
        displayName: (head && head.name) || null,
        modified: stat.mtime.toISOString(),
        model: null,
        sidecarDir: sessionsDir,
        wslDistro: wslContext ? wslContext.distroName : null,
      });
    }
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

function findPiSessionRecord(sessionId) {
  const projects = getPiProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return { proj, sess };
    }
  }
  return null;
}

function findPiSessionFile(sessionId) {
  const record = findPiSessionRecord(sessionId);
  return record ? record.sess.filePath : null;
}

// ---------------------------------------------------------------------------
// PI-Desktop (pidesk) 数据源
// 目录布局: ~/.pi-desktop/sessions/<uuid>.jsonl（扁平目录，无 cwd 编码子目录）
// 会话归属项目与标题来自 ~/.pi-desktop/pi.sqlite：
//   sessions(id, title, project_id, model_id, created_at, updated_at, ...)
//   projects(id, path, name, ...)
// 文件结构（JSONL，schema 1）：
//   第1行  session header: {"type":"session","createdAt":"ISO","schema":1,"sessionId":"<uuid>"}
//   之后   {"type":"message","role":"user|assistant|tool","blocks":[...],
//           "createdAt":"ISO","id":"<uuid>","meta":{...}}
//   - user 行：blocks=[{type:"text",text}]，meta={status}
//   - assistant 行：blocks=[{type:"thinking",text},{type:"text",text}]，
//     meta={modelId,providerId,status,usage:{inputTokens,outputTokens,
//     cacheReadTokens,cacheWriteTokens,...}}（usage 可为 null）
//   - tool 行：blocks=[{type:"tool_call",name,callId,args,result,text,status}]，
//     调用与结果在同一个 message 行内（不单独渲染 tool_use）
//   - 流式中的末条消息存于同目录 <uuid>.inflight.json（顶层 {message:{...}}）
// ---------------------------------------------------------------------------

const PIDESK_DIR = path.join(os.homedir(), '.pi-desktop');
const PIDESK_SESSIONS_DIR = path.join(PIDESK_DIR, 'sessions');
const PIDESK_SESSION_META_DIR = path.join(PIDESK_SESSIONS_DIR, 'session-meta');

function isPideskProject(pid) {
  return pid.startsWith('pidesk:');
}

// dbPath -> readonly sqlite 句柄（与 opencodeDbCache 同款，不缓存 miss）。
// 优先用 Node 内置 node:sqlite（>= 22.5，无原生编译依赖、接口兼容 prepare().all()），
// 回退 better-sqlite3（可能因 NODE_MODULE_VERSION 不匹配加载失败）。
const pideskDbCache = new Map();

function getPideskDbPath(root) {
  return path.join((root && root.homePath) || os.homedir(), '.pi-desktop', 'pi.sqlite');
}

function openPideskDb(dbPath) {
  if (pideskDbCache.has(dbPath)) return pideskDbCache.get(dbPath);
  let db = null;
  if (fs.existsSync(dbPath)) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch { /* node:sqlite 不可用（Node < 22.5） */ }
    if (!db) {
      try {
        const Database = require('better-sqlite3');
        db = new Database(dbPath, { readonly: true });
      } catch (err) {
        console.error(`Failed to open PI-Desktop database ${dbPath}:`, err.message);
        db = null;
      }
    }
  }
  if (db) pideskDbCache.set(dbPath, db);
  return db;
}

/**
 * 读取 pi.sqlite 的会话归属信息。
 * 返回 Map: sessionId -> { projectPath, title, model, createdAt(ms), updatedAt(ms) }。
 * 表不存在或查询失败时返回空 Map（数据源静默降级）。
 */
function readPideskDbInfo(root) {
  const map = new Map();
  const db = openPideskDb(getPideskDbPath(root));
  if (!db) return map;
  try {
    const rows = db.prepare(
      'SELECT s.id, s.title, s.model_id, s.created_at, s.updated_at, p.path AS project_path ' +
      'FROM sessions s LEFT JOIN projects p ON s.project_id = p.id'
    ).all();
    for (const r of rows) {
      map.set(r.id, {
        projectPath: r.project_path ? normalizePath(r.project_path) : null,
        title: r.title || null,
        model: r.model_id || null,
        createdAt: r.created_at || null,
        updatedAt: r.updated_at || null,
      });
    }
  } catch (err) {
    console.error('Failed to read PI-Desktop sessions:', err.message);
  }
  return map;
}

/**
 * 找 PI-Desktop 会话文件：<sessions>/*.jsonl（一层，跳过 *.inflight.json）。
 */
function findPideskJsonlFiles(sessionsDir) {
  const results = [];
  try {
    for (const f of fs.readdirSync(sessionsDir)) {
      if (f.endsWith('.jsonl') && !f.endsWith('.inflight.jsonl')) results.push(path.join(sessionsDir, f));
    }
  } catch { /* directory doesn't exist */ }
  return results;
}

/**
 * PI-Desktop 会话 ID：文件名即 UUID（去 .jsonl）。
 */
function piDeskSessionIdFromPath(filePath) {
  return path.basename(filePath, '.jsonl');
}

/**
 * PI-Desktop message 行 -> 内部消息格式。
 * 与 pi 的差异：blocks 在行顶层（非 message.content）；assistant 自带 meta.modelId；
 * usage 字段为 inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens；
 * tool 调用与结果合并在 role=tool 的 tool_call block 中。
 */
function piDeskMessageToInternal(entry) {
  const ts = entry.createdAt ? new Date(entry.createdAt).toISOString() : null;
  const blocks = Array.isArray(entry.blocks) ? entry.blocks : [];

  if (entry.role === 'user') {
    const text = stripXmlTags(blocks
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text).join('\n'));
    if (!text) return null;
    return { type: 'user', timestamp: ts, text };
  }

  if (entry.role === 'assistant') {
    const out = [];
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === 'thinking' && b.text) {
        out.push({ type: 'thinking', thinking: b.text });
      } else if (b.type === 'text' && b.text) {
        out.push({ type: 'text', text: b.text });
      }
      // tool_call 不单独渲染（调用与结果同在 tool 行）
    }
    if (out.length === 0) return null;
    const u = entry.meta && entry.meta.usage;
    const usage = u ? {
      input_tokens: u.inputTokens || 0,
      output_tokens: u.outputTokens || 0,
      cache_creation_input_tokens: u.cacheWriteTokens || 0,
      cache_read_input_tokens: u.cacheReadTokens || 0,
    } : null;
    return {
      type: 'assistant', timestamp: ts,
      model: (entry.meta && entry.meta.modelId) || entry._model || null,
      usage, blocks: out,
    };
  }

  if (entry.role === 'tool') {
    const messages = [];
    for (const b of blocks) {
      if (!b || b.type !== 'tool_call') continue;
      let text = '';
      if (typeof b.text === 'string' && b.text) {
        text = b.text;
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && typeof parsed.text === 'string') text = parsed.text;
        } catch { /* keep raw */ }
      } else if (b.result && typeof b.result === 'object') {
        text = JSON.stringify(b.result, null, 2).substring(0, 4000);
      } else if (typeof b.result === 'string') {
        text = b.result;
      }
      messages.push({
        type: 'tool', timestamp: ts,
        name: b.name || 'tool',
        toolCallId: b.callId || null,
        text,
        isError: b.status === 'error',
      });
    }
    if (messages.length === 0) return null;
    return messages; // 数组：一个 tool 行可展开为多条内部消息
  }

  return null;
}

/**
 * 读取 PI-Desktop 会话完整数据（头 + 消息 + 统计），带缓存。
 * 附带合并同目录 <uuid>.inflight.json 的流式末条消息（若有）。
 */
function readPideskSessionData(filePath, sidecarDir) {
  const sessionId = piDeskSessionIdFromPath(filePath);
  const cacheKey = 'pidesk:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const sidecarBaseDir = sidecarDir || PIDESK_SESSIONS_DIR;
  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(sidecarBaseDir, 'session-meta', sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime) {
    return cached.data;
  }

  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const entries = [];
    let head = { sessionId: null, createdAt: null };
    let lastTs = null;
    let firstTs = null;
    let firstUserText = null;
    let lastModel = null;

    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'session') {
        head.sessionId = obj.sessionId || head.sessionId;
        head.createdAt = obj.createdAt || head.createdAt;
        continue;
      }
      if (obj.type === 'message' && typeof obj.role === 'string') {
        entries.push(obj);
        if (obj.createdAt) {
          if (!firstTs || obj.createdAt < firstTs) firstTs = obj.createdAt;
          if (!lastTs || obj.createdAt > lastTs) lastTs = obj.createdAt;
        }
        if (obj.role === 'assistant' && obj.meta && obj.meta.modelId) lastModel = obj.meta.modelId;
        if (!firstUserText && obj.role === 'user') {
          const t = stripXmlTags((Array.isArray(obj.blocks) ? obj.blocks : [])
            .filter(b => b && b.type === 'text' && typeof b.text === 'string')
            .map(b => b.text).join('\n')).trim();
          if (t) firstUserText = t.substring(0, 100);
        }
      }
    }

    // 流式中的末条消息（inflight）：附加为最后一条 entry
    try {
      const inflightPath = path.join(path.dirname(filePath), sessionId + '.inflight.json');
      if (fs.existsSync(inflightPath)) {
        const inflight = JSON.parse(fs.readFileSync(inflightPath, 'utf-8'));
        if (inflight && inflight.message && typeof inflight.message.role === 'string') {
          const msg = { ...inflight.message, createdAt: inflight.savedAt || null };
          if (msg.role === 'assistant') {
            const hasBlocks = Array.isArray(msg.blocks) && msg.blocks.some(b => b && (b.text || b.type));
            if (hasBlocks) entries.push(msg);
          }
        }
      }
    } catch { /* ignore inflight */ }

    // Token 用量聚合（assistant meta.usage）
    const usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let messageCount = 0;
    for (const e of entries) {
      if (e.role === 'user' || e.role === 'assistant') messageCount++;
      if (e.role === 'assistant' && e.meta && e.meta.usage) {
        usageTotals.input += e.meta.usage.inputTokens || 0;
        usageTotals.output += e.meta.usage.outputTokens || 0;
        usageTotals.cacheRead += e.meta.usage.cacheReadTokens || 0;
        usageTotals.cacheWrite += e.meta.usage.cacheWriteTokens || 0;
      }
    }

    const data = {
      head,
      entries,
      messageCount,
      usageTotals,
      model: lastModel,
      created: head.createdAt || (firstTs ? new Date(firstTs).toISOString() : stat.birthtime.toISOString()),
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
 * 提取 PI-Desktop 会话元数据。dbMeta 来自 pi.sqlite（{ title, model }）。
 */
function extractPideskSessionMeta(filePath, sessionId, projectPath, sidecarDir, dbMeta) {
  const data = readPideskSessionData(filePath, sidecarDir);
  if (!data) return null;
  const sidecar = readSidecarMeta(sidecarDir || PIDESK_SESSIONS_DIR, sessionId);
  const db = dbMeta || {};
  return {
    sessionId,
    firstPrompt: data.firstPrompt || 'No prompt',
    customName: sidecar.customName || null,
    displayName: sidecar.customName || db.title || data.firstPrompt || 'Untitled',
    messageCount: data.messageCount,
    created: data.created,
    modified: data.modified,
    gitBranch: null,
    projectPath: projectPath || null,
    tags: sidecar.tags || [],
    isFavorite: sidecar.isFavorite || false,
    isDeleted: sidecar.isDeleted || false,
    source: 'pidesk',
    model: db.model || data.model || null,
  };
}

/**
 * 解析 PI-Desktop 会话为内部消息格式。
 */
function parsePideskSession(filePath, sidecarDir) {
  const data = readPideskSessionData(filePath, sidecarDir);
  if (!data) return { messages: [], customNameFromJsonl: null };
  const rawMessages = [];
  for (const entry of data.entries) {
    const msg = piDeskMessageToInternal(entry);
    if (!msg) continue;
    if (Array.isArray(msg)) {
      for (const m of msg) if (m) rawMessages.push(m);
    } else {
      rawMessages.push(msg);
    }
  }
  return { messages: mergeAssistantTurns(rawMessages), customNameFromJsonl: null };
}

// pidesk 项目缓存（30 秒 TTL）
const pideskProjectCache = new Map();
let pideskProjectCacheTime = 0;

/**
 * 列出 PI-Desktop 项目（归属来自 pi.sqlite 的 projects.path）。
 * 遍历 Windows host + 所有 WSL 发行版用户根目录。
 */
function listPideskProjects() {
  const projectMap = new Map();

  for (const root of getDataRoots()) {
    const sessionsDir = path.join(root.homePath, '.pi-desktop', 'sessions');
    if (!fs.existsSync(sessionsDir)) continue;
    const dbInfo = readPideskDbInfo(root);

    for (const filePath of findPideskJsonlFiles(sessionsDir)) {
      const sessionId = piDeskSessionIdFromPath(filePath);
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }

      const db = dbInfo.get(sessionId) || {};
      const rawProjectPath = db.projectPath || 'unknown';
      const wslContext = resolveWslProjectContext(rawProjectPath, root);
      const projectPath = projectPathForRoot(rawProjectPath, root);
      const baseProjectId = rawProjectPath === 'unknown'
        ? makeProjectId('pidesk', null, root.key)
        : makeProjectId('pidesk', projectPath, root.key);
      const projectId = wslContext
        ? makeWslProjectId('pidesk', wslContext, root, baseProjectId.slice('pidesk:'.length))
        : baseProjectId;

      const dbModified = db.updatedAt ? new Date(db.updatedAt).toISOString() : null;
      const modified = dbModified && (!stat || dbModified > stat.mtime.toISOString())
        ? dbModified
        : (stat ? stat.mtime.toISOString() : dbModified);

      if (!projectMap.has(projectId)) {
        projectMap.set(projectId, {
          projectId,
          projectPath,
          linuxProjectPath: wslContext ? wslContext.linuxPath : null,
          wslDistro: wslContext ? wslContext.distroName : null,
          rootKey: root.key,
          sessions: [],
        });
      }
      projectMap.get(projectId).sessions.push({
        sessionId,
        filePath,
        displayName: db.title || null,
        dbTitle: db.title || null,
        dbModel: db.model || null,
        dbPath: getPideskDbPath(root),
        modified,
        model: db.model || null,
        sidecarDir: sessionsDir,
        wslDistro: wslContext ? wslContext.distroName : null,
      });
    }
  }
  return Array.from(projectMap.values());
}

function getPideskProjects() {
  const now = Date.now();
  if (now - pideskProjectCacheTime < PI_CACHE_TTL && pideskProjectCache.size > 0) {
    return Array.from(pideskProjectCache.values());
  }
  const projects = listPideskProjects();
  pideskProjectCache.clear();
  for (const p of projects) {
    pideskProjectCache.set(p.projectId, p);
  }
  pideskProjectCacheTime = now;
  return projects;
}

function findPideskSessionRecord(sessionId) {
  const projects = getPideskProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return { proj, sess };
    }
  }
  return null;
}

function findPideskSessionFile(sessionId) {
  const record = findPideskSessionRecord(sessionId);
  return record ? record.sess.filePath : null;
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
function readDshSessionData(filePath, sidecarDir) {
  const sessionId = path.basename(path.dirname(filePath));
  const cacheKey = 'dsh:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const sidecarBaseDir = sidecarDir || DSH_SESSIONS_DIR;
  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(sidecarBaseDir, 'session-meta', sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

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
    const usageTotals = emptyUsageTotals();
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
          const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cacheCreationTokens } = d.usage;
          addUsage(usageTotals, normalizeUsage(inputTokens, outputTokens, cacheReadTokens,
            cacheWriteTokens || cacheCreationTokens));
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
function extractDshSessionMeta(filePath, sessionId, projectPath, sidecarDir) {
  const data = readDshSessionData(filePath, sidecarDir);
  if (!data) return null;
  const sidecar = readSidecarMeta(sidecarDir || DSH_SESSIONS_DIR, sessionId);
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
function parseDshSession(filePath, sidecarDir) {
  const data = readDshSessionData(filePath, sidecarDir);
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
 * 遍历 Windows host + 所有 WSL 发行版用户根目录。
 */
function listDshProjects() {
  const projectMap = new Map();
  if (!DSH_HAS_ZSTD) return [];

  for (const root of getDataRoots()) {
    const sessionsDir = path.join(root.homePath, '.dsh', 'sessions');
    if (!fs.existsSync(sessionsDir)) continue;

    for (const projDir of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!projDir.isDirectory() || projDir.name.startsWith('.') || projDir.name === 'session-meta') continue;
      const projPath = path.join(sessionsDir, projDir.name);
      let sessionDirs;
      try {
        sessionDirs = fs.readdirSync(projPath, { withFileTypes: true });
      } catch { continue; }

      let rawProjectPath = null;

      const sessions = [];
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
        if (head && head.cwd) rawProjectPath = rawProjectPath || head.cwd;

        let stat;
        try { stat = fs.statSync(filePath); } catch { continue; }

        sessions.push({
          sessionId: sessDir.name,
          filePath,
          displayName: null, // 标题需完整读取（extractDshSessionMeta 兜底）
          modified: stat.mtime.toISOString(),
          model: null,
          sidecarDir: sessionsDir,
          wslDistro: root.distroName || null,
        });
      }

      if (sessions.length === 0) continue;
      const wslContext = rawProjectPath ? resolveWslProjectContext(rawProjectPath, root) : null;
      const projectPath = rawProjectPath
        ? projectPathForRoot(rawProjectPath, root)
        : 'unknown';
      const baseProjectId = rawProjectPath
        ? makeProjectId('dsh', projectPath, `${root.key}:${projDir.name}`)
        : makeProjectId('dsh', null, `${root.key}:${projDir.name}`);
      const projectId = wslContext
        ? makeWslProjectId('dsh', wslContext, root, baseProjectId.slice('dsh:'.length))
        : baseProjectId;
      projectMap.set(projectId, {
        projectId,
        projectPath,
        linuxProjectPath: wslContext ? wslContext.linuxPath : null,
        wslDistro: wslContext ? wslContext.distroName : null,
        rootKey: root.key,
        sessions,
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

function findDshSessionRecord(sessionId) {
  const projects = getDshProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return { proj, sess };
    }
  }
  return null;
}

function findDshSessionFile(sessionId) {
  const record = findDshSessionRecord(sessionId);
  return record ? record.sess.filePath : null;
}

function isDshProject(pid) {
  return pid.startsWith('dsh:');
}

/**
 * dsh resume 命令：优先 tui profile（官方支持 --resume），否则退回 web profile。
 */
function dshResumeCommand(sessionId, root) {
  let profiles = [];
  try {
    const dshDir = (root && root.wsl) ? path.join(root.homePath, '.dsh') : DSH_DIR;
    profiles = fs.readdirSync(path.join(dshDir, 'profiles')).filter(p => p !== 'node_modules');
  } catch { /* no profiles */ }
  if (profiles.includes('tui')) return 'dsh --profile tui --resume ' + sessionId;
  return 'dsh --profile web';
}


// ---------------------------------------------------------------------------
// WorkBuddy (CodeBuddy 系) 数据源
// 目录布局: ~/.workbuddy/projects/<项目slug>/<sessionId>.jsonl
//   <项目slug> 是 cwd 的有损编码（分隔符/冒号 → '-'，如 D-Documents-Dev-Repo-inkstone）
//   同目录下另可能有 <sessionId>.acp-session.json / <sessionId>.file-rollback.ndjson /
//   <sessionId>/tool-results/ 等旁车文件，均不纳入会话。
// 文件结构（JSONL，每行一条记录，公共字段 timestamp(ms) / id / parentId / sessionId / cwd）：
//   message              role=user|assistant，content blocks（input_text / output_text / image_blob_ref）
//   reasoning            providerData.stepSeq + rawContent[{type:'reasoning_text',text}]
//   function_call        callId / name / arguments(JSON 字符串) / providerData.stepSeq
//   function_call_result callId / name / status / output({type:'text',text} 或 [{type:'input_text',text}])
//   ai-title             aiTitle（LLM 生成的会话标题，最后一条生效）
//   acp-terminal-state   stopReason / error / providerData.turnFileChanges[]
//   session-meta / context-usage / file-history-snapshot / resend-fork-notice  系统记录，忽略
// 同一 turn 内 message / reasoning / function_call / function_call_result 共享
//   providerData.messageId（assistant step）或 providerData.conversationRequestId（user）。
// ---------------------------------------------------------------------------

const WORKBUDDY_CACHE_TTL = 30000;
const workbuddyProjectCache = new Map();
let workbuddyProjectCacheTime = 0;

function isWorkbuddyProject(pid) {
  return pid.startsWith('workbuddy:');
}

/** WorkBuddy content blocks → 纯文本（input_text / output_text / text；可选图片占位）。 */
function workbuddyBlocksToText(blocks, opts) {
  if (!Array.isArray(blocks)) return '';
  const includeImages = !!(opts && opts.includeImages);
  const parts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if ((b.type === 'input_text' || b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'image_blob_ref' && includeImages) {
      parts.push('[Image: ' + (b.original_filename || b.mime || 'image') + ']');
    }
  }
  return parts.filter(Boolean).join('\n');
}

/** WorkBuddy 用户消息 → 文本（清理注入 XML 标签与 <user_query> 包裹；带图片时追加 [Image: 文件名] 占位）。 */
function workbuddyUserMessageText(content) {
  let text = workbuddyBlocksToText(content);
  // WorkBuddy 会把真实提问包在 <user_query>...</user_query> 中，取出内文作为展示文本
  const queryMatch = text.match(/<user_query>([\s\S]*?)<\/user_query>/);
  if (queryMatch) {
    // 保留 <conversation_history_summary>/<cb_summary> 等非 system-reminder 的上下文提示，仅剥掉注入的 reminder
    const cleanedOuter = text.replace(/<system-reminder[^>]*>[\s\S]*?<\/system-reminder>/g, '').trim();
    const outerWithoutQuery = cleanedOuter.replace(/<user_query>[\s\S]*?<\/user_query>/g, '').trim();
    text = queryMatch[1].trim() + (outerWithoutQuery ? '\n\n' + outerWithoutQuery : '');
  }
  text = stripXmlTags(text);
  // 图片本地路径提示（<image_local_path>...</image_local_path>）为宿主注入，不展示
  text = text.replace(/<image_local_path>[\s\S]*?<\/image_local_path>/g, '').trim();
  const images = Array.isArray(content)
    ? content.filter(b => b && b.type === 'image_blob_ref')
        .map(b => '[Image: ' + (b.original_filename || b.mime || 'image') + ']')
    : [];
  return [text, ...images].filter(Boolean).join('\n').trim();
}

/** 会话文件 → 记录数组（JSONL 逐行解析，忽略损坏行）。 */
function readWorkbuddyJsonlLines(filePath) {
  let content;
  try { content = fs.readFileSync(filePath, 'utf-8'); } catch { return []; }
  const out = [];
  const head = { id: null, sessionId: null, cwd: null, aiTitle: null, titleHistory: [] };
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    out.push(obj);
    if (obj.cwd && !head.cwd) head.cwd = obj.cwd;
    if (obj.sessionId) head.sessionId = head.sessionId || obj.sessionId;
    if (obj.type === 'ai-title' && obj.aiTitle) {
      head.aiTitle = obj.aiTitle;
      head.titleHistory.push(obj.aiTitle);
    }
    if (obj.type === 'message' && obj.role === 'user' && !head.id) head.id = obj.id || null;
  }
  return { records: out, head };
}

/**
 * WorkBuddy 记录流 → 内部消息格式（与 Claude 相同的 unified chat 消息结构）。
 * - user/assistant message → { type, text, timestamp } / { type:'assistant', model, usage, blocks }
 * - reasoning → 归并到同一 assistant step（providerData.messageId）的 thinking 块
 * - function_call → 同一 step 的 tool_use 块；function_call_result → 独立 { type:'tool' } 消息
 * 同一 step 的 reasoning / assistant message / function_call 共享 providerData.messageId，
 * 记录写入顺序不定（reasoning 常先于 message / function_call 出现），统一按 messageId
 * 归拢为一条 assistant turn（先建空 turn 占位，拿到 message 时再补 text/usage/status）。
 */
function parseWorkbuddyRecords(records) {
  const rawMessages = [];
  const stepKeyOf = (pd) => {
    if (!pd || typeof pd !== 'object') return null;
    return pd.messageId || pd.conversationRequestId || null;
  };
  const findAssistantForStep = (key) => {
    if (!key) return null;
    for (let i = rawMessages.length - 1; i >= 0; i--) {
      const m = rawMessages[i];
      if (m.type === 'assistant' && m._stepKey === key) return m;
      if (m.type === 'user') break;
    }
    return null;
  };
  const ensureAssistant = (pd, ts) => {
    const key = stepKeyOf(pd);
    let msg = findAssistantForStep(key);
    if (msg) {
      if (!msg.model && pd && pd.model) msg.model = pd.model;
      return msg;
    }
    msg = {
      type: 'assistant',
      timestamp: ts || null,
      model: (pd && pd.model) || null,
      usage: null,
      blocks: [],
      _stepKey: key,
    };
    rawMessages.push(msg);
    return msg;
  };
  const addStepCredits = (target, rawUsage) => {
    if (!target || !rawUsage || rawUsage.credit === undefined) return;
    const credits = normalizeCredits(rawUsage.credit);
    if (credits <= 0) return;
    if (!target.usage) target.usage = {};
    target.usage.credits = roundCredits((target.usage.credits || 0) + credits);
  };

  for (const obj of records) {
    if (!obj || typeof obj !== 'object') continue;
    const pd = obj.providerData || {};
    const ts = obj.timestamp ? new Date(obj.timestamp).toISOString() : null;

    if (obj.type === 'message' && obj.role === 'user') {
      // isMeta=true 为 WorkBuddy 注入的 system-reminder / task-notification 等，不展示
      if (pd.isMeta) continue;
      const text = workbuddyUserMessageText(obj.content);
      if (!text) continue;
      rawMessages.push({ type: 'user', timestamp: ts, text });
      continue;
    }

    if (obj.type === 'message' && obj.role === 'assistant') {
      const key = stepKeyOf(pd) || (obj.id || null);
      const step = Object.assign({ messageId: key, model: pd.model || null }, pd, { messageId: key });
      const target = ensureAssistant(step, ts);
      const text = workbuddyBlocksToText(obj.content).trim();
      if (text) target.blocks.push({ type: 'text', text });
      if (ts) target.timestamp = ts;
      if (pd.model) target.model = pd.model;
      target.status = obj.status || target.status;
      const u = pd.usage;
      if (u) {
        const cachedFromDetails = Array.isArray(u.inputTokensDetails)
          ? u.inputTokensDetails.reduce((a, x) => a + (x && x.cached_tokens || 0), 0)
          : 0;
        const rawUsage = pd.rawUsage || {};
        target.usage = Object.assign(target.usage || {}, {
          input_tokens: u.inputTokens || 0,
          output_tokens: u.outputTokens || 0,
          cache_creation_input_tokens: rawUsage.cache_creation_input_tokens || rawUsage.prompt_cache_write_tokens || 0,
          cache_read_input_tokens: cachedFromDetails || rawUsage.cache_read_input_tokens || rawUsage.prompt_cache_hit_tokens || 0,
        });
      }
      addStepCredits(target, pd.rawUsage);
      continue;
    }

    if (obj.type === 'reasoning') {
      const raw = Array.isArray(obj.rawContent) ? obj.rawContent : [];
      const thinking = raw
        .filter(b => b && (b.type === 'reasoning_text' || b.type === 'text') && typeof b.text === 'string')
        .map(b => b.text).join('\n').trim();
      if (!thinking) continue;
      const target = ensureAssistant(pd, ts);
      target.blocks.push({ type: 'thinking', thinking });
      addStepCredits(target, pd.rawUsage);
      continue;
    }

    if (obj.type === 'function_call') {
      let input = obj.arguments;
      if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { /* keep raw string */ }
      }
      const target = ensureAssistant(pd, ts);
      target.blocks.push({
        type: 'tool_use',
        name: obj.name || 'tool',
        input: input === undefined ? null : input,
        callId: obj.callId || null,
      });
      addStepCredits(target, pd.rawUsage);
      continue;
    }

    if (obj.type === 'function_call_result') {
      const out = obj.output;
      let text = '';
      if (out && typeof out === 'object' && !Array.isArray(out)) {
        if (typeof out.text === 'string') {
          text = out.text;
        } else if (Array.isArray(out.content)) {
          text = workbuddyBlocksToText(out.content);
        } else {
          text = JSON.stringify(out, null, 2);
        }
      } else if (Array.isArray(out)) {
        text = workbuddyBlocksToText(out);
      } else if (typeof out === 'string') {
        text = out;
      }
      const isError = obj.status === 'incomplete' || obj.status === 'error'
        || /^Error[: ]/.test(text || '');
      rawMessages.push({
        type: 'tool', timestamp: ts,
        name: obj.name || 'tool', toolCallId: obj.callId || null,
        text: text || '', isError,
      });
      continue;
    }
  }

  // 清理内部字段 & 丢弃空 assistant（既无文本又无块，多为被中断的 step）
  const cleaned = rawMessages.filter(m => m.type !== 'assistant' || (m.blocks && m.blocks.length > 0));
  for (const m of cleaned) delete m._stepKey;
  return cleaned;
}

/**
 * 读取 WorkBuddy 会话完整数据（记录流 + 统计），带 mtime + sidecar mtime 缓存。
 */
function readWorkbuddySessionData(filePath, sidecarDir) {
  const sessionId = path.basename(filePath, '.jsonl');
  const cacheKey = 'workbuddy:' + filePath;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }

  const sidecarBaseDir = sidecarDir || WORKBUDDY_PROJECTS_DIR;
  let sidecarMtime = 0;
  try { sidecarMtime = fs.statSync(path.join(sidecarBaseDir, 'session-meta', sessionId + '.json')).mtimeMs; } catch { /* no sidecar */ }

  const cached = sessionCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs && cached.sidecarMtime === sidecarMtime) {
    return cached.data;
  }

  try {
    const { records, head } = readWorkbuddyJsonlLines(filePath);
    let currentModel = null;
    let firstTs = null;
    let lastTs = null;
    let firstUserText = null;
    let messageCount = 0;
    const usageTotals = emptyUsageTotals();
    let credits = 0;
    const creditsByModel = new Map();

    for (const obj of records) {
      if (obj.timestamp) {
        const t = obj.timestamp;
        if (!firstTs || t < firstTs) firstTs = t;
        if (!lastTs || t > lastTs) lastTs = t;
      }
      const pd = obj.providerData || {};
      if (obj.type === 'ai-title' && obj.aiTitle) head.aiTitle = obj.aiTitle;
      const rawUsage = pd.rawUsage;
      if (rawUsage && rawUsage.credit !== undefined) {
        const credit = normalizeCredits(rawUsage.credit);
        credits = roundCredits(credits + credit);
        const creditModel = pd.model || currentModel || 'unknown';
        creditsByModel.set(creditModel, roundCredits((creditsByModel.get(creditModel) || 0) + credit));
      }
      if (obj.type === 'message' && obj.role === 'user' && !pd.isMeta) {
        const text = workbuddyUserMessageText(obj.content);
        if (text) {
          messageCount++;
          if (!firstUserText) firstUserText = text.substring(0, 100);
        }
      }
      if (obj.type === 'message' && obj.role === 'assistant') {
        if (pd.model) currentModel = pd.model;
        if (workbuddyBlocksToText(obj.content).trim()) messageCount++;
        const u = pd.usage;
        if (u) {
          usageTotals.input += u.inputTokens || 0;
          usageTotals.output += u.outputTokens || 0;
          const cachedTokens = Array.isArray(u.inputTokensDetails)
            ? u.inputTokensDetails.reduce((a, x) => a + (x && x.cached_tokens || 0), 0)
            : ((pd.rawUsage && (pd.rawUsage.cache_read_input_tokens || (pd.rawUsage.prompt_cache_hit_tokens))) || 0);
          usageTotals.cacheRead += cachedTokens || 0;
          const rawWrite = (pd.rawUsage && (pd.rawUsage.cache_creation_input_tokens || pd.rawUsage.prompt_cache_write_tokens)) || 0;
          usageTotals.cacheWrite += rawWrite || 0;
        }
      }
      if (obj.type === 'function_call' && pd.model && !currentModel) currentModel = pd.model;
    }

    const data = {
      head,
      records,
      messageCount,
      usageTotals,
      credits,
      creditsByModel: Array.from(creditsByModel.entries()),
      model: currentModel || null,
      title: head.aiTitle || null,
      created: firstTs ? new Date(firstTs).toISOString() : stat.birthtime.toISOString(),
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
 * 提取 WorkBuddy 会话元数据。
 */
function extractWorkbuddySessionMeta(filePath, sessionId, projectPath, sidecarDir) {
  const data = readWorkbuddySessionData(filePath, sidecarDir);
  if (!data) return null;
  const sidecar = readSidecarMeta(sidecarDir || WORKBUDDY_PROJECTS_DIR, sessionId);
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
    source: 'workbuddy',
    model: data.model || null,
  };
}

/**
 * 解析 WorkBuddy 会话为内部消息格式。
 */
function parseWorkbuddySession(filePath, sidecarDir) {
  const data = readWorkbuddySessionData(filePath, sidecarDir);
  if (!data) return { messages: [], customNameFromJsonl: null };
  return { messages: parseWorkbuddyRecords(data.records), customNameFromJsonl: data.title || null };
}

/**
 * 读取 WorkBuddy 会话头部信息（只读前 64KB，快速列表标题回退）。
 */
function readWorkbuddySessionHead(filePath) {
  const cacheKey = 'workbuddy-head:' + filePath;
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
    const head = { cwd: null, aiTitle: null, firstUserText: null };
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (!head.cwd && obj.cwd) head.cwd = obj.cwd;
      if (obj.type === 'ai-title' && obj.aiTitle) head.aiTitle = obj.aiTitle;
      if (obj.type === 'message' && obj.role === 'user' && !head.firstUserText) {
        const pd = obj.providerData || {};
        if (pd.isMeta) continue;
        const t = workbuddyUserMessageText(obj.content);
        if (t) head.firstUserText = t.substring(0, 100);
      }
    }
    sessionCache.set(cacheKey, { mtime: stat.mtimeMs, data: head });
    return head;
  } catch {
    return null;
  }
}

/**
 * 列出 WorkBuddy 项目（按项目 slug 目录分组）。项目路径优先取 session 记录的 cwd，
 * 否则回退目录名解码（slug → 路径）。遍历 Windows host + 所有 WSL 发行版用户根目录。
 */
function listWorkbuddyProjects() {
  const projectMap = new Map();

  for (const root of getDataRoots()) {
    const projectsDir = path.join(root.homePath, '.workbuddy', 'projects');
    if (!fs.existsSync(projectsDir)) continue;

    for (const projDir of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!projDir.isDirectory() || projDir.name.startsWith('.')) continue;
      const projPath = path.join(projectsDir, projDir.name);
      let files;
      try { files = fs.readdirSync(projPath, { withFileTypes: true }); } catch { continue; }

      let rawProjectPath = null;
      const sessions = [];
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
        const sessionId = f.name.slice(0, -'.jsonl'.length);
        const filePath = path.join(projPath, f.name);
        let stat;
        try { stat = fs.statSync(filePath); } catch { continue; }
        const head = readWorkbuddySessionHead(filePath);
        if (head && head.cwd && !rawProjectPath) rawProjectPath = head.cwd;
        sessions.push({
          sessionId,
          filePath,
          displayName: (head && head.aiTitle) || null,
          modified: stat.mtime.toISOString(),
          model: null,
          sidecarDir: projPath,
          wslDistro: root.distroName || null,
        });
      }

      if (sessions.length === 0) continue;
      const wslContext = rawProjectPath ? resolveWslProjectContext(rawProjectPath, root) : null;
      const projectPath = rawProjectPath ? projectPathForRoot(rawProjectPath, root) : 'unknown';
      const baseProjectId = makeProjectId('workbuddy', rawProjectPath ? projectPath : null, `${root.key}:${projDir.name}`);
      const projectId = wslContext
        ? makeWslProjectId('workbuddy', wslContext, root, baseProjectId.slice('workbuddy:'.length))
        : baseProjectId;

      if (projectMap.has(projectId)) {
        const existing = projectMap.get(projectId);
        existing.sessions.push(...sessions);
        continue;
      }
      projectMap.set(projectId, {
        projectId,
        projectPath,
        linuxProjectPath: wslContext ? wslContext.linuxPath : null,
        wslDistro: wslContext ? wslContext.distroName : null,
        rootKey: root.key,
        sessions,
      });
    }
  }
  return Array.from(projectMap.values());
}

function getWorkbuddyProjects() {
  const now = Date.now();
  if (now - workbuddyProjectCacheTime < WORKBUDDY_CACHE_TTL && workbuddyProjectCache.size > 0) {
    return Array.from(workbuddyProjectCache.values());
  }
  const projects = listWorkbuddyProjects();
  workbuddyProjectCache.clear();
  for (const p of projects) {
    workbuddyProjectCache.set(p.projectId, p);
  }
  workbuddyProjectCacheTime = now;
  return projects;
}

function findWorkbuddySessionRecord(sessionId) {
  const projects = getWorkbuddyProjects();
  for (const proj of projects) {
    for (const sess of proj.sessions) {
      if (sess.sessionId === sessionId) return { proj, sess };
    }
  }
  return null;
}

function findWorkbuddySessionFile(sessionId) {
  const record = findWorkbuddySessionRecord(sessionId);
  return record ? record.sess.filePath : null;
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
    const wslContext = parseWslUncPath(projectPath);
    const displayPath = normalizePath(projectPath || dirName.replace(/^-/, '/').replace(/-/g, '/'));
    // Host-side Claude may still point at a \wsl.localhost path; mark it.
    const id = wslContext ? `wsl:${wslContext.distroName}:${dirName}` : dirName;
    const label = wslProjectDisplayPath(wslContext && wslContext.distroName, displayPath);

    if (claudeMap.has(displayPath)) {
      claudeMap.get(displayPath).sessionCount += sessionCount;
      claudeMap.get(displayPath).dirPaths.push(dirPath);
    } else {
      claudeMap.set(displayPath, {
        id,
        dirPaths: [dirPath],
        name: label,
        shortName: label,
        sessionCount,
        source: 'claude',
        wslDistro: wslContext ? wslContext.distroName : null,
      });
    }
  }

  // WSL Claude 项目（规范化路径后与 Windows 项目合并）
  for (const entry of wslProjectDirs) {
    const { dirName, dirPath, distroName, userName, projectId } = entry;
    const sessions = scanProjectSessions(dirPath);
    const sessionCount = sessions.length;
    if (sessionCount === 0) continue;

    const id = claudeProjectIdForDir(dirName, distroName, userName, projectId);
    const projectPath = getProjectPath(dirPath);
    // 将 Linux 路径规范化为 Windows WSL 路径，以便与 Windows 会话合并
    const normalizedPath = projectPath ? normalizeWslProjectPath(projectPath, distroName) : null;
    const displayPath = normalizePath(normalizedPath || claudeFallbackDisplayPath(dirName, distroName));
    const label = wslProjectDisplayPath(distroName, displayPath);

    if (claudeMap.has(displayPath)) {
      claudeMap.get(displayPath).sessionCount += sessionCount;
      claudeMap.get(displayPath).dirPaths.push(dirPath);
    } else {
      claudeMap.set(displayPath, {
        id,
        dirPaths: [dirPath],
        name: label,
        shortName: label,
        sessionCount,
        source: 'claude',
        wslDistro: distroName || null,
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
      const meta = extractCodexSessionMeta(sess.filePath, sess.sessionId, sess.displayName, sess.sidecarDir);
      if (meta && meta.messageCount > 0 && !meta.isDeleted) sessionCount++;
    }
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(cp.projectPath || 'unknown');
    const label = wslProjectDisplayPath(cp.wslDistro || null, displayPath);

    if (codexMap.has(displayPath)) {
      codexMap.get(displayPath).sessionCount += sessionCount;
      codexMap.get(displayPath).ids.push(cp.projectId);
    } else {
      codexMap.set(displayPath, {
        id: cp.projectId,
        ids: [cp.projectId],
        name: label,
        shortName: label,
        sessionCount,
        source: 'codex',
        wslDistro: cp.wslDistro || null,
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
    const sessionCount = op.sessions.filter(s => !readOpenCodeSidecarMeta(s.sessionId, op.sidecarDir).isDeleted).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(op.projectPath || 'unknown');
    const label = wslProjectDisplayPath(op.wslDistro || null, displayPath);

    if (opencodeMap.has(displayPath)) {
      opencodeMap.get(displayPath).sessionCount += sessionCount;
      opencodeMap.get(displayPath).ids.push(op.projectId);
    } else {
      opencodeMap.set(displayPath, {
        id: op.projectId,
        ids: [op.projectId],
        name: label,
        shortName: label,
        sessionCount,
        source: 'opencode',
        wslDistro: op.wslDistro || null,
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
      const meta = extractReasonixSessionMeta(s.filePath, s.sessionId, s.sidecarDir);
      return meta && meta.messageCount > 0 && !meta.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(rp.projectPath || 'unknown');
    const label = wslProjectDisplayPath(rp.wslDistro || null, displayPath);

    if (reasonixMap.has(displayPath)) {
      reasonixMap.get(displayPath).sessionCount += sessionCount;
      reasonixMap.get(displayPath).ids.push(rp.projectId);
    } else {
      reasonixMap.set(displayPath, {
        id: rp.projectId,
        ids: [rp.projectId],
        name: label,
        shortName: label,
        sessionCount,
        source: 'reasonix',
        wslDistro: rp.wslDistro || null,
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
      const sidecar = readSidecarMeta(s.sidecarDir || OMP_SESSION_META_DIR, s.sessionId);
      return !sidecar.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(op.projectPath || 'unknown');
    const label = wslProjectDisplayPath(op.wslDistro || null, displayPath);

    if (ompMap.has(displayPath)) {
      ompMap.get(displayPath).sessionCount += sessionCount;
      ompMap.get(displayPath).ids.push(op.projectId);
    } else {
      ompMap.set(displayPath, {
        id: op.projectId,
        ids: [op.projectId],
        name: label,
        shortName: label,
        sessionCount,
        source: 'omp',
        wslDistro: op.wslDistro || null,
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
      const sidecar = readSidecarMeta(s.sidecarDir || PI_SESSIONS_DIR, s.sessionId);
      return !sidecar.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(pp.projectPath || 'unknown');
    const label = wslProjectDisplayPath(pp.wslDistro || null, displayPath);

    if (piMap.has(displayPath)) {
      piMap.get(displayPath).sessionCount += sessionCount;
      piMap.get(displayPath).ids.push(pp.projectId);
    } else {
      piMap.set(displayPath, {
        id: pp.projectId,
        ids: [pp.projectId],
        name: label,
        shortName: label,
        sessionCount,
        source: 'pi',
        wslDistro: pp.wslDistro || null,
      });
    }
  }
  for (const [key, proj] of piMap) {
    projects.push(proj);
    if (proj.ids.length > 1) {
      mergedProjectIds.set(proj.id, proj.ids);
    }
  }

  // pidesk 项目（按路径合并）
  const pideskMap = new Map();
  const pideskProjects = getPideskProjects();
  for (const pdp of pideskProjects) {
    const sessionCount = pdp.sessions.filter(s => {
      const sidecar = readSidecarMeta(s.sidecarDir || PIDESK_SESSIONS_DIR, s.sessionId);
      return !sidecar.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(pdp.projectPath || 'unknown');
    const label = wslProjectDisplayPath(pdp.wslDistro || null, displayPath);

    if (pideskMap.has(displayPath)) {
      pideskMap.get(displayPath).sessionCount += sessionCount;
      pideskMap.get(displayPath).ids.push(pdp.projectId);
    } else {
      pideskMap.set(displayPath, {
        id: pdp.projectId,
        ids: [pdp.projectId],
        name: label,
        shortName: label,
        sessionCount,
        source: 'pidesk',
        wslDistro: pdp.wslDistro || null,
      });
    }
  }
  for (const [key, proj] of pideskMap) {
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
      const meta = extractDshSessionMeta(s.filePath, s.sessionId, dp.projectPath, s.sidecarDir);
      return meta && meta.messageCount > 0 && !meta.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(dp.projectPath || 'unknown');
    const label = wslProjectDisplayPath(dp.wslDistro || null, displayPath);

    if (dshMap.has(displayPath)) {
      dshMap.get(displayPath).sessionCount += sessionCount;
      dshMap.get(displayPath).ids.push(dp.projectId);
    } else {
      dshMap.set(displayPath, {
        id: dp.projectId,
        ids: [dp.projectId],
        name: label,
        shortName: label,
        sessionCount,
        source: 'dsh',
        wslDistro: dp.wslDistro || null,
      });
    }
  }
  for (const [key, proj] of dshMap) {
    projects.push(proj);
    if (proj.ids.length > 1) {
      mergedProjectIds.set(proj.id, proj.ids);
    }
  }

  // workbuddy 项目（按路径合并）
  const workbuddyMap = new Map();
  const workbuddyProjects = getWorkbuddyProjects();
  for (const wp of workbuddyProjects) {
    const sessionCount = wp.sessions.filter(s => {
      const meta = extractWorkbuddySessionMeta(s.filePath, s.sessionId, wp.projectPath, s.sidecarDir);
      return meta && meta.messageCount > 0 && !meta.isDeleted;
    }).length;
    if (sessionCount === 0) continue;

    const displayPath = normalizePath(wp.projectPath || 'unknown');
    const label = wslProjectDisplayPath(wp.wslDistro || null, displayPath);

    if (workbuddyMap.has(displayPath)) {
      workbuddyMap.get(displayPath).sessionCount += sessionCount;
      workbuddyMap.get(displayPath).ids.push(wp.projectId);
    } else {
      workbuddyMap.set(displayPath, {
        id: wp.projectId,
        ids: [wp.projectId],
        name: label,
        shortName: label,
        sessionCount,
        source: 'workbuddy',
        wslDistro: wp.wslDistro || null,
      });
    }
  }
  for (const [key, proj] of workbuddyMap) {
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
    projectDir: wslDistro && meta.projectPath
      ? normalizeWslProjectPath(meta.projectPath, wslDistro)
      : (meta.projectPath || null),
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
        // Host-side Claude may still point at a \wsl.localhost project;
        // keep the same wsl:<distro> marker as sessions stored inside WSL.
        const wslContext = parseWslUncPath(meta.projectPath);
        const id = wslContext ? `wsl:${wslContext.distroName}:${dirName}` : dirName;
        allSessions.push(claudeMetaToListItem(meta, id, dirPath, wslContext && wslContext.distroName || undefined));
      }
    }
    const wslDirs = listWslProjectDirs();
    for (const entry of wslDirs) {
      const metas = lite ? scanProjectSessionsLite(entry.dirPath) : scanProjectSessions(entry.dirPath);
      const distro = entry.distroName || getWslDistroFromDir(entry.dirPath);
      const id = claudeProjectIdForDir(entry.dirName, entry.distroName, entry.userName, entry.projectId);
      for (const meta of metas) {
        allSessions.push(claudeMetaToListItem(meta, id, entry.dirPath, distro || undefined));
      }
    }
  }

  // --- Codex ---
  if (!sourceFilter || sourceFilter === 'codex') {
    const codexProjects = getCodexProjects();
    for (const cp of codexProjects) {
      for (const sess of cp.sessions) {
        if (lite) {
          const sidecar = readSidecarMeta(sess.sidecarDir || CODEX_SESSIONS_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: cp.projectId,
            projectDir: cp.projectPath || null,
            source: 'codex',
            wslDistro: cp.wslDistro || null,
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
          const meta = extractCodexSessionMeta(sess.filePath, sess.sessionId, sess.displayName, sess.sidecarDir);
          if (!meta || meta.messageCount === 0 || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: cp.projectId,
            projectDir: cp.projectPath || null,
            source: 'codex',
            wslDistro: cp.wslDistro || null,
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
          const sidecar = readOpenCodeSidecarMeta(sess.sessionId, op.sidecarDir);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.title || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: op.projectId,
            projectDir: op.projectPath || null,
            source: 'opencode',
            wslDistro: op.wslDistro || null,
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
          const meta = extractOpenCodeSessionMeta(op.projectId, sess, op.sidecarDir, op.dbPath);
          if (!meta || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: op.projectId,
            projectDir: op.projectPath || null,
            source: 'opencode',
            wslDistro: op.wslDistro || null,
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
          const sidecar = readSidecarMeta(sess.sidecarDir || REASONIX_SESSION_META_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: rp.projectId,
            projectDir: rp.projectPath || null,
            source: 'reasonix',
            wslDistro: rp.wslDistro || null,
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
          const meta = extractReasonixSessionMeta(sess.filePath, sess.sessionId, sess.sidecarDir);
          if (!meta || meta.messageCount === 0 || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: rp.projectId,
            projectDir: rp.projectPath || null,
            source: 'reasonix',
            wslDistro: rp.wslDistro || null,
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
          const sidecar = readSidecarMeta(sess.sidecarDir || OMP_SESSION_META_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: op.projectId,
            projectDir: op.projectPath || null,
            source: 'omp',
            wslDistro: op.wslDistro || null,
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
          const meta = extractOmpSessionMeta(sess.filePath, sess.sessionId, op.projectPath, sess.sidecarDir);
          if (!meta || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: op.projectId,
            projectDir: op.projectPath || null,
            source: 'omp',
            wslDistro: op.wslDistro || null,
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
          const sidecar = readSidecarMeta(sess.sidecarDir || PI_SESSIONS_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: pp.projectId,
            projectDir: pp.projectPath || null,
            source: 'pi',
            wslDistro: pp.wslDistro || null,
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
          const meta = extractPiSessionMeta(sess.filePath, sess.sessionId, pp.projectPath, sess.sidecarDir);
          if (!meta || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: pp.projectId,
            projectDir: pp.projectPath || null,
            source: 'pi',
            wslDistro: pp.wslDistro || null,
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

  // --- pidesk ---（PI-Desktop 桌面应用无 CLI，resumeCommand 为 null）
  if (!sourceFilter || sourceFilter === 'pidesk') {
    const pideskProjects = getPideskProjects();
    for (const pdp of pideskProjects) {
      for (const sess of pdp.sessions) {
        if (lite) {
          const sidecar = readSidecarMeta(sess.sidecarDir || PIDESK_SESSIONS_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: pdp.projectId,
            projectDir: pdp.projectPath || null,
            source: 'pidesk',
            wslDistro: pdp.wslDistro || null,
            createdAt: null,
            lastActiveAt: sess.modified || null,
            messageCount: 0,
            tags: sidecar.tags || [],
            isFavorite: !!sidecar.isFavorite,
            resumeCommand: null,
            sourcePath: sess.filePath,
            lite: true,
          });
        } else {
          const dbMeta = { title: sess.dbTitle, model: sess.dbModel };
          const meta = extractPideskSessionMeta(sess.filePath, sess.sessionId, pdp.projectPath, sess.sidecarDir, dbMeta);
          if (!meta || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: pdp.projectId,
            projectDir: pdp.projectPath || null,
            source: 'pidesk',
            wslDistro: pdp.wslDistro || null,
            createdAt: meta.created,
            lastActiveAt: meta.modified,
            messageCount: meta.messageCount,
            tags: meta.tags,
            isFavorite: meta.isFavorite,
            resumeCommand: null,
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
          const sidecar = readSidecarMeta(sess.sidecarDir || DSH_SESSIONS_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: dp.projectId,
            projectDir: dp.projectPath || null,
            source: 'dsh',
            wslDistro: dp.wslDistro || null,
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
          const meta = extractDshSessionMeta(sess.filePath, sess.sessionId, dp.projectPath, sess.sidecarDir);
          if (!meta || meta.messageCount === 0 || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: dp.projectId,
            projectDir: dp.projectPath || null,
            source: 'dsh',
            wslDistro: dp.wslDistro || null,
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

  // --- workbuddy ---（桌面应用无 CLI，resumeCommand 为 null）
  if (!sourceFilter || sourceFilter === 'workbuddy') {
    const workbuddyProjects = getWorkbuddyProjects();
    for (const wp of workbuddyProjects) {
      for (const sess of wp.sessions) {
        if (lite) {
          const sidecar = readSidecarMeta(sess.sidecarDir || WORKBUDDY_PROJECTS_DIR, sess.sessionId);
          if (sidecar.isDeleted) continue;
          const customName = sidecar.customName || null;
          const title = customName || sess.displayName || shortSessionTitle(sess.sessionId);
          allSessions.push({
            sessionId: sess.sessionId,
            title,
            projectId: wp.projectId,
            projectDir: wp.projectPath || null,
            source: 'workbuddy',
            wslDistro: wp.wslDistro || null,
            createdAt: null,
            lastActiveAt: sess.modified || null,
            messageCount: 0,
            tags: sidecar.tags || [],
            isFavorite: !!sidecar.isFavorite,
            resumeCommand: null,
            sourcePath: sess.filePath,
            lite: true,
          });
        } else {
          const meta = extractWorkbuddySessionMeta(sess.filePath, sess.sessionId, wp.projectPath, sess.sidecarDir);
          if (!meta || meta.messageCount === 0 || meta.isDeleted) continue;
          allSessions.push({
            sessionId: meta.sessionId,
            title: meta.displayName,
            projectId: wp.projectId,
            projectDir: wp.projectPath || null,
            source: 'workbuddy',
            wslDistro: wp.wslDistro || null,
            createdAt: meta.created,
            lastActiveAt: meta.modified,
            messageCount: meta.messageCount,
            tags: meta.tags,
            isFavorite: meta.isFavorite,
            resumeCommand: null,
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
            const meta = extractCodexSessionMeta(sess.filePath, sess.sessionId, sess.displayName, sess.sidecarDir);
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
      const allIds = mergedProjectIds.get(pid) || [pid];
      const sessions = [];
      for (const op of opencodeProjects) {
        if (!allIds.includes(op.projectId)) continue;
        for (const sess of op.sessions) {
          const meta = extractOpenCodeSessionMeta(op.projectId, sess, op.sidecarDir, op.dbPath);
          if (!meta.isDeleted) {
            sessions.push(meta);
          }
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
            const meta = extractReasonixSessionMeta(sess.filePath, sess.sessionId, sess.sidecarDir);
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
            const meta = extractOmpSessionMeta(sess.filePath, sess.sessionId, op.projectPath, sess.sidecarDir);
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
            const meta = extractPiSessionMeta(sess.filePath, sess.sessionId, pp.projectPath, sess.sidecarDir);
            if (!meta.isDeleted) {
              sessions.push(meta);
            }
          }
        }
      }
      sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
      return res.json(sessions);
    }

    // Handle pidesk projects
    if (isPideskProject(pid)) {
      const pideskProjects = getPideskProjects();
      const allIds = mergedProjectIds.get(pid) || [pid];
      const sessions = [];
      for (const pdp of pideskProjects) {
        if (allIds.includes(pdp.projectId)) {
          for (const sess of pdp.sessions) {
            const dbMeta = { title: sess.dbTitle, model: sess.dbModel };
            const meta = extractPideskSessionMeta(sess.filePath, sess.sessionId, pdp.projectPath, sess.sidecarDir, dbMeta);
            if (meta && !meta.isDeleted) {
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
            const meta = extractDshSessionMeta(sess.filePath, sess.sessionId, dp.projectPath, sess.sidecarDir);
            if (meta && meta.messageCount > 0 && !meta.isDeleted) {
              sessions.push(meta);
            }
          }
        }
      }
      sessions.sort((a, b) => new Date(b.modified || 0) - new Date(a.modified || 0));
      return res.json(sessions);
    }

    // Handle workbuddy projects
    if (isWorkbuddyProject(pid)) {
      const workbuddyProjects = getWorkbuddyProjects();
      const allIds = mergedProjectIds.get(pid) || [pid];
      const sessions = [];
      for (const wp of workbuddyProjects) {
        if (allIds.includes(wp.projectId)) {
          for (const sess of wp.sessions) {
            const meta = extractWorkbuddySessionMeta(sess.filePath, sess.sessionId, wp.projectPath, sess.sidecarDir);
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
      const codexRecord = findCodexSessionRecord(sid);
      const codexFile = codexRecord ? codexRecord.sess.filePath : null;
      if (!codexFile || !fs.existsSync(codexFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      // Transparent passthrough — no format conversion
      const { source, sessionMeta, rawEvents } = parseCodexMessages(codexFile);

      // Subagent sessions are filtered out of the list; guard the detail route too.
      if (sessionMeta && sessionMeta.source && typeof sessionMeta.source === 'object' && sessionMeta.source.subagent) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const sidecar = readSidecarMeta(codexRecord.sess.sidecarDir || CODEX_SESSIONS_DIR, sid);
      return res.json({
        source,
        sessionMeta,
        rawEvents,
        usageTotals: collectCodexUsage(rawEvents).totals,
        customName: sidecar.customName || null,
        tags: sidecar.tags || [],
        isFavorite: sidecar.isFavorite || false,
        totalMessages: countCodexMessages(rawEvents),
        page: 1,
        totalPages: 1,
      });
    }

    // Handle OpenCode sessions
    if (isOpenCodeProject(pid)) {
      const ocRecord = findOpenCodeSessionRecord(sid);
      if (!ocRecord) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const data = getOpenCodeSessionMessages(sid, ocRecord.proj.dbPath, ocRecord.proj.sidecarDir);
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
      const reasonixRecord = findReasonixSessionRecord(sid);
      const reasonixFile = reasonixRecord ? reasonixRecord.sess.filePath : null;
      if (!reasonixFile || !fs.existsSync(reasonixFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parseReasonixMessages(reasonixFile);
      const sidecar = readSidecarMeta(reasonixRecord.sess.sidecarDir || REASONIX_SESSION_META_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const branchMeta = readReasonixBranchMeta(reasonixFile);

      return res.json({
        source: 'reasonix',
        messages,
        usageTotals: emptyUsageTotals(),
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
      const ompRecord = findOmpSessionRecord(sid);
      const ompFile = ompRecord ? ompRecord.sess.filePath : null;
      if (!ompFile || !fs.existsSync(ompFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parseOmpSession(ompFile, ompRecord.sess.sidecarDir);
      const sidecar = readSidecarMeta(ompRecord.sess.sidecarDir || OMP_SESSION_META_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const ompData = readOmpSessionData(ompFile, ompRecord.sess.sidecarDir);

      return res.json({
        source: 'omp',
        messages,
        usageTotals: ompData && ompData.usageTotals ? ompData.usageTotals : emptyUsageTotals(),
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
      const piRecord = findPiSessionRecord(sid);
      const piFile = piRecord ? piRecord.sess.filePath : null;
      if (!piFile || !fs.existsSync(piFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parsePiSession(piFile, piRecord.sess.sidecarDir);
      const sidecar = readSidecarMeta(piRecord.sess.sidecarDir || PI_SESSIONS_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const piData = readPiSessionData(piFile, piRecord.sess.sidecarDir);

      return res.json({
        source: 'pi',
        messages,
        usageTotals: piData && piData.usageTotals ? piData.usageTotals : emptyUsageTotals(),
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

    // Handle pidesk sessions
    if (isPideskProject(pid)) {
      const pideskRecord = findPideskSessionRecord(sid);
      const pideskFile = pideskRecord ? pideskRecord.sess.filePath : null;
      if (!pideskFile || !fs.existsSync(pideskFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages } = parsePideskSession(pideskFile, pideskRecord.sess.sidecarDir);
      const sidecar = readSidecarMeta(pideskRecord.sess.sidecarDir || PIDESK_SESSIONS_DIR, sid);
      const customName = sidecar.customName || pideskRecord.sess.dbTitle || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const pideskData = readPideskSessionData(pideskFile, pideskRecord.sess.sidecarDir);

      return res.json({
        source: 'pidesk',
        messages,
        usageTotals: pideskData && pideskData.usageTotals ? pideskData.usageTotals : emptyUsageTotals(),
        model: (pideskData && pideskData.model) || (pideskRecord.sess.dbModel) || null,
        customName,
        tags,
        isFavorite,
        fileChanges: [], // pidesk 不记录文件变更（Diff 视图不适用）
        totalMessages: messages.length,
        page: 1,
        pageSize: messages.length,
        totalPages: 1,
      });
    }

    // Handle dsh sessions
    if (isDshProject(pid)) {
      const dshRecord = findDshSessionRecord(sid);
      const dshFile = dshRecord ? dshRecord.sess.filePath : null;
      if (!dshFile || !fs.existsSync(dshFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parseDshSession(dshFile, dshRecord.sess.sidecarDir);
      const sidecar = readSidecarMeta(dshRecord.sess.sidecarDir || DSH_SESSIONS_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const dshData = readDshSessionData(dshFile, dshRecord.sess.sidecarDir);

      return res.json({
        source: 'dsh',
        messages,
        usageTotals: dshData && dshData.usageTotals ? dshData.usageTotals : emptyUsageTotals(),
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

    // Handle workbuddy sessions
    if (isWorkbuddyProject(pid)) {
      const wbRecord = findWorkbuddySessionRecord(sid);
      const wbFile = wbRecord ? wbRecord.sess.filePath : null;
      if (!wbFile || !fs.existsSync(wbFile)) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { messages, customNameFromJsonl } = parseWorkbuddySession(wbFile, wbRecord.sess.sidecarDir);
      const sidecar = readSidecarMeta(wbRecord.sess.sidecarDir || WORKBUDDY_PROJECTS_DIR, sid);
      const customName = sidecar.customName || customNameFromJsonl || null;
      const tags = sidecar.tags || [];
      const isFavorite = sidecar.isFavorite || false;
      const wbData = readWorkbuddySessionData(wbFile, wbRecord.sess.sidecarDir);

      return res.json({
        source: 'workbuddy',
        messages,
        usageTotals: wbData && wbData.usageTotals ? wbData.usageTotals : emptyUsageTotals(),
        credits: wbData && wbData.credits ? wbData.credits : 0,
        model: wbData && wbData.model || null,
        customName,
        tags,
        isFavorite,
        fileChanges: [], // workbuddy 的 tool_use 记录不保存变更内容（Diff 视图不适用）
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

    // Token usage is aggregated across all messages before pagination so the
    // header total stays the same regardless of the page being viewed.
    const usageTotals = usageTotalsFromMessages(messages);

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
        usageTotals,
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
      usageTotals,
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
        if (isCodexProject(pid) || isOpenCodeProject(pid) || isReasonixProject(pid) ||
            isOmpProject(pid) || isPiProject(pid) || isPideskProject(pid) || isDshProject(pid) || isWorkbuddyProject(pid)) {
          const source = isCodexProject(pid) ? 'codex'
            : isOpenCodeProject(pid) ? 'opencode'
            : isReasonixProject(pid) ? 'reasonix'
            : isOmpProject(pid) ? 'omp'
            : isPiProject(pid) ? 'pi'
            : isPideskProject(pid) ? 'pidesk'
            : isDshProject(pid) ? 'dsh'
            : 'workbuddy';
          const sidecarDir = findAgentSessionSidecarDir(source, sid);
          existing = source === 'opencode'
            ? readOpenCodeSidecarMeta(sid, sidecarDir)
            : readSidecarMeta(sidecarDir, sid);
          if (patch.customName !== undefined) existing.customName = patch.customName;
          if (patch.tags !== undefined) existing.tags = patch.tags;
          if (patch.isFavorite !== undefined) existing.isFavorite = patch.isFavorite;
          if (patch.isDeleted !== undefined) existing.isDeleted = patch.isDeleted;
          existing.updatedAt = new Date().toISOString();
          if (source === 'opencode') {
            writeOpenCodeSidecarMeta(sid, existing, sidecarDir);
          } else {
            writeSidecarMeta(sidecarDir, sid, existing);
          }
          // Invalidate cached metadata for this session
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
            throw new Error('Session not found');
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

    // Handle non-Claude sessions (OpenCode / Reasonix / omp / pi / pidesk / dsh / workbuddy / Codex)
    if (isOpenCodeProject(pid) || isReasonixProject(pid) || isOmpProject(pid) ||
        isPiProject(pid) || isPideskProject(pid) || isDshProject(pid) || isWorkbuddyProject(pid) || isCodexProject(pid)) {
      const source = isOpenCodeProject(pid) ? 'opencode'
        : isReasonixProject(pid) ? 'reasonix'
        : isOmpProject(pid) ? 'omp'
        : isPiProject(pid) ? 'pi'
        : isPideskProject(pid) ? 'pidesk'
        : isDshProject(pid) ? 'dsh'
        : isWorkbuddyProject(pid) ? 'workbuddy'
        : 'codex';

      let found = false;
      if (source === 'codex') found = !!findCodexSessionRecord(sid);
      else if (source === 'opencode') found = !!findOpenCodeSessionRecord(sid);
      else if (source === 'reasonix') found = !!findReasonixSessionRecord(sid);
      else if (source === 'omp') found = !!findOmpSessionRecord(sid);
      else if (source === 'pi') found = !!findPiSessionRecord(sid);
      else if (source === 'pidesk') found = !!findPideskSessionRecord(sid);
      else if (source === 'dsh') found = !!findDshSessionRecord(sid);
      else if (source === 'workbuddy') found = !!findWorkbuddySessionRecord(sid);
      if (!found) {
        return res.status(404).json({ error: 'Session not found' });
      }

      const { customName, tags, isFavorite, isDeleted } = req.body;
      const sidecarDir = findAgentSessionSidecarDir(source, sid);
      const existing = source === 'opencode'
        ? readOpenCodeSidecarMeta(sid, sidecarDir)
        : readSidecarMeta(sidecarDir, sid);

      if (customName !== undefined) existing.customName = customName;
      if (tags !== undefined) existing.tags = tags;
      if (isFavorite !== undefined) existing.isFavorite = isFavorite;
      if (isDeleted !== undefined) existing.isDeleted = isDeleted;
      existing.updatedAt = new Date().toISOString();

      if (source === 'opencode') {
        writeOpenCodeSidecarMeta(sid, existing, sidecarDir);
      } else {
        writeSidecarMeta(sidecarDir, sid, existing);
      }
      for (const [key] of sessionCache) {
        if (String(key).includes(sid)) sessionCache.delete(key);
      }
      return res.json({ ok: true, meta: existing });
    }

    let sidecarDir;
    let cacheKey;

    {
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

    const projectDirs = listAllClaudeProjectDirs();
    const targetDirs = projectFilter
      ? projectDirs.filter(p => getClaudeProjectIdForEntry(p) === projectFilter)
      : projectDirs;

    outer:
    for (const entry of targetDirs) {
      const dirName = entry.dirName;
      const dirPath = entry.dirPath;
      const dirProjectId = getClaudeProjectIdForEntry(entry);
      const projectName = getClaudeProjectDisplayPath(dirPath, dirName);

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
                projectId: dirProjectId || dirName,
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
          const codexSidecar = readSidecarMeta(sess.sidecarDir || CODEX_SESSIONS_DIR, sess.sessionId);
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

          const reasonixSidecar = readSidecarMeta(sess.sidecarDir || REASONIX_SESSION_META_DIR, sess.sessionId);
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

          const ompSidecar = readSidecarMeta(sess.sidecarDir || OMP_SESSION_META_DIR, sess.sessionId);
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

          const piSidecar = readSidecarMeta(sess.sidecarDir || PI_SESSIONS_DIR, sess.sessionId);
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

    // Search pidesk sessions
    if (results.length < MAX_RESULTS) {
      const pideskProjectsSearch = getPideskProjects();
      const targetPidesk = projectFilter
        ? pideskProjectsSearch.filter(p => p.projectId === projectFilter)
        : pideskProjectsSearch;

      outerPidesk:
      for (const pdp of targetPidesk) {
        for (const sess of pdp.sessions) {
          if (results.length >= MAX_RESULTS) break outerPidesk;

          const pideskSidecar = readSidecarMeta(sess.sidecarDir || PIDESK_SESSIONS_DIR, sess.sessionId);
          if (pideskSidecar.isDeleted) continue;

          let content;
          try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

          for (const line of content.split(/\r?\n/)) {
            if (results.length >= MAX_RESULTS) break;
            if (!line.trim()) continue;

            let obj;
            try { obj = JSON.parse(line); } catch { continue; }
            if (obj.type !== 'message' || typeof obj.role !== 'string') continue;
            if (obj.role !== 'user' && obj.role !== 'assistant') continue;

            const searchText = (Array.isArray(obj.blocks) ? obj.blocks : [])
              .filter(b => b && (b.type === 'text' || b.type === 'thinking'))
              .map(b => b.text || '')
              .join('\n');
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
                projectId: pdp.projectId,
                projectName: pdp.projectPath,
                sessionId: sess.sessionId,
                sessionName: sess.displayName || sess.sessionId.substring(0, 8),
                matchContext,
                timestamp: obj.createdAt || null,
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

          const dshSidecar = readSidecarMeta(sess.sidecarDir || DSH_SESSIONS_DIR, sess.sessionId);
          if (dshSidecar.isDeleted) continue;

          const data = readDshSessionData(sess.filePath, sess.sidecarDir);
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

    // Search workbuddy sessions
    if (results.length < MAX_RESULTS) {
      const wbProjectsSearch = getWorkbuddyProjects();
      const targetWb = projectFilter
        ? wbProjectsSearch.filter(p => p.projectId === projectFilter)
        : wbProjectsSearch;

      outerWb:
      for (const wp of targetWb) {
        for (const sess of wp.sessions) {
          if (results.length >= MAX_RESULTS) break outerWb;

          const wbSidecar = readSidecarMeta(sess.sidecarDir || WORKBUDDY_PROJECTS_DIR, sess.sessionId);
          if (wbSidecar.isDeleted) continue;

          const data = readWorkbuddySessionData(sess.filePath, sess.sidecarDir);
          if (!data) continue;

          for (const obj of data.records) {
            if (results.length >= MAX_RESULTS) break;
            const pd = obj.providerData || {};
            let searchText = null;
            if (obj.type === 'message' && obj.role === 'user') {
              if (pd.isMeta) continue;
              searchText = workbuddyUserMessageText(obj.content);
            } else if (obj.type === 'message' && obj.role === 'assistant') {
              searchText = workbuddyBlocksToText(obj.content).trim();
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
                projectId: wp.projectId,
                projectName: wp.projectPath,
                sessionId: sess.sessionId,
                sessionName: wbSidecar.customName || data.title || sess.displayName || sess.sessionId.substring(0, 8),
                matchContext,
                timestamp: obj.timestamp ? new Date(obj.timestamp).toISOString() : null,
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
    const projectDirs = listAllClaudeProjectDirs();
    const targetDirs = projectFilter && !isCodexProject(projectFilter) && !geminiProjectFilter
      ? projectDirs.filter(p => getClaudeProjectIdForEntry(p) === projectFilter)
      : (!projectFilter ? projectDirs : []);

    const totalTokens = emptyUsageTotals();
    let totalCredits = 0;
    let totalSessions = 0;
    let totalMessages = 0;

    const dailyMap = new Map();
    const byProjectMap = new Map();
    const byModelMap = new Map();
    const byAgent = {};

    // Determine the 30-day window
    const now = new Date();
    const thirtyDaysAgo = new Date(now);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const matchingProjects = projects => projectFilter
      ? projects.filter(project => project.projectId === projectFilter)
      : projects;

    function agentStats(source) {
      return byAgent[source] ||= { totalSessions: 0, totalMessages: 0, ...emptyUsageTotals(), credits: 0 };
    }

    function recordCounts(source, sessions, messages) {
      totalSessions += sessions;
      totalMessages += messages;
      const agent = agentStats(source);
      agent.totalSessions += sessions;
      agent.totalMessages += messages;
    }

    function recordUsage(source, projectUsage, usage, credits = 0) {
      addUsage(totalTokens, usage);
      addUsage(agentStats(source), usage);
      addUsage(projectUsage, usage);
      totalCredits = roundCredits(totalCredits + normalizeCredits(credits));
      addCredits(agentStats(source), credits);
      addCredits(projectUsage, credits);
    }

    function recordDay(timestamp, usage, credits = 0) {
      if (!timestamp) return;
      const day = new Date(timestamp);
      if (!(day >= thirtyDaysAgo)) return;
      const date = day.toISOString().slice(0, 10);
      const entry = dailyMap.get(date) || { ...emptyUsageTotals(), credits: 0 };
      addUsage(entry, usage);
      addCredits(entry, credits);
      dailyMap.set(date, entry);
    }

    function recordProject(projectId, projectName, source, usage, credits = 0) {
      if (!hasUsage(usage) && normalizeCredits(credits) === 0) return;
      const entry = byProjectMap.get(projectId) || { projectId, projectName, source, ...emptyUsageTotals(), credits: 0 };
      addUsage(entry, usage);
      addCredits(entry, credits);
      byProjectMap.set(projectId, entry);
    }

    function recordModel(model, usage, count = 1, credits = 0) {
      const entry = byModelMap.get(model) || { count: 0, ...emptyUsageTotals(), credits: 0 };
      entry.count += count;
      addUsage(entry, usage);
      addCredits(entry, credits);
      byModelMap.set(model, entry);
    }

    for (const entry of targetDirs) {
      const dirName = entry.dirName;
      const dirPath = entry.dirPath;
      const dirProjectId = getClaudeProjectIdForEntry(entry);
      const projectName = getClaudeProjectDisplayPath(dirPath, dirName);

      let files;
      try {
        files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
      } catch { continue; }

      const projectUsage = emptyUsageTotals();
      for (const file of files) {
        const sessionId = file.replace('.jsonl', '');
        const sidecar = readSidecarMeta(dirPath, sessionId);
        if (sidecar.isDeleted) continue;

        const filePath = path.join(dirPath, file);
        let content;
        try { content = fs.readFileSync(filePath, 'utf-8'); } catch { continue; }
        if (checkInternalContent(content)) continue;

        let messageCount = 0;
        for (const line of content.split(/\r?\n/)) {
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          if (!obj?.message) continue;

          if ((obj.type === 'user' && !obj.isMeta) || obj.type === 'assistant') messageCount++;
          if (obj.type === 'assistant' && obj.message.usage) {
            const usage = readClaudeUsage(obj.message.usage);
            recordUsage('claude', projectUsage, usage);
            recordDay(obj.timestamp, usage);
            recordModel(obj.message.model || 'unknown', usage);
          }
        }
        if (messageCount) recordCounts('claude', 1, messageCount);
      }
      recordProject(dirProjectId || dirName, projectName, 'claude', projectUsage);
    }

    // Aggregate Codex stats
    for (const project of matchingProjects(getCodexProjects())) {
      const projectUsage = emptyUsageTotals();
      for (const session of project.sessions) {
        const sidecar = readSidecarMeta(session.sidecarDir || CODEX_SESSIONS_DIR, session.sessionId);
        if (sidecar.isDeleted) continue;

        let parsed;
        try { parsed = parseCodexMessages(session.filePath); } catch { continue; }
        if (parsed.sessionMeta?.source?.subagent) continue;

        const messageCount = countCodexMessages(parsed.rawEvents);
        if (messageCount) recordCounts('codex', 1, messageCount);

        const { totals, samples, cumulative } = collectCodexUsage(parsed.rawEvents);
        if (samples.length === 0) continue;
        recordUsage('codex', projectUsage, totals);
        // Keep the event-based model count and attribute usage to the session model.
        recordModel(session.model || 'unknown', totals, samples.length);
        for (const { timestamp, usage } of cumulative ? codexUsageIncrements(samples) : samples) {
          if (hasUsage(usage)) recordDay(timestamp, usage);
        }
      }
      recordProject(project.projectId, project.projectPath, 'codex', projectUsage);
    }

    // OpenCode stores authoritative usage at the session level. Attribute it
    // to the session's latest activity and model, and only query message counts.
    if (!projectFilter || isOpenCodeProject(projectFilter)) {
      for (const project of matchingProjects(getOpenCodeProjects({ stats: true }))) {
        const projectUsage = emptyUsageTotals();
        for (const session of project.sessions) {
          if (readOpenCodeSidecarMeta(session.sessionId, session.sidecarDir).isDeleted) continue;

          const usage = session.usageTotals;
          recordCounts('opencode', 1, session.messageCount);
          recordUsage('opencode', projectUsage, usage);
          recordDay(session.modified, usage);
          recordModel(openCodeModelName(session.model) || 'unknown', usage);
        }
        recordProject(project.projectId, project.projectPath, 'opencode', projectUsage);
      }
    }

    // Aggregate Gemini stats
    if (!projectFilter || geminiProjectFilter) {
      const knownProjectPaths = collectKnownProjectPaths();
      const geminiProjectPathMap = buildGeminiProjectPathMap(knownProjectPaths);
      const geminiSessionFiles = [];
      for (const root of getDataRoots()) {
        for (const filePath of findGeminiSessionFiles(path.join(root.homePath, '.gemini', 'tmp'))) {
          geminiSessionFiles.push({ filePath, root });
        }
      }

      for (const { filePath, root } of geminiSessionFiles) {
        let sessionData;
        try { sessionData = JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { continue; }

        const projectHash = sessionData.projectHash || null;
        const projectId = 'gemini:' + (projectHash || sessionData.sessionId || path.basename(filePath, '.json'));
        if (geminiProjectFilter && projectId !== geminiProjectFilter) continue;

        const projectPath = resolveGeminiProjectPath(projectHash, sessionData, knownProjectPaths, geminiProjectPathMap, root);
        const messages = Array.isArray(sessionData.messages) ? sessionData.messages : [];

        const projectUsage = emptyUsageTotals();
        let messageCount = 0;
        for (const msg of messages) {
          if (msg?.type === 'user' || msg?.type === 'gemini') messageCount++;
          if (msg?.type === 'gemini' && msg.tokens) {
            const usage = normalizeUsage(msg.tokens.input, msg.tokens.output, msg.tokens.cached, 0);
            recordUsage('gemini', projectUsage, usage);
            recordDay(msg.timestamp, usage);
            recordModel(msg.model || 'unknown', usage);
          }
        }
        if (messageCount) recordCounts('gemini', 1, messageCount);
        recordProject(projectId, projectPath, 'gemini', projectUsage);
      }
    }

    // Aggregate Reasonix stats（Reasonix 消息不记录 per-message usage，只统计会话/消息数）
    const reasonixStatsProjects = getReasonixProjects();
    const targetReasonixStats = projectFilter
      ? reasonixStatsProjects.filter(p => p.projectId === projectFilter)
      : reasonixStatsProjects;

    for (const rp of targetReasonixStats) {
      for (const sess of rp.sessions) {
        const reasonixStatsSidecar = readSidecarMeta(sess.sidecarDir || REASONIX_SESSION_META_DIR, sess.sessionId);
        if (reasonixStatsSidecar.isDeleted) continue;
        const meta = extractReasonixSessionMeta(sess.filePath, sess.sessionId, sess.sidecarDir);
        if (!meta || meta.messageCount === 0) continue;
        recordCounts('reasonix', 1, meta.messageCount);
      }
    }

    // These integrations expose whole-session usage through their detail readers.
    for (const [source, projects, readSession, sidecarDir] of [
      ['omp', getOmpProjects(), readOmpSessionData, OMP_SESSION_META_DIR],
      ['pi', getPiProjects(), readPiSessionData, PI_SESSION_META_DIR],
      ['pidesk', getPideskProjects(), readPideskSessionData, PIDESK_SESSIONS_DIR],
      ['dsh', getDshProjects(), readDshSessionData, DSH_SESSIONS_DIR],
      ['workbuddy', getWorkbuddyProjects(), readWorkbuddySessionData, WORKBUDDY_PROJECTS_DIR],
    ]) {
      for (const project of matchingProjects(projects)) {
        const projectUsage = emptyUsageTotals();
        let projectCredits = 0;
        for (const session of project.sessions) {
          const sidecar = readSidecarMeta(session.sidecarDir || sidecarDir, session.sessionId);
          if (sidecar.isDeleted) continue;

          const data = readSession(session.filePath, session.sidecarDir);
          if (!data || data.messageCount === 0) continue;
          const credits = data.credits || 0;
          projectCredits = roundCredits(projectCredits + normalizeCredits(credits));
          recordCounts(source, 1, data.messageCount);
          recordUsage(source, projectUsage, data.usageTotals, credits);
          recordDay(data.modified, data.usageTotals, credits);
          recordModel(data.model || source, data.usageTotals, 1, 0);
          for (const [model, modelCredits] of data.creditsByModel || []) {
            recordModel(model, emptyUsageTotals(), 0, modelCredits);
          }
        }
        recordProject(project.projectId, project.projectPath, source, projectUsage, projectCredits);
      }
    }

    // Build daily array sorted by date
    const daily = Array.from(dailyMap.entries())
      .map(([date, usage]) => ({ date, ...usage }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // Build byProject array sorted by total descending
    const byProject = Array.from(byProjectMap.values())
      .sort((a, b) => (b.input + b.output) - (a.input + a.output));

    // Build byModel array sorted by count descending
    const byModel = Array.from(byModelMap.entries())
      .map(([model, usage]) => ({ model, ...usage }))
      .filter(entry => entry.count > 0 || entry.credits > 0 || hasUsage(entry))
      .sort((a, b) => b.count - a.count);

    res.json({
      totalTokens: { ...totalTokens, cacheCreation: totalTokens.cacheWrite },
      totalCredits,
      totalSessions,
      totalMessages,
      daily,
      byProject,
      byModel,
      byAgent,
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

    const projectDirs = listAllClaudeProjectDirs();
    const dayMap = new Map(); // "YYYY-MM-DD" -> { sessionCount, messageCount, totalTokens, sessions[] }

    for (const entry of projectDirs) {
      const dirName = entry.dirName;
      const dirPath = entry.dirPath;
      const dirProjectId = getClaudeProjectIdForEntry(entry);
      const projectName = normalizePath(getClaudeProjectDisplayPath(dirPath, dirName));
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
          projectId: dirProjectId || dirName,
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
        const meta = extractCodexSessionMeta(sess.filePath, sess.sessionId, sess.displayName, sess.sidecarDir);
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
        const meta = extractReasonixSessionMeta(sess.filePath, sess.sessionId, sess.sidecarDir);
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
        const meta = extractOmpSessionMeta(sess.filePath, sess.sessionId, op.projectPath, sess.sidecarDir);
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
        const meta = extractPiSessionMeta(sess.filePath, sess.sessionId, pp.projectPath, sess.sidecarDir);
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

    // Add pidesk sessions to the timeline
    const pideskProjectsTimeline = getPideskProjects();
    for (const pdp of pideskProjectsTimeline) {
      const shortName = normalizePath(pdp.projectPath);

      for (const sess of pdp.sessions) {
        const dbMeta = { title: sess.dbTitle, model: sess.dbModel };
        const meta = extractPideskSessionMeta(sess.filePath, sess.sessionId, pdp.projectPath, sess.sidecarDir, dbMeta);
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
          projectId: pdp.projectId,
          projectName: shortName,
          title: meta.displayName || 'Untitled',
          messageCount: meta.messageCount || 0,
        });
      }
    }

    // Add workbuddy sessions to the timeline
    const wbProjectsTimeline = getWorkbuddyProjects();
    for (const wp of wbProjectsTimeline) {
      const shortName = normalizePath(wp.projectPath);

      for (const sess of wp.sessions) {
        const meta = extractWorkbuddySessionMeta(sess.filePath, sess.sessionId, wp.projectPath, sess.sidecarDir);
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
          projectId: wp.projectId,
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
    const projectDirs = listAllClaudeProjectDirs();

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

    // Reasonix / omp / pi / Codex / OpenCode / dsh / workbuddy 的 sidecar 标签。
    // 遍历全部数据根目录（Windows host + WSL 发行版用户）。
    const extraMetaDirs = [];
    for (const root of getDataRoots()) {
      extraMetaDirs.push(
        getReasonixSessionMetaDir(root),
        path.join(root.homePath, '.omp', 'agent', 'sessions', 'session-meta'),
        path.join(root.homePath, '.pi', 'agent', 'sessions', 'session-meta'),
        path.join(root.homePath, '.pi-desktop', 'sessions', 'session-meta'),
        path.join(root.homePath, '.codex', 'sessions', 'session-meta'),
        getOpenCodeSessionMetaDir(root),
        path.join(root.homePath, '.dsh', 'sessions', 'session-meta'),
      );
    }
    // workbuddy 的 sidecar 位于每个项目目录下（~/.workbuddy/projects/<slug>/session-meta）
    for (const root of getDataRoots()) {
      const wbProjectsDir = path.join(root.homePath, '.workbuddy', 'projects');
      try {
        for (const d of fs.readdirSync(wbProjectsDir, { withFileTypes: true })) {
          if (!d.isDirectory() || d.name.startsWith('.')) continue;
          extraMetaDirs.push(path.join(wbProjectsDir, d.name, 'session-meta'));
        }
      } catch { /* directory doesn't exist */ }
    }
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

    const projectDirs = listAllClaudeProjectDirs();
    const targetDirs = projectFilter
      ? projectDirs.filter(p => getClaudeProjectIdForEntry(p) === projectFilter)
      : projectDirs;

    const allPrompts = [];

    for (const entry of targetDirs) {
      const dirName = entry.dirName;
      const dirPath = entry.dirPath;
      const dirProjectId = getClaudeProjectIdForEntry(entry);
      const projectName = getClaudeProjectDisplayPath(dirPath, dirName);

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
                projectId: dirProjectId || dirName,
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

    // Add pidesk prompts
    const pideskProjectsPrompts = getPideskProjects();
    const targetPideskPrompts = projectFilter
      ? pideskProjectsPrompts.filter(p => p.projectId === projectFilter)
      : pideskProjectsPrompts;

    for (const pdp of targetPideskPrompts) {
      for (const sess of pdp.sessions) {
        if (sessionFilter && sess.sessionId !== sessionFilter) continue;

        let content;
        try { content = fs.readFileSync(sess.filePath, 'utf-8'); } catch { continue; }

        for (const line of content.split(/\r?\n/)) {
          if (!line.trim()) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }

          if (obj.type === 'message' && obj.role === 'user') {
            const text = (Array.isArray(obj.blocks) ? obj.blocks : [])
              .filter(b => b && b.type === 'text' && typeof b.text === 'string')
              .map(b => b.text).join('\n').trim();
            if (text) {
              allPrompts.push({
                projectId: pdp.projectId,
                projectName: pdp.projectPath,
                sessionId: sess.sessionId,
                sessionName: sess.displayName || sess.sessionId.substring(0, 8),
                text,
                timestamp: obj.createdAt || null,
              });
            }
          }
        }
      }
    }

    // Add workbuddy prompts
    const wbProjectsPrompts = getWorkbuddyProjects();
    const targetWbPrompts = projectFilter
      ? wbProjectsPrompts.filter(p => p.projectId === projectFilter)
      : wbProjectsPrompts;

    for (const wp of targetWbPrompts) {
      for (const sess of wp.sessions) {
        if (sessionFilter && sess.sessionId !== sessionFilter) continue;

        const sidecar = readSidecarMeta(sess.sidecarDir || WORKBUDDY_PROJECTS_DIR, sess.sessionId);
        if (sidecar.isDeleted) continue;
        const data = readWorkbuddySessionData(sess.filePath, sess.sidecarDir);
        if (!data) continue;
        const sessionName = sidecar.customName || data.title || sess.displayName || sess.sessionId.substring(0, 8);

        for (const obj of data.records) {
          if (obj.type !== 'message' || obj.role !== 'user') continue;
          const pd = obj.providerData || {};
          if (pd.isMeta) continue;
          const text = workbuddyUserMessageText(obj.content);
          if (!text) continue;
          allPrompts.push({
            projectId: wp.projectId,
            projectName: wp.projectPath,
            sessionId: sess.sessionId,
            sessionName,
            text,
            timestamp: obj.timestamp ? new Date(obj.timestamp).toISOString() : null,
          });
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
      const wslCmd = `wsl.exe -d "${wslDistro}" --cd "${projectPath}" -- ${command}`;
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
      wslDistro = cp.wslDistro || null;
      projectPath = wslDistro ? (cp.linuxProjectPath || cp.projectPath) : cp.projectPath;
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
      wslDistro = op.wslDistro || null;
      projectPath = wslDistro ? (op.linuxProjectPath || op.projectPath) : op.projectPath;
      command = `opencode -s ${sessionId}`;
    } else if (isReasonixProject(projectId)) {
      // Reasonix 项目：从缓存中查找项目路径
      const reasonixProjects = getReasonixProjects();
      const rp = reasonixProjects.find(p => p.projectId === projectId);
      if (!rp || !rp.projectPath) {
        return res.status(404).json({ error: 'Reasonix project not found' });
      }
      wslDistro = rp.wslDistro || null;
      projectPath = wslDistro ? (rp.linuxProjectPath || rp.projectPath) : rp.projectPath;
      command = `reasonix --resume ${sessionId}`;
    } else if (isOmpProject(projectId)) {
      // omp 项目：从缓存中查找项目路径
      const ompProjects = getOmpProjects();
      const op = ompProjects.find(p => p.projectId === projectId);
      if (!op || !op.projectPath) {
        return res.status(404).json({ error: 'OMP project not found' });
      }
      wslDistro = op.wslDistro || null;
      projectPath = wslDistro ? (op.linuxProjectPath || op.projectPath) : op.projectPath;
      command = `omp --resume ${sessionId}`;
    } else if (isPiProject(projectId)) {
      // pi 项目：从缓存中查找项目路径
      const piProjects = getPiProjects();
      const pp = piProjects.find(p => p.projectId === projectId);
      if (!pp || !pp.projectPath) {
        return res.status(404).json({ error: 'Pi project not found' });
      }
      wslDistro = pp.wslDistro || null;
      projectPath = wslDistro ? (pp.linuxProjectPath || pp.projectPath) : pp.projectPath;
      // pi 支持全局按 ID 解析（resolveSessionPath 走 SessionManager.listAll）
      command = `pi --session ${sessionId}`;
    } else if (isPideskProject(projectId)) {
      // PI-Desktop 桌面应用无 CLI，不支持终端恢复
      return res.status(400).json({ error: 'PI-Desktop 桌面应用不支持命令行恢复会话' });
    } else if (isDshProject(projectId)) {
      // dsh 项目：从缓存中查找项目路径
      const dshProjects = getDshProjects();
      const dp = dshProjects.find(p => p.projectId === projectId);
      if (!dp || !dp.projectPath) {
        return res.status(404).json({ error: 'DSH project not found' });
      }
      wslDistro = dp.wslDistro || null;
      projectPath = wslDistro ? (dp.linuxProjectPath || dp.projectPath) : dp.projectPath;
      command = dshResumeCommand(sessionId, getDataRootByKey(dp.rootKey));
    } else if (isWorkbuddyProject(projectId)) {
      // WorkBuddy 桌面应用无 CLI，不支持终端恢复
      return res.status(400).json({ error: 'WorkBuddy 桌面应用不支持命令行恢复会话' });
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
          // WSL project ids look like wsl:<distro>:<user>:<encoded-dir>;
          // only decode the encoded directory part as a Linux path.
          const encoded = projectId.includes(':') ? projectId.split(':').pop() : projectId;
          projectPath = encoded.replace(/^-/, '/').replace(/-/g, '/');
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

    // 校验项目目录是否存在（WSL 路径通过 wsl.exe 校验，不走 Windows fs）
    if (wslDistro && (!projectPath || projectPath === 'unknown' || String(projectPath).replaceAll(String.fromCharCode(92), '/').startsWith('//wsl.localhost'))) {
      return res.status(404).json({ error: 'WSL project path not found (session cwd is missing)' });
    }
    if (!wslDistro && !fs.existsSync(projectPath)) {
      return res.status(404).json({ error: `Project directory does not exist: ${projectPath}` });
    }

    console.log('[open-terminal] projectPath:', projectPath, '| command:', command, '| wslDistro:', wslDistro);
    openTerminalWithCommand(projectPath, command, wslDistro);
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
    } else if (isPideskProject(projectId)) {
      // PI-Desktop 桌面应用无 CLI，返回 null（前端复制命令按钮会提示无效）
      return res.json({ command: null, note: 'PI-Desktop 桌面应用，请在应用内打开会话' });
    } else if (isDshProject(projectId)) {
      const dp = getDshProjects().find(p => p.projectId === projectId);
      command = dshResumeCommand(sessionId, dp ? getDataRootByKey(dp.rootKey) : null);
    } else if (isWorkbuddyProject(projectId)) {
      // WorkBuddy 桌面应用无 CLI，返回 null（前端复制命令按钮会提示无效）
      return res.json({ command: null, note: 'WorkBuddy 桌面应用，请在应用内打开会话' });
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

    // 合并映射用于 WSL Claude 项目导出（深链接/重启后可能尚未构建）
    ensureMergedProjects();

    // 获取会话列表
    if (isCodexProject(pid)) {
      const codexProjects = getCodexProjects();
      const cp = codexProjects.find(p => p.projectId === pid);
      if (!cp) return res.status(404).json({ error: 'Project not found' });
      sessions = cp.sessions.filter(s => {
        const meta = extractCodexSessionMeta(s.filePath, s.sessionId, s.displayName, s.sidecarDir);
        return meta && meta.messageCount > 0 && !meta.isDeleted;
      }).map(s => s.sessionId);
    } else if (isOpenCodeProject(pid)) {
      const opencodeProjects = getOpenCodeProjects();
      const op = opencodeProjects.find(p => p.projectId === pid);
      if (!op) return res.status(404).json({ error: 'Project not found' });
      sessions = op.sessions.filter(s => {
        const meta = readOpenCodeSidecarMeta(s.sessionId, op.sidecarDir);
        return !meta.isDeleted;
      }).map(s => s.sessionId);
    } else if (isReasonixProject(pid)) {
      const reasonixProjects = getReasonixProjects();
      const rp = reasonixProjects.find(p => p.projectId === pid);
      if (!rp) return res.status(404).json({ error: 'Project not found' });
      sessions = rp.sessions.filter(s => {
        const meta = extractReasonixSessionMeta(s.filePath, s.sessionId, s.sidecarDir);
        return meta && meta.messageCount > 0 && !meta.isDeleted;
      }).map(s => s.sessionId);
    } else if (isOmpProject(pid)) {
      const ompProjects = getOmpProjects();
      const op = ompProjects.find(p => p.projectId === pid);
      if (!op) return res.status(404).json({ error: 'Project not found' });
      sessions = op.sessions.filter(s => {
        const sidecar = readSidecarMeta(s.sidecarDir || OMP_SESSION_META_DIR, s.sessionId);
        return !sidecar.isDeleted;
      }).map(s => s.sessionId);
    } else if (isPiProject(pid)) {
      const piProjects = getPiProjects();
      const pp = piProjects.find(p => p.projectId === pid);
      if (!pp) return res.status(404).json({ error: 'Project not found' });
      sessions = pp.sessions.filter(s => {
        const sidecar = readSidecarMeta(s.sidecarDir || PI_SESSIONS_DIR, s.sessionId);
        return !sidecar.isDeleted;
      }).map(s => s.sessionId);
    } else if (isPideskProject(pid)) {
      const pideskProjects = getPideskProjects();
      const pdp = pideskProjects.find(p => p.projectId === pid);
      if (!pdp) return res.status(404).json({ error: 'Project not found' });
      sessions = pdp.sessions.filter(s => {
        const sidecar = readSidecarMeta(s.sidecarDir || PIDESK_SESSIONS_DIR, s.sessionId);
        return !sidecar.isDeleted;
      }).map(s => s.sessionId);
    } else if (isDshProject(pid)) {
      const dshProjects = getDshProjects();
      const dp = dshProjects.find(p => p.projectId === pid);
      if (!dp) return res.status(404).json({ error: 'Project not found' });
      sessions = dp.sessions.filter(s => {
        const sidecar = readSidecarMeta(s.sidecarDir || DSH_SESSIONS_DIR, s.sessionId);
        return !sidecar.isDeleted;
      }).map(s => s.sessionId);
    } else if (isWorkbuddyProject(pid)) {
      const wbProjects = getWorkbuddyProjects();
      const allIds = mergedProjectIds.get(pid) || [pid];
      const wb = wbProjects.find(p => allIds.includes(p.projectId));
      if (!wb) return res.status(404).json({ error: 'Project not found' });
      sessions = wb.sessions.filter(s => {
        const sidecar = readSidecarMeta(s.sidecarDir || WORKBUDDY_PROJECTS_DIR, s.sessionId);
        return !sidecar.isDeleted;
      }).map(s => s.sessionId);
    } else {
      // Claude: include the host project dir and any merged WSL dirs with the
      // same project id.
      const claudeDirs = [path.join(PROJECTS_DIR, pid)];
      const mergedDirs = mergedProjectIds.get(pid) || [];
      for (const dir of mergedDirs) {
        if (!claudeDirs.includes(dir)) claudeDirs.push(dir);
      }
      if (claudeDirs.length === 1 && !fs.existsSync(claudeDirs[0])) {
        return res.status(404).json({ error: 'Project not found' });
      }
      sessions = [];
      for (const dir of claudeDirs) {
        try {
          for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))) {
            sessions.push(f.replace('.jsonl', ''));
          }
        } catch { /* dir doesn't exist */ }
      }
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
        } else if (isPideskProject(pid)) {
          content = buildPideskMarkdown(sid);
        } else if (isDshProject(pid)) {
          content = buildDshMarkdown(sid);
        } else if (isWorkbuddyProject(pid)) {
          content = buildWorkbuddyMarkdown(sid);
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
          const ocRec = findOpenCodeSessionRecord(sid);
          const data = ocRec ? getOpenCodeSessionMessages(sid, ocRec.proj.dbPath, ocRec.proj.sidecarDir) : null;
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
        } else if (isPideskProject(pid)) {
          const filePath = findPideskSessionFile(sid);
          if (filePath && fs.existsSync(filePath)) {
            content = fs.readFileSync(filePath, 'utf-8');
          }
        } else if (isDshProject(pid)) {
          const filePath = findDshSessionFile(sid);
          if (filePath && fs.existsSync(filePath)) {
            content = decodeDshSessionFile(filePath); // 解码后的明文 JSONL
          }
        } else if (isWorkbuddyProject(pid)) {
          const filePath = findWorkbuddySessionFile(sid);
          if (filePath && fs.existsSync(filePath)) {
            content = fs.readFileSync(filePath, 'utf-8');
          }
        } else {
          const claudeSessionFile = findSessionFile(pid, sid);
          if (claudeSessionFile && fs.existsSync(claudeSessionFile.file)) {
            content = fs.readFileSync(claudeSessionFile.file, 'utf-8');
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
  const sessionFile = findSessionFile(pid, sid);
  if (!sessionFile || !fs.existsSync(sessionFile.file)) return null;
  const jsonlPath = sessionFile.file;

  const { messages, customNameFromJsonl } = parseSessionMessages(jsonlPath);
  const sidecar = readSidecarMeta(sessionFile.dir, sid);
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
  const ocRec = findOpenCodeSessionRecord(sid);
  const data = ocRec ? getOpenCodeSessionMessages(sid, ocRec.proj.dbPath, ocRec.proj.sidecarDir) : null;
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
  const rec = findReasonixSessionRecord(sid);
  const filePath = rec ? rec.sess.filePath : null;
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages } = parseReasonixMessages(filePath);
  const sidecar = readSidecarMeta(rec.sess.sidecarDir || REASONIX_SESSION_META_DIR, sid);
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
  const rec = findOmpSessionRecord(sid);
  const filePath = rec ? rec.sess.filePath : null;
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages, customNameFromJsonl } = parseOmpSession(filePath, rec.sess.sidecarDir);
  const sidecar = readSidecarMeta(rec.sess.sidecarDir || OMP_SESSION_META_DIR, sid);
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
  const rec = findPiSessionRecord(sid);
  const filePath = rec ? rec.sess.filePath : null;
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages, customNameFromJsonl } = parsePiSession(filePath, rec.sess.sidecarDir);
  const sidecar = readSidecarMeta(rec.sess.sidecarDir || PI_SESSIONS_DIR, sid);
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

// 辅助函数：构建 pidesk 会话的 Markdown
function buildPideskMarkdown(sid) {
  const rec = findPideskSessionRecord(sid);
  const filePath = rec ? rec.sess.filePath : null;
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages } = parsePideskSession(filePath, rec.sess.sidecarDir);
  const sidecar = readSidecarMeta(rec.sess.sidecarDir || PIDESK_SESSIONS_DIR, sid);
  const title = sidecar.customName || (rec.sess.dbTitle) || sid;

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
  const rec = findDshSessionRecord(sid);
  const filePath = rec ? rec.sess.filePath : null;
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages, customNameFromJsonl } = parseDshSession(filePath, rec.sess.sidecarDir);
  const sidecar = readSidecarMeta(rec.sess.sidecarDir || DSH_SESSIONS_DIR, sid);
  const title = sidecar.customName || customNameFromJsonl || sid;
  const dshData = readDshSessionData(filePath, rec.sess.sidecarDir);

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

// 辅助函数：构建 workbuddy 会话的 Markdown
function buildWorkbuddyMarkdown(sid) {
  const rec = findWorkbuddySessionRecord(sid);
  const filePath = rec ? rec.sess.filePath : null;
  if (!filePath || !fs.existsSync(filePath)) return null;

  const { messages, customNameFromJsonl } = parseWorkbuddySession(filePath, rec.sess.sidecarDir);
  const sidecar = readSidecarMeta(rec.sess.sidecarDir || WORKBUDDY_PROJECTS_DIR, sid);
  const title = sidecar.customName || customNameFromJsonl || sid;
  const wbData = readWorkbuddySessionData(filePath, rec.sess.sidecarDir);

  const lines = [];
  lines.push('# Session: ' + title);
  lines.push('---');
  lines.push('');
  if (wbData && wbData.model) {
    lines.push('> Model: ' + wbData.model);
    lines.push('');
  }

  messages.forEach(function (msg) {
    if (msg.type === 'user') {
      lines.push('## User');
      lines.push('');
      lines.push(msg.text || '');
      lines.push('');
    } else if (msg.type === 'assistant') {
      var modelLabel = msg.model || 'WorkBuddy';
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
  if (fs.existsSync(PIDESK_SESSIONS_DIR)) {
    console.log(`Reading PI-Desktop data from: ${PIDESK_SESSIONS_DIR}`);
  }
  if (fs.existsSync(WORKBUDDY_PROJECTS_DIR)) {
    console.log(`Reading WorkBuddy data from: ${WORKBUDDY_PROJECTS_DIR}`);
  }
  // 初始化合并项目 ID 映射
  getMergedProjects();
});
