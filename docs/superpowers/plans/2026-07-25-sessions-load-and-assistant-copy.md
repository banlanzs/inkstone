# Sessions Lite Load + Assistant Copy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 首屏用 `GET /api/sessions?lite=1` 快速渲染左侧会话列表，后台拉 full 补全；全源 AI 回复可复制原始 Markdown。

**Architecture:** 后端从 `GET /api/sessions` 抽出 `buildUnifiedSessions({ lite, sourceFilter })`；lite 路径只做 readdir/stat/sidecar/index/DB 投影，禁止 Claude/Codex 整文件 `extract*SessionMeta`。前端 `loadAllSessions` 先 lite 渲染再 full 合并（`loadGen` 防竞态）。`chat-view.js` 为 Codex/OpenCode assistant 补复制按钮，Claude 无 text 时隐藏按钮。

**Tech Stack:** Node.js + Express（`server.js` 单文件）、原生前端 JS（`app.js` / `chat-view.js`）、无测试框架（curl + 浏览器手测）。

**Spec:** `docs/superpowers/specs/2026-07-25-sessions-load-and-assistant-copy-design.md`

---

## File map

| 文件 | 职责 |
|------|------|
| `server.js` | `scanProjectSessionsLite`、`buildUnifiedSessions`、`/api/sessions?lite=` |
| `public/app.js` | 两阶段 `loadAllSessions`、`sessionKey`、`loadGen` |
| `public/modules/chat-view.js` | 三源 assistant 复制 Markdown |
| `docs/api-reference.md` | lite 参数 |
| `docs/browse-and-navigate.md` | 加载流程 |
| `docs/conversation-detail.md` | 复制行为 |
| `docs/data-storage.md` | lite 与缓存 |
| `docs/architecture.md` | 数据流 |

---

### Task 1: 后端 — Claude lite 扫描

**Files:**
- Modify: `server.js`（在 `scanProjectSessions` 之后插入新函数，约 L241 后）

- [ ] **Step 1: 添加 `shortSessionTitle` 与 `scanProjectSessionsLite`**

在 `scanProjectSessions` 函数结束后插入：

```javascript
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
```

- [ ] **Step 2: 语法检查**

Run:
```powershell
node --check server.js
```
Expected: 无输出，exit code 0

- [ ] **Step 3: Commit**

```powershell
git add server.js
git commit -m "feat(server): add Claude lite session scan without full JSONL read"
```

---

### Task 2: 后端 — `buildUnifiedSessions` + lite 路由

**Files:**
- Modify: `server.js`（替换 `app.get('/api/sessions', ...)` 整段，约 L1456–1571）

- [ ] **Step 1: 抽取 `mapClaudeLiteToListItem` 辅助与 `buildUnifiedSessions`**

在 `// 1b. GET /api/sessions` 注释**之前**加入：

```javascript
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
```

- [ ] **Step 2: 替换路由体**

将 `app.get('/api/sessions', ...)` 替换为：

```javascript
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
```

- [ ] **Step 3: 语法检查 + 手测 API**

Run:
```powershell
node --check server.js
```
Expected: exit 0

启动服务（若未启动）：
```powershell
node server.js
```

另开终端：
```powershell
Measure-Command { Invoke-RestMethod -Uri "http://localhost:3456/api/sessions?lite=1" } | Select-Object TotalSeconds
Measure-Command { Invoke-RestMethod -Uri "http://localhost:3456/api/sessions" } | Select-Object TotalSeconds
$lite = Invoke-RestMethod -Uri "http://localhost:3456/api/sessions?lite=1"
$lite[0] | ConvertTo-Json
```
Expected:
- lite 总耗时明显短于 full（冷启动更明显）
- lite 项含 `sessionId` / `title` / `source`；部分项 `lite: true`
- full 项无 `lite: true`，`title`/`messageCount` 更完整

- [ ] **Step 4: Commit**

```powershell
git add server.js
git commit -m "feat(server): support GET /api/sessions?lite=1 unified list"
```

---

### Task 3: 前端 — 两阶段 `loadAllSessions`

**Files:**
- Modify: `public/app.js`（`loadAllSessions` 及 state 附近）

- [ ] **Step 1: 增加 loadGen 与 sessionKey**

在 `// Unified session list loading` 注释块内、`loadAllSessions` 之前加入：

```javascript
  var _sessionsLoadGen = 0;

  function sessionKey(s) {
    return (s.source || '') + '\0' + (s.projectId || '') + '\0' + (s.sessionId || '');
  }
```

- [ ] **Step 2: 替换 `loadAllSessions`**

```javascript
  async function loadAllSessions() {
    var gen = ++_sessionsLoadGen;
    try {
      var liteSessions = await api('/api/sessions?lite=1');
      if (gen !== _sessionsLoadGen) return;
      state.allSessions = liteSessions || [];
      applyFilters();
      showToast('Loaded ' + state.allSessions.length + ' sessions');

      try {
        var fullSessions = await api('/api/sessions');
        if (gen !== _sessionsLoadGen) return;
        state.allSessions = fullSessions || [];
        applyFilters();
      } catch (fullErr) {
        console.error('Failed to load full sessions:', fullErr);
        if (gen === _sessionsLoadGen) {
          showToast('完整信息加载失败');
        }
      }
    } catch (err) {
      console.error('Failed to load sessions:', err);
      if (gen !== _sessionsLoadGen) return;
      // lite 失败时尝试 full 兜底
      try {
        var fallback = await api('/api/sessions');
        if (gen !== _sessionsLoadGen) return;
        state.allSessions = fallback || [];
        applyFilters();
        showToast('Loaded ' + state.allSessions.length + ' sessions');
      } catch (err2) {
        console.error('Failed to load sessions (fallback):', err2);
        if (gen === _sessionsLoadGen) showToast('Failed to load sessions');
      }
    }
  }
```

说明：spec 允许 merge；此处 **full 列表为权威集合**直接替换（full 会去掉 isInternal/isDeleted），比逐条 merge 更简单且正确。`sessionKey` 保留供后续若需增量合并使用，或在 `applyFilters` 前不强制使用——若 lint 报未使用，可删除 `sessionKey` 或在注释中保留用于调试。

若希望严格按 spec 的 merge 语义且 full 失败时保留 lite，上面 full 成功时直接赋值即可；失败时不改 `state.allSessions`（已是 lite）。

- [ ] **Step 3: 手测**

1. 硬刷新页面（Ctrl+F5）
2. 观察左侧列表：应较快出现会话
3. 数秒后标题可能从短 id 变为完整标题（Claude 无 customName 时）
4. 连点刷新：列表不崩、无重复 toast 风暴（最多每轮一次 Loaded）

- [ ] **Step 4: Commit**

```powershell
git add public/app.js
git commit -m "feat(app): two-phase session list load lite then full"
```

---

### Task 4: 前端 — AI 回复复制（全源）

**Files:**
- Modify: `public/modules/chat-view.js`

- [ ] **Step 1: 抽出共享 copy 按钮 HTML 常量（可选，减少重复）**

在 IIFE 顶部 state 附近加入：

```javascript
  var COPY_BTN_HTML =
    '<button class="btn-copy-msg" title="Copy">' +
      '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>' +
    '</button>';
```

后续 user/assistant 拼 header 时可用 `COPY_BTN_HTML`（若改动面过大，可只改 assistant 三处，不强制替换 user）。

- [ ] **Step 2: Codex `agent_message` 加复制**

将 `p.type === 'agent_message'` 分支（约 L177–190）改为：

```javascript
      } else if (p.type === 'agent_message') {
        var msgText = typeof p.message === 'string' ? p.message : JSON.stringify(p.message);
        _messages.push({ type: 'assistant', model: currentModel, timestamp: ts });
        var div = document.createElement('div');
        div.className = 'message-turn';
        div.dataset.role = 'assistant';
        var timeStr = ts ? formatTime(ts) : '';
        var copyHtml = (msgText && msgText.trim()) ? COPY_BTN_HTML : '';
        div.innerHTML =
          '<div class="turn-header">' +
            '<span class="message-role assistant">' + escapeHtml(currentModel) + '</span>' +
            '<span class="message-time">' + escapeHtml(timeStr) + '</span>' +
            copyHtml +
          '</div>' +
          '<div class="turn-body assistant-body">' + renderMarkdown(msgText) + '</div>';
        var copyBtn = div.querySelector('.btn-copy-msg');
        if (copyBtn) {
          (function (t) {
            copyBtn.addEventListener('click', function () { copyToClipboard(t); });
          })(msgText);
        }
        messagesContainer.appendChild(div);
```

注意：`COPY_BTN_HTML` 必须定义在 `renderCodex` 可访问的闭包内（Task Step 1）。若未抽常量，内联相同 SVG 按钮 HTML。

- [ ] **Step 3: OpenCode assistant 加复制**

在 `renderOpenCode` 中：

1. 将 `userTextForCopy` 改为通用 `textForCopy`（user 与 assistant 都累加 text parts）
2. 复制按钮对 **有 text 的 user 与 assistant** 都渲染

关键改动片段：

```javascript
      // header: after token info
      var textForCopy = '';
      // in parts loop:
      if (part.type === 'text' && part.text) {
        bodyHtml += renderMarkdown(part.text);
        textForCopy += part.text;
      }
      // after building parts, before closing header — better: decide copy before closing header

```

更干净的写法：先扫一遍 parts 得 `textForCopy`，或在现有循环累加后，**header 已关闭**时不好再加按钮。因此应在关闭 header 前知道是否有 text。

推荐结构：

```javascript
      var textForCopy = '';
      (msg.parts || []).forEach(function (part) {
        if (part.type === 'text' && part.text) textForCopy += part.text;
      });

      var headerHtml = '<div class="turn-header">';
      // ... role, time, tokens ...
      if (textForCopy && textForCopy.trim()) {
        headerHtml += COPY_BTN_HTML;
      }
      headerHtml += '</div>';

      var bodyHtml = '<div class="turn-body ' + (isUser ? 'user-body' : 'assistant-body') + '">';
      (msg.parts || []).forEach(function (part) {
        // render as today: text / reasoning / tool — 不再用 isUser 限制 copy 累加
        if (part.type === 'text' && part.text) {
          bodyHtml += renderMarkdown(part.text);
        } else if (part.type === 'reasoning' && part.text) {
          // unchanged
        } else if (part.type === 'tool' && part.tool) {
          // unchanged
        }
      });
      bodyHtml += '</div>';
      div.innerHTML = headerHtml + bodyHtml;

      if (textForCopy && textForCopy.trim()) {
        var copyBtn = div.querySelector('.btn-copy-msg');
        if (copyBtn) {
          (function (t) {
            copyBtn.addEventListener('click', function () { copyToClipboard(t); });
          })(textForCopy);
        }
      }
```

删除旧的 `if (isUser) { headerHtml += copy button }` 与 `userTextForCopy` 绑定。

- [ ] **Step 4: Claude `createAssistantTurn` — 无 text 隐藏按钮**

将 header 中无条件的 copy 按钮改为：

```javascript
    var plainTextParts = [];
    if (msg.blocks && msg.blocks.length > 0) {
      for (var bi = 0; bi < msg.blocks.length; bi++) {
        if (msg.blocks[bi].type === 'text' && msg.blocks[bi].text) plainTextParts.push(msg.blocks[bi].text);
      }
    }
    var plainText = plainTextParts.join('\n');

    var headerHtml =
      '<div class="turn-header">' +
        '<span class="message-role assistant">' + escapeHtml(modelName) + '</span>' +
        '<span class="message-time">' + escapeHtml(timeStr) + '</span>' +
        (tokenStr ? '<span class="token-info">' + tokenStr + '</span>' : '') +
        (plainText && plainText.trim() ? COPY_BTN_HTML : '') +
      '</div>';
```

然后渲染 body（现有逻辑），再：

```javascript
    div.innerHTML = headerHtml + bodyHtml;

    var copyBtn = div.querySelector('.btn-copy-msg');
    if (copyBtn && plainText && plainText.trim()) {
      (function (text) {
        copyBtn.addEventListener('click', function () {
          copyToClipboard(text);
        });
      })(plainText);
    }
```

注意：当前代码先建 header 再算 plainText——改为**先算 plainText 再建 header**，删除重复的 plainText 收集块。

- [ ] **Step 5: 手测复制**

1. 打开 Claude 会话：hover AI 消息 → 点复制 → 粘贴应为 Markdown 源（`##`、` ``` ` 等），非 HTML
2. tool-only 回合：无复制按钮
3. Codex 会话：agent 消息可复制
4. OpenCode 会话：assistant 可复制；reasoning/tool 不在剪贴板中

- [ ] **Step 6: Commit**

```powershell
git add public/modules/chat-view.js
git commit -m "feat(chat-view): copy assistant markdown for all sources"
```

---

### Task 5: 文档同步

**Files:**
- Modify: `docs/api-reference.md`
- Modify: `docs/browse-and-navigate.md`
- Modify: `docs/conversation-detail.md`
- Modify: `docs/data-storage.md`
- Modify: `docs/architecture.md`

- [ ] **Step 1: `docs/api-reference.md` — GET /api/sessions**

在请求参数表增加：

| 参数 | 位置 | 说明 |
|------|------|------|
| `lite` | Query | 可选。`1`/`true` 时轻量扫描（不整文件解析 JSONL）；默认完整元数据 |

在响应字段说明增加：

| `lite` | boolean\|undefined | 仅轻量模式下部分会话为 `true`，表示标题/messageCount 可能为占位 |

补充行为说明：lite 不调用 `extractSessionMeta` / `extractCodexSessionMeta`；OpenCode lite 不做 per-session `COUNT(*)`；命中 `sessionCache` 的 Claude 会话可直接返回缓存质量数据。

- [ ] **Step 2: `docs/browse-and-navigate.md`**

在「统一会话列表」增加加载流程：

```
App.loadAllSessions()
  → GET /api/sessions?lite=1 → 立即 applyFilters 渲染
  → GET /api/sessions → 替换 state.allSessions → applyFilters（静默）
```

涉及代码表更新：`app.js:loadAllSessions`、`server.js:buildUnifiedSessions` / `scanProjectSessionsLite`。

- [ ] **Step 3: `docs/conversation-detail.md` — 消息复制**

改为：

- User 与 Assistant（有 text）均有复制按钮
- Assistant 复制 text blocks / agent message / OpenCode text parts 的**原始 Markdown**
- 不含 thinking / reasoning / tool
- 无 text 时不显示按钮
- 涉及：`createUserTurn`、`createAssistantTurn`、`renderCodex` agent_message、`renderOpenCode`

- [ ] **Step 4: `docs/data-storage.md`**

在缓存章节注明：`GET /api/sessions?lite=1` 优先 stat+sidecar；若 cache 命中则复用 full meta；lite 不写 cache（仅读）。

- [ ] **Step 5: `docs/architecture.md`**

更新「浏览会话列表」数据流为 lite→full 两阶段。

- [ ] **Step 6: Commit**

```powershell
git add docs/api-reference.md docs/browse-and-navigate.md docs/conversation-detail.md docs/data-storage.md docs/architecture.md
git commit -m "docs: sessions lite load and assistant copy behavior"
```

---

### Task 6: 端到端验收

- [ ] **Step 1: 冷启动计时**

```powershell
# 停掉旧 node 后
node server.js
```

浏览器无痕打开 `http://localhost:3456`：
- 列表应在 full 解析完成前可见
- Network：先 `sessions?lite=1` 后 `sessions`

- [ ] **Step 2: 功能清单**

| # | 检查项 | 通过 |
|---|--------|------|
| 1 | lite 响应快于 full | |
| 2 | full 后标题/过滤正确 | |
| 3 | 收藏排序正确 | |
| 4 | 源筛选可用 | |
| 5 | 连点刷新不乱 | |
| 6 | Claude AI 复制 Markdown | |
| 7 | Codex AI 复制 Markdown | |
| 8 | OpenCode AI 复制 Markdown | |
| 9 | tool-only 无复制按钮 | |

- [ ] **Step 3: 最终 commit（若有验收修复）**

仅在有修复时再 commit。

---

## Spec coverage checklist

| Spec 要求 | Task |
|-----------|------|
| `GET /api/sessions?lite=1` | Task 2 |
| Claude lite 不整文件读 | Task 1 |
| Codex lite 不 extractCodexSessionMeta | Task 2 |
| OpenCode lite 不做 COUNT | Task 2 |
| 标题：customName → short id | Task 1–2 |
| 排序收藏 + lastActiveAt | Task 2 `sortUnifiedSessions` |
| 前端 lite→full + loadGen | Task 3 |
| full 失败保留 lite | Task 3 |
| 三源 assistant 复制 Markdown | Task 4 |
| tool-only 无按钮 | Task 4 |
| 文档更新 | Task 5 |

## Self-review notes

- 无 TBD/placeholder。
- full 采用「权威替换」而非逐字段 merge，与 spec「full 为权威集合」一致。
- 无自动化测试框架；验证步骤为 curl/Measure-Command + 浏览器。
- `sessionKey` 若未使用可在 Task 3 删除，避免 dead code。
