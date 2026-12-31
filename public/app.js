/**
 * Inkstone - Main Application
 *
 * Dual-panel Master-Detail layout: left = unified session list,
 * right = chat detail / stats / timeline / prompts.
 * Exposes window.App for module interop.
 */
(function () {
  'use strict';

  // =========================================================================
  // Application state
  // =========================================================================
  const state = {
    allSessions: [],          // all sessions across all data sources
    filteredSessions: [],     // after search + source filter
    selectedSession: null,    // currently selected session object
    currentMessages: [],
    currentSessionMeta: {},
    activeSearchKeyword: null,
    projectFilter: null,
    // Batch mode
    batchMode: false,
    selectedSessionKeys: new Set(),  // Set of "source:projectId:sessionId"
    // View mode
    listViewMode: localStorage.getItem('sessionListViewMode') || 'flat', // 'flat' | 'grouped'
  };

  // 数据源 -> 会话卡片上展示的 CLI 标签文案
  const SOURCE_LABELS = {
    claude: 'Claude Code',
    codex: 'Codex',
    opencode: 'OpenCode',
    gemini: 'Gemini',
    reasonix: 'Reasonix',
    omp: 'OMP',
    pi: 'Pi',
    pidesk: 'PI-Desktop',
    dsh: 'DSH',
    workbuddy: 'WorkBuddy',
  };

  // =========================================================================
  // DOM element cache
  // =========================================================================
  const $ = (sel) => document.querySelector(sel);
  const dom = {};

  function cacheDom() {
    dom.welcomeView = $('#welcomeView');
    dom.chatView = $('#chatView');
    dom.statsView = $('#statsView');
    dom.timelineView = $('#timelineView');
    dom.promptsView = $('#promptsView');
    dom.sessionList = $('#sessionList');
    dom.sessionSearchInput = $('#sessionSearchInput');
    dom.sourceFilter = $('#sourceFilter');
    dom.clearProjectFilterBtn = $('#clearProjectFilterBtn');
    dom.sessionCount = $('#sessionCount');
    dom.refreshSessionsBtn = $('#refreshSessionsBtn');
    dom.chatTitle = $('#chatTitle');
    dom.chatMeta = $('#chatMeta');
    dom.chatTokenUsage = $('#chatTokenUsage');
    dom.chatTags = $('#chatTags');
    dom.chatMessages = $('#chatMessages');
    dom.messagesContainer = $('#messagesContainer');
    dom.renameBtn = $('#renameBtn');
    dom.tagBtn = $('#tagBtn');
    dom.exportBtn = $('#exportBtn');
    dom.favoriteBtn = $('#favoriteBtn');
    dom.globalSearchBtn = $('#globalSearchBtn');
    dom.promptsBtn = $('#promptsBtn');
    dom.sessionPromptsBtn = $('#sessionPromptsBtn');
    dom.statsBtn = $('#statsBtn');
    dom.timelineBtn = $('#timelineBtn');
    dom.resumeBtn = $('#resumeBtn');
    dom.copyCommandBtn = $('#copyCommandBtn');
    dom.refreshChatBtn = $('#refreshChatBtn');
    dom.hideToolOnlyBtn = $('#hideToolOnlyBtn');
    dom.toast = $('#toast');
    dom.themeToggleBtn = $('#themeToggleBtn');
    dom.homeBtn = $('#homeBtn');
    dom.batchModeBtn = $('#batchModeBtn');
    dom.groupToggleBtn = $('#groupToggleBtn');
    dom.batchToolbar = $('#batchToolbar');
    dom.batchSelectAllBtn = $('#batchSelectAllBtn');
    dom.batchDeleteBtn = $('#batchDeleteBtn');
    dom.batchSelectedCount = $('#batchSelectedCount');
    dom.batchExitBtn = $('#batchExitBtn');
  }

  // =========================================================================
  // Helper utilities
  // =========================================================================

  async function api(path, options) {
    const url = path.startsWith('/') ? path : '/' + path;
    const resp = await fetch(url, options);
    if (!resp.ok) {
      let errMsg = resp.statusText;
      try {
        const body = await resp.json();
        errMsg = body.error || errMsg;
      } catch (_e) { /* ignore parse error */ }
      throw new Error(errMsg);
    }
    return resp.json();
  }

  function escapeHtml(str) {
    if (!str) return '';
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(str).replace(/[&<>"']/g, (ch) => map[ch]);
  }

  function formatDate(dateStr) {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return '';
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return yyyy + '/' + mm + '/' + dd;
  }

  function formatTime(dateStr) {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return mm + '/' + dd + ' ' + hh + ':' + min;
  }

  function formatTokenNumber(value) {
    var n = Number(value);
    if (!isFinite(n) || n < 0) n = 0;
    return Math.round(n).toLocaleString('en-US');
  }

  function tokenUsageItem(label, value, formatter) {
    var format = formatter || formatTokenNumber;
    return '<span class="chat-token-usage-item">' +
      '<span class="chat-token-usage-label">' + label + '</span>' +
      '<span class="chat-token-usage-value">' + format(value) + '</span>' +
    '</span>';
  }

  function formatCredits(value) {
    var n = Number(value);
    if (!isFinite(n) || n < 0) n = 0;
    return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  function usageValue(usage, field) {
    if (!usage) return 0;
    var value = usage[field];
    if (field === 'cacheWrite' && (value === undefined || value === null)) value = usage.cacheCreation;
    var number = Number(value);
    return isFinite(number) && number > 0 ? number : 0;
  }

  /**
   * Format a timestamp as relative time (e.g. "5 分钟前", "3 天前").
   */
  function formatRelativeTime(value) {
    if (!value) return '';
    const ts = typeof value === 'number' ? value : new Date(value).getTime();
    if (isNaN(ts)) return '';
    const now = Date.now();
    const diff = now - ts;
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) return '刚刚';
    if (minutes < 60) return minutes + ' 分钟前';
    if (hours < 24) return hours + ' 小时前';
    if (days < 7) return days + ' 天前';
    return formatDate(value);
  }

  // =========================================================================
  // View management
  // =========================================================================

  const VIEW_IDS = {
    welcome: 'welcomeView',
    chat: 'chatView',
    stats: 'statsView',
    timeline: 'timelineView',
    prompts: 'promptsView',
  };

  function showView(name) {
    for (const key of Object.keys(VIEW_IDS)) {
      const el = document.getElementById(VIEW_IDS[key]);
      if (!el) continue;
      if (key === name) {
        el.classList.add('active');
      } else {
        el.classList.remove('active');
      }
    }
  }

  // =========================================================================
  // Toast notification
  // =========================================================================
  let toastTimer = null;

  function showToast(message) {
    if (!dom.toast) return;
    dom.toast.textContent = message;
    dom.toast.classList.remove('hidden');
    void dom.toast.offsetWidth;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      dom.toast.classList.add('hidden');
      toastTimer = null;
    }, 3000);
  }

  // =========================================================================
  // Smart title logic
  // =========================================================================

  var GENERIC_NAMES = [
    'hi', 'hello', 'hey', 'test', 'no prompt', 'untitled',
    'help', 'ok', 'yes', 'no', 'thanks', 'please', 'hola',
  ];

  function smartTitle(session) {
    var displayName = session.displayName || session.title || '';
    var customName = session.customName || null;
    var firstPrompt = session.firstPrompt || '';

    if (customName) return customName;

    var nameLower = displayName.trim().toLowerCase();
    var isGeneric =
      !nameLower ||
      GENERIC_NAMES.indexOf(nameLower) !== -1 ||
      (nameLower.split(/\s+/).length === 1 && nameLower.length <= 6);

    if (isGeneric && firstPrompt && firstPrompt !== 'No prompt') {
      var trimmed = firstPrompt.trim();
      if (trimmed.length > 10) {
        return trimmed.length > 80 ? trimmed.substring(0, 80) + '...' : trimmed;
      }
    }

    return displayName || 'Untitled';
  }

  // =========================================================================
  // Unified session list loading
  // =========================================================================

  var _sessionsLoadGen = 0;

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

  // =========================================================================
  // Session search & source filter
  // =========================================================================

  function applyFilters() {
    var searchTerm = (dom.sessionSearchInput ? dom.sessionSearchInput.value : '').trim().toLowerCase();
    var sourceValue = dom.sourceFilter ? dom.sourceFilter.value : 'all';

    var filtered = state.allSessions;

    // Source filter
    if (sourceValue && sourceValue !== 'all') {
      filtered = filtered.filter(function (s) { return s.source === sourceValue; });
    }

    // Project jumps use exact IDs and preserve the existing search/source filters.
    if (state.projectFilter && state.projectFilter.projectId) {
      filtered = filtered.filter(function (s) {
        return s.projectId === state.projectFilter.projectId &&
          (!state.projectFilter.source || s.source === state.projectFilter.source);
      });
    }

    // Text search filter: match against title, projectDir, sessionId, tags
    if (searchTerm) {
      filtered = filtered.filter(function (s) {
        var parts = [
          s.title || '',
          s.projectDir || '',
          s.sessionId || '',
        ];
        if (s.tags && s.tags.length) {
          for (var i = 0; i < s.tags.length; i++) {
            parts.push(s.tags[i]);
          }
        }
        var haystack = parts.join(' ').toLowerCase();
        return haystack.indexOf(searchTerm) !== -1;
      });
    }

    state.filteredSessions = filtered;

    // Update session count badge
    if (dom.sessionCount) {
      dom.sessionCount.textContent = filtered.length + ' sessions';
    }

    renderSessionList();
  }

  function updateProjectFilterUi() {
    if (!dom.clearProjectFilterBtn) return;
    var active = state.projectFilter && state.projectFilter.projectId;
    dom.clearProjectFilterBtn.classList.toggle('hidden', !active);
    if (active) {
      dom.clearProjectFilterBtn.title = 'Clear project filter: ' + state.projectFilter.projectId;
    } else {
      dom.clearProjectFilterBtn.title = 'Clear project filter';
    }
  }

  function showProjectSessions(projectId, source) {
    state.projectFilter = projectId ? { projectId: projectId, source: source || null } : null;
    updateProjectFilterUi();
    applyFilters();
    showView('welcome');
  }

  function clearProjectFilter() {
    state.projectFilter = null;
    updateProjectFilterUi();
    applyFilters();
  }

  // =========================================================================
  // Session list rendering
  // =========================================================================

  function renderSessionList() {
    if (!dom.sessionList) return;
    dom.sessionList.innerHTML = '';

    var sessions = state.filteredSessions;
    if (!sessions || sessions.length === 0) {
      dom.sessionList.innerHTML = '<div class="empty-state">No sessions found.</div>';
      return;
    }

    if (state.listViewMode === 'grouped' && !state.batchMode) {
      renderGroupedSessionList(sessions);
    } else {
      for (var i = 0; i < sessions.length; i++) {
        var card = createSessionCard(sessions[i]);
        dom.sessionList.appendChild(card);
      }
    }
  }

  // === Grouped view: group sessions by provider then project directory ===
  function renderGroupedSessionList(sessions) {
    var groups = groupSessionsByProviderAndDirectory(sessions);
    var fragment = document.createDocumentFragment();

    for (var g = 0; g < groups.length; g++) {
      var providerGroup = groups[g];
      var providerId = providerGroup.providerId;
      var providerExpanded = isProviderGroupExpanded(providerId);
      var providerLabel = SOURCE_LABELS[providerId] || providerId;

      var providerEl = document.createElement('div');
      providerEl.className = 'session-group provider-group' + (providerExpanded ? ' expanded' : ' collapsed');

      var providerHeader = document.createElement('div');
      providerHeader.className = 'session-group-header';
      providerHeader.innerHTML =
        '<span class="group-arrow' + (providerExpanded ? '' : ' collapsed') + '">&#9660;</span>' +
        '<span class="group-icon ' + escapeHtml(providerId) + '"></span>' +
        '<span class="group-label">' + escapeHtml(providerLabel) + '</span>' +
        '<span class="group-count badge">' + providerGroup.sessions.length + '</span>';
      (function (pid) {
        providerHeader.addEventListener('click', function () { toggleProviderGroup(pid); });
      })(providerId);
      providerEl.appendChild(providerHeader);

      if (providerExpanded) {
        var dirContainer = document.createElement('div');
        dirContainer.className = 'group-children';
        for (var d = 0; d < providerGroup.directories.length; d++) {
          var dirGroup = providerGroup.directories[d];
          var dirKey = dirGroup.key;
          var dirExpanded = isDirectoryGroupExpanded(dirKey);
          var dirLabel = dirGroup.label;

          var dirEl = document.createElement('div');
          dirEl.className = 'session-group directory-group' + (dirExpanded ? ' expanded' : ' collapsed');

          var dirHeader = document.createElement('div');
          dirHeader.className = 'session-group-header directory-header';
          dirHeader.innerHTML =
            '<span class="group-arrow' + (dirExpanded ? '' : ' collapsed') + '">&#9660;</span>' +
            '<span class="group-icon">&#128193;</span>' +
            '<span class="group-label" title="' + escapeHtml(dirGroup.projectDir || '') + '">' + escapeHtml(dirLabel) + '</span>' +
            '<span class="group-count badge">' + dirGroup.sessions.length + '</span>';
          (function (dk) {
            dirHeader.addEventListener('click', function () { toggleDirectoryGroup(dk); });
          })(dirKey);
          dirEl.appendChild(dirHeader);

          if (dirExpanded) {
            var sessionContainer = document.createElement('div');
            sessionContainer.className = 'group-children';
            for (var s = 0; s < dirGroup.sessions.length; s++) {
              sessionContainer.appendChild(createSessionCard(dirGroup.sessions[s]));
            }
            dirEl.appendChild(sessionContainer);
          }
          dirContainer.appendChild(dirEl);
        }
        providerEl.appendChild(dirContainer);
      }
      fragment.appendChild(providerEl);
    }
    dom.sessionList.appendChild(fragment);
  }

  function groupSessionsByProviderAndDirectory(sessions) {
    var providerGroups = [];
    var providerMap = {};
    var dirMaps = {};

    for (var i = 0; i < sessions.length; i++) {
      var session = sessions[i];
      var providerId = session.source || 'claude';
      if (!providerMap[providerId]) {
        providerMap[providerId] = { providerId: providerId, sessions: [], directories: [] };
        dirMaps[providerId] = {};
        providerGroups.push(providerMap[providerId]);
      }
      providerMap[providerId].sessions.push(session);

      var trimmedDir = (session.projectDir || '').trim() || null;
      var dirKey = providerId + ':' + (trimmedDir || '__unknown__');
      if (!dirMaps[providerId][dirKey]) {
        var label = trimmedDir ? (shortProjectPath(trimmedDir) || trimmedDir) : '未知目录';
        dirMaps[providerId][dirKey] = { key: dirKey, projectDir: trimmedDir, label: label, sessions: [] };
        providerMap[providerId].directories.push(dirMaps[providerId][dirKey]);
      }
      dirMaps[providerId][dirKey].sessions.push(session);
    }
    return providerGroups;
  }

  // === Group expansion persistence (localStorage) ===
  var GROUP_EXPANSION_KEY = 'sessionGroupExpansion';
  function readGroupExpansion() {
    try {
      var stored = localStorage.getItem(GROUP_EXPANSION_KEY);
      var parsed = stored ? JSON.parse(stored) : {};
      return {
        providers: new Set(Array.isArray(parsed.providers) ? parsed.providers : []),
        directories: new Set(Array.isArray(parsed.directories) ? parsed.directories : []),
      };
    } catch (e) {
      return { providers: new Set(), directories: new Set() };
    }
  }
  function writeGroupExpansion(providers, directories) {
    try {
      localStorage.setItem(GROUP_EXPANSION_KEY, JSON.stringify({
        providers: Array.from(providers).sort(),
        directories: Array.from(directories).sort(),
      }));
    } catch (e) { /* ignore */ }
  }
  var _groupExpansion = readGroupExpansion();
  function isProviderGroupExpanded(providerId) { return _groupExpansion.providers.has(providerId); }
  function isDirectoryGroupExpanded(dirKey) { return _groupExpansion.directories.has(dirKey); }
  function toggleProviderGroup(providerId) {
    if (_groupExpansion.providers.has(providerId)) _groupExpansion.providers.delete(providerId);
    else _groupExpansion.providers.add(providerId);
    writeGroupExpansion(_groupExpansion.providers, _groupExpansion.directories);
    renderSessionList();
  }
  function toggleDirectoryGroup(dirKey) {
    if (_groupExpansion.directories.has(dirKey)) _groupExpansion.directories.delete(dirKey);
    else _groupExpansion.directories.add(dirKey);
    writeGroupExpansion(_groupExpansion.providers, _groupExpansion.directories);
    renderSessionList();
  }

  function createSessionCard(session) {
    var card = document.createElement('div');
    card.className = 'session-card';
    if (session.wslDistro) card.classList.add('wsl-session');
    if (session.isFavorite) card.classList.add('favorited');
    if (state.selectedSession && state.selectedSession.sessionId === session.sessionId &&
        state.selectedSession.projectId === session.projectId &&
        state.selectedSession.source === session.source) {
      card.classList.add('active');
    }

    var sessionKey = getSessionKey(session);
    var isChecked = state.batchMode && state.selectedSessionKeys.has(sessionKey);
    if (state.batchMode) card.classList.add('selectable');
    if (isChecked) card.classList.add('checked');

    var title = session.title || session.sessionId.slice(0, 8);
    var src = session.source || 'claude';
    var sourceLabel = SOURCE_LABELS[src] || src;
    var projectLabel = session.projectDir ? shortProjectPath(session.projectDir) : session.projectId;
    var timeLabel = formatRelativeTime(session.lastActiveAt || session.createdAt);

    card.innerHTML =
      (state.batchMode ? '<input type="checkbox" class="session-checkbox"' + (isChecked ? ' checked' : '') + '>' : '') +
      '<span class="session-star">' + (session.isFavorite ? '&#9733;' : '&#9734;') + '</span>' +
      '<div class="session-card-body">' +
        '<div class="session-card-top">' +
          (session.wslDistro
            ? '<span class="session-wsl-badge" title="WSL 发行版: ' + escapeHtml(session.wslDistro) + '">WSL · ' + escapeHtml(session.wslDistro) + '</span>'
            : '') +
          '<span class="session-name">' + escapeHtml(title) + '</span>' +
          '<span class="session-source ' + escapeHtml(src) + '">' + escapeHtml(sourceLabel) + '</span>' +
        '</div>' +
        '<div class="session-card-bottom">' +
          '<span class="session-project" title="' + escapeHtml(session.projectDir || session.projectId) + '">' + escapeHtml(projectLabel) + '</span>' +
          '<span class="session-time">' + escapeHtml(timeLabel) + '</span>' +
        '</div>' +
        (session.tags && session.tags.length > 0
          ? '<div class="session-tags">' + session.tags.map(function (t) { return '<span class="tag">' + escapeHtml(t) + '</span>'; }).join('') + '</div>'
          : '') +
      '</div>';

    if (state.batchMode) {
      var checkbox = card.querySelector('.session-checkbox');
      if (checkbox) {
        (function (s, key, cb) {
          checkbox.addEventListener('click', function (e) { e.stopPropagation(); });
          checkbox.addEventListener('change', function () {
            toggleSessionChecked(s, key);
          });
        })(session, sessionKey, checkbox);
      }
      (function (s, key) {
        card.addEventListener('click', function () { toggleSessionChecked(s, key, !state.selectedSessionKeys.has(key)); });
      })(session, sessionKey);
    } else {
      (function (s) {
        card.addEventListener('click', function () { openSession(s); });
      })(session);
    }

    return card;
  }

  function getSessionKey(session) {
    return (session.source || 'claude') + ':' + session.projectId + ':' + session.sessionId;
  }

  // === Batch mode ===
  function toggleBatchMode() {
    state.batchMode = !state.batchMode;
    if (!state.batchMode) {
      state.selectedSessionKeys = new Set();
    }
    updateBatchUI();
    renderSessionList();
  }

  function exitBatchMode() {
    state.batchMode = false;
    state.selectedSessionKeys = new Set();
    updateBatchUI();
    renderSessionList();
  }

  function toggleSessionChecked(session, key, checked) {
    if (checked === undefined) checked = !state.selectedSessionKeys.has(key);
    if (checked) state.selectedSessionKeys.add(key);
    else state.selectedSessionKeys.delete(key);
    updateBatchUI();
    renderSessionList();
  }

  function toggleSelectAllVisible() {
    var allSelected = state.filteredSessions.every(function (s) { return state.selectedSessionKeys.has(getSessionKey(s)); });
    for (var i = 0; i < state.filteredSessions.length; i++) {
      var key = getSessionKey(state.filteredSessions[i]);
      if (allSelected) state.selectedSessionKeys.delete(key);
      else state.selectedSessionKeys.add(key);
    }
    updateBatchUI();
    renderSessionList();
  }

  function updateBatchUI() {
    if (dom.batchToolbar) {
      if (state.batchMode) dom.batchToolbar.classList.remove('hidden');
      else dom.batchToolbar.classList.add('hidden');
    }
    if (dom.batchSelectedCount) {
      dom.batchSelectedCount.textContent = state.selectedSessionKeys.size + ' selected';
    }
    if (dom.batchModeBtn) {
      dom.batchModeBtn.classList.toggle('active', state.batchMode);
    }
  }

  async function batchDelete() {
    if (state.selectedSessionKeys.size === 0) {
      showToast('No sessions selected');
      return;
    }
    if (!confirm('Delete ' + state.selectedSessionKeys.size + ' selected session(s)? They will be hidden from all lists.')) {
      return;
    }

    var items = [];
    var keyToSession = {};
    for (var i = 0; i < state.allSessions.length; i++) {
      var s = state.allSessions[i];
      var key = getSessionKey(s);
      if (state.selectedSessionKeys.has(key)) {
        items.push({ projectId: s.projectId, sessionId: s.sessionId });
        keyToSession[key] = s;
      }
    }

    try {
      var result = await api('/api/sessions/batch-meta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: items, patch: { isDeleted: true } }),
      });
      var successCount = result.successCount || 0;
      var failCount = result.failCount || 0;
      showToast('Deleted ' + successCount + ' session(s)' + (failCount ? ' (' + failCount + ' failed)' : ''));

      // Remove successfully deleted from local list
      var deletedKeys = new Set();
      if (result.results) {
        for (var j = 0; j < result.results.length; j++) {
          if (result.results[j].success) {
            deletedKeys.add(result.results[j].projectId + ':' + result.results[j].sessionId);
          }
        }
      }
      state.allSessions = state.allSessions.filter(function (s) {
        return !deletedKeys.has(s.projectId + ':' + s.sessionId);
      });
      state.selectedSessionKeys = new Set();
      exitBatchMode();
      applyFilters();
    } catch (err) {
      console.error('Batch delete failed:', err);
      showToast('Batch delete failed: ' + err.message);
    }
  }

  // === Grouped view toggle ===
  function toggleListViewMode() {
    state.listViewMode = state.listViewMode === 'flat' ? 'grouped' : 'flat';
    localStorage.setItem('sessionListViewMode', state.listViewMode);
    if (dom.groupToggleBtn) dom.groupToggleBtn.classList.toggle('active', state.listViewMode === 'grouped');
    renderSessionList();
  }

  function shortProjectPath(projectDir) {
    if (!projectDir) return '';
    var parts = projectDir.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : projectDir;
  }

  // =========================================================================
  // Open a session (chat view) in the right panel
  // =========================================================================

  async function openSession(session) {
    state.selectedSession = session;

    // Navigate via router
    if (!window.App._routerDriven && window.Router && window.Router.navigate) {
      window.Router.navigate(
        '#/session/' + encodeURIComponent(session.source) +
        '/' + encodeURIComponent(session.projectId) +
        '/' + encodeURIComponent(session.sessionId)
      );
    }

    // Re-render list to apply active highlight
    renderSessionList();

    try {
      var data = await api(
        '/api/projects/' + encodeURIComponent(session.projectId) +
        '/sessions/' + encodeURIComponent(session.sessionId)
      );

      state.currentMessages = data.messages || [];
      state.currentSessionMeta = {
        customName: data.customName,
        tags: data.tags || [],
        isFavorite: data.isFavorite || false,
        totalMessages: data.totalMessages,
        page: data.page,
        totalPages: data.totalPages,
      };

      setupChatHeader(session, data);

      if (window.DiffView && window.DiffView.setFileChanges) {
        window.DiffView.setFileChanges(data.fileChanges || []);
      }

      if (window.ChatView) {
        if (data.source === 'codex' && window.ChatView.renderCodex) {
          window.ChatView.renderCodex(data);
        } else if (data.source === 'opencode' && window.ChatView.renderOpenCode) {
          window.ChatView.renderOpenCode(data);
        } else if (window.ChatView.render) {
          window.ChatView.render(state.currentMessages, {
            page: data.page,
            totalPages: data.totalPages,
            totalMessages: data.totalMessages,
            searchKeyword: state.activeSearchKeyword
          });
        }
        state.activeSearchKeyword = null;
      } else if (dom.messagesContainer) {
        dom.messagesContainer.innerHTML = '';
        renderMessagesFallback(state.currentMessages);
      }

      showView('chat');

      if (dom.chatMessages) {
        dom.chatMessages.scrollTop = dom.chatMessages.scrollHeight;
      }
    } catch (err) {
      console.error('Failed to open session:', err);
      showToast('Failed to load conversation');
    }
  }

  function renderMessagesFallback(messages) {
    if (!dom.messagesContainer) return;
    dom.messagesContainer.innerHTML = '';
    for (var i = 0; i < messages.length; i++) {
      var msg = messages[i];
      var el = document.createElement('div');
      el.className = 'message ' + (msg.type === 'user' ? 'user-msg' : 'assistant-msg');
      var headerHtml = '<div class="message-header">' +
        '<span class="message-role ' + escapeHtml(msg.type) + '">' +
        (msg.type === 'user' ? 'User' : (msg.model || 'Claude')) + '</span>' +
        '<span class="message-time">' + (msg.timestamp ? formatTime(msg.timestamp) : '') + '</span>' +
        '</div>';
      var bodyHtml = '<div class="message-body">';
      if (msg.type === 'user') {
        bodyHtml += renderMarkdown(msg.text || '');
      } else if (msg.blocks && msg.blocks.length > 0) {
        for (var j = 0; j < msg.blocks.length; j++) {
          var block = msg.blocks[j];
          if (block.type === 'text' && block.text) {
            bodyHtml += renderMarkdown(block.text);
          } else if (block.type === 'tool_use') {
            bodyHtml += '<div class="tool-block"><strong>Tool: ' + escapeHtml(block.name || 'unknown') + '</strong></div>';
          }
        }
      }
      bodyHtml += '</div>';
      el.innerHTML = headerHtml + bodyHtml;
      dom.messagesContainer.appendChild(el);
    }
  }

  function renderMarkdown(text) {
    if (typeof marked !== 'undefined' && marked.parse) {
      return marked.parse(text);
    }
    return '<p>' + escapeHtml(text) + '</p>';
  }

  function setupChatHeader(session, data) {
    var title = smartTitle({
      displayName: session.title || data.customName || 'Untitled',
      customName: data.customName,
      firstPrompt: session.firstPrompt || '',
    });

    if (dom.chatTitle) {
      dom.chatTitle.textContent = title;
    }

    if (dom.chatMeta) {
      var parts = [];
      if (session.lastActiveAt) parts.push(formatDate(session.lastActiveAt));
      if (data.totalMessages) parts.push(data.totalMessages + ' messages');
      if (session.source) parts.push(SOURCE_LABELS[session.source] || session.source);
      dom.chatMeta.textContent = parts.join(' | ');
    }

    if (dom.chatTokenUsage) {
      var usage = data.usageTotals || null;
      var inputTokens = usageValue(usage, 'input');
      var outputTokens = usageValue(usage, 'output');
      var cacheReadTokens = usageValue(usage, 'cacheRead');
      var cacheWriteTokens = usageValue(usage, 'cacheWrite');
      var credits = usageValue(data, 'credits');
      if (usage || credits > 0) {
        dom.chatTokenUsage.innerHTML =
          tokenUsageItem('Input', inputTokens) +
          tokenUsageItem('Output', outputTokens) +
          tokenUsageItem('Cache read', cacheReadTokens) +
          tokenUsageItem('Cache write', cacheWriteTokens) +
          (credits > 0 ? tokenUsageItem('Credits', credits, formatCredits) : '');
        dom.chatTokenUsage.title = 'Tokens used in this session';
      } else {
        dom.chatTokenUsage.innerHTML = '';
        dom.chatTokenUsage.removeAttribute('title');
      }
    }

    if (dom.chatTags) {
      var tags = data.tags || [];
      if (tags.length > 0) {
        var tagsHtml = '';
        for (var i = 0; i < tags.length; i++) {
          tagsHtml += '<span class="tag">' + escapeHtml(tags[i]) + '</span>';
        }
        dom.chatTags.innerHTML = tagsHtml;
      } else {
        dom.chatTags.innerHTML = '';
      }
    }

    if (dom.resumeBtn) {
      dom.resumeBtn.innerHTML = '&#9654; Resume';
      dom.resumeBtn.title = '在终端中恢复此会话';
    }

    updateFavoriteButton(data.isFavorite);
  }

  // =========================================================================
  // Resume / copy command
  // =========================================================================

  async function resumeSession() {
    if (!state.selectedSession) {
      showToast('No active session', 'error');
      return;
    }
    try {
      await api('/api/open-terminal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: state.selectedSession.projectId,
          sessionId: state.selectedSession.sessionId,
        }),
      });
      showToast('Terminal opened');
    } catch (err) {
      showToast('Failed: ' + err.message, 'error');
    }
  }

  async function copyResumeCommand() {
    if (!state.selectedSession) {
      showToast('No active session', 'error');
      return;
    }
    try {
      var data = await api('/api/resume-command?projectId=' + encodeURIComponent(state.selectedSession.projectId) + '&sessionId=' + encodeURIComponent(state.selectedSession.sessionId));
      if (data && data.command) {
        await navigator.clipboard.writeText(data.command);
        showToast('Command copied: ' + data.command);
      }
    } catch (err) {
      showToast('Failed: ' + err.message, 'error');
    }
  }

  function updateFavoriteButton(isFavorite) {
    if (!dom.favoriteBtn) return;
    if (isFavorite) {
      dom.favoriteBtn.innerHTML = '&#9733;';
      dom.favoriteBtn.classList.add('favorited');
    } else {
      dom.favoriteBtn.innerHTML = '&#9734;';
      dom.favoriteBtn.classList.remove('favorited');
    }
  }

  // =========================================================================
  // Navigation helpers
  // =========================================================================

  function goHome() {
    state.selectedSession = null;
    state.currentMessages = [];
    state.currentSessionMeta = {};
    resetPromptsOnly();
    showView('welcome');
    if (window.Router) window.Router.navigate('#/');
    document.querySelectorAll('.nav-btn').forEach(function (btn) { btn.classList.remove('active'); });
  }

  function goBackToSessions() {
    resetPromptsOnly();
    state.currentMessages = [];
    state.currentSessionMeta = {};
    // Keep selectedSession so user returns to the same chat; just switch view
    showView('welcome');
    if (window.Router) window.Router.navigate('#/');
  }

  // =========================================================================
  // Prompts-only toggle (session level)
  // =========================================================================

  var _promptsOnlyActive = false;

  function togglePromptsOnly() {
    _promptsOnlyActive = !_promptsOnlyActive;
    var chatView = document.getElementById('chatView');
    var btn = document.getElementById('sessionPromptsBtn');
    var bar = document.getElementById('promptsOnlyBar');

    if (!chatView) return;

    if (_promptsOnlyActive) {
      chatView.classList.add('prompts-only');
      if (btn) btn.classList.add('active');
      if (bar) bar.classList.remove('hidden');
    } else {
      chatView.classList.remove('prompts-only');
      if (btn) btn.classList.remove('active');
      if (bar) bar.classList.add('hidden');
    }

    var searchBar = document.getElementById('chatSearchBar');
    var searchInput = document.getElementById('chatSearchInput');
    if (searchBar && !searchBar.classList.contains('hidden') && searchInput && searchInput.value.trim()) {
      if (window.ChatView && window.ChatView.refreshSearch) {
        window.ChatView.refreshSearch();
      }
    }
  }

  function resetPromptsOnly() {
    _promptsOnlyActive = false;
    var chatView = document.getElementById('chatView');
    var btn = document.getElementById('sessionPromptsBtn');
    var bar = document.getElementById('promptsOnlyBar');
    if (chatView) chatView.classList.remove('prompts-only');
    if (btn) btn.classList.remove('active');
    if (bar) bar.classList.add('hidden');
  }

  // =========================================================================
  // Hide tool-only messages toggle
  // =========================================================================

  var _hideToolOnly = localStorage.getItem('hideToolOnly') !== 'false';

  function initHideToolOnly() {
    var chatView = document.getElementById('chatView');
    var btn = dom.hideToolOnlyBtn;
    if (!chatView) return;

    if (_hideToolOnly) {
      chatView.classList.add('hide-tool-only');
      if (btn) btn.classList.add('active');
    } else {
      chatView.classList.remove('hide-tool-only');
      if (btn) btn.classList.remove('active');
    }
  }

  function toggleHideToolOnly() {
    _hideToolOnly = !_hideToolOnly;
    localStorage.setItem('hideToolOnly', _hideToolOnly ? 'true' : 'false');
    var chatView = document.getElementById('chatView');
    var btn = dom.hideToolOnlyBtn;
    if (!chatView) return;

    if (_hideToolOnly) {
      chatView.classList.add('hide-tool-only');
      if (btn) btn.classList.add('active');
    } else {
      chatView.classList.remove('hide-tool-only');
      if (btn) btn.classList.remove('active');
    }
  }

  async function refreshCurrentSession() {
    if (state.selectedSession) {
      await openSession(state.selectedSession);
    }
  }

  // =========================================================================
  // Data refresh (visibility-based + manual)
  // =========================================================================

  async function refreshCurrentView() {
    if (state.selectedSession) {
      await openSession(state.selectedSession);
    } else {
      await loadAllSessions();
    }
  }

  var _lastRefreshTime = 0;
  var REFRESH_THROTTLE_MS = 5000;

  function setupVisibilityRefresh() {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        var now = Date.now();
        if (now - _lastRefreshTime >= REFRESH_THROTTLE_MS) {
          _lastRefreshTime = now;
          refreshCurrentView();
        }
      }
    });
  }

  // =========================================================================
  // Event binding
  // =========================================================================

  function bindEvents() {
    // Home link
    if (dom.homeBtn) dom.homeBtn.addEventListener('click', goHome);

    // Rename button
    if (dom.renameBtn) {
      dom.renameBtn.addEventListener('click', function () {
        if (window.Features && window.Features.openRenameModal) {
          window.Features.openRenameModal();
        }
      });
    }

    // Tag button
    if (dom.tagBtn) {
      dom.tagBtn.addEventListener('click', function () {
        if (window.Features && window.Features.openTagModal) {
          window.Features.openTagModal();
        }
      });
    }

    // Export button
    if (dom.exportBtn) {
      dom.exportBtn.addEventListener('click', function () {
        if (window.Features && window.Features.openExportModal) {
          window.Features.openExportModal();
        }
      });
    }

    // Favorite button
    if (dom.favoriteBtn) {
      dom.favoriteBtn.addEventListener('click', function () {
        if (window.Features && window.Features.toggleFavorite) {
          window.Features.toggleFavorite();
        }
      });
    }

    // Resume button
    if (dom.resumeBtn) {
      dom.resumeBtn.addEventListener('click', resumeSession);
    }

    // Copy command button
    if (dom.copyCommandBtn) {
      dom.copyCommandBtn.addEventListener('click', copyResumeCommand);
    }

    // Global search button
    if (dom.globalSearchBtn) {
      dom.globalSearchBtn.addEventListener('click', function () {
        if (window.Search && window.Search.open) {
          window.Search.open();
        }
      });
    }

    // Prompts library button
    if (dom.promptsBtn) {
      dom.promptsBtn.addEventListener('click', function () {
        var promptsView = document.getElementById('promptsView');
        if (promptsView && promptsView.classList.contains('active')) {
          showView('welcome');
          if (window.Router) window.Router.navigate('#/');
          dom.promptsBtn.classList.remove('active');
        } else if (window.Prompts && window.Prompts.activate) {
          window.Prompts.activate();
          if (window.Router) window.Router.navigate('#/prompts');
        }
      });
    }

    if (dom.sessionPromptsBtn) {
      dom.sessionPromptsBtn.addEventListener('click', togglePromptsOnly);
    }
    if (dom.hideToolOnlyBtn) {
      dom.hideToolOnlyBtn.addEventListener('click', toggleHideToolOnly);
    }
    var promptsOnlyDismiss = document.getElementById('promptsOnlyDismiss');
    if (promptsOnlyDismiss) {
      promptsOnlyDismiss.addEventListener('click', togglePromptsOnly);
    }

    // Stats button
    if (dom.statsBtn) {
      dom.statsBtn.addEventListener('click', function () {
        if (window.Stats && window.Stats.show) {
          window.Stats.show();
        } else {
          showView('stats');
        }
      });
    }

    // Timeline button
    if (dom.timelineBtn) {
      dom.timelineBtn.addEventListener('click', function () {
        if (window.Timeline && window.Timeline.show) {
          window.Timeline.show();
        } else {
          showView('timeline');
        }
      });
    }

    // Refresh buttons
    if (dom.refreshSessionsBtn) {
      dom.refreshSessionsBtn.addEventListener('click', function () {
        showToast('Refreshing...');
        loadAllSessions();
      });
    }
    if (dom.refreshChatBtn) {
      dom.refreshChatBtn.addEventListener('click', function () {
        if (state.selectedSession) {
          showToast('Refreshing...');
          openSession(state.selectedSession);
        }
      });
    }

    // Theme toggle
    if (dom.themeToggleBtn) {
      dom.themeToggleBtn.addEventListener('click', toggleTheme);
    }

    // Batch mode toggle
    if (dom.batchModeBtn) {
      dom.batchModeBtn.addEventListener('click', toggleBatchMode);
    }
    if (dom.batchExitBtn) {
      dom.batchExitBtn.addEventListener('click', exitBatchMode);
    }
    if (dom.batchSelectAllBtn) {
      dom.batchSelectAllBtn.addEventListener('click', toggleSelectAllVisible);
    }
    if (dom.batchDeleteBtn) {
      dom.batchDeleteBtn.addEventListener('click', batchDelete);
    }

    // Grouped view toggle
    if (dom.groupToggleBtn) {
      dom.groupToggleBtn.addEventListener('click', toggleListViewMode);
    }

    // Source filter change
    if (dom.sourceFilter) {
      dom.sourceFilter.addEventListener('change', applyFilters);
    }
    if (dom.clearProjectFilterBtn) {
      dom.clearProjectFilterBtn.addEventListener('click', clearProjectFilter);
    }

    // Session search input
    if (dom.sessionSearchInput) {
      dom.sessionSearchInput.addEventListener('input', applyFilters);
    }
  }

  // =========================================================================
  // Theme toggle (dark/light)
  // =========================================================================

  function initTheme() {
    var saved = localStorage.getItem('theme') || 'dark';
    applyTheme(saved);
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    if (dom.themeToggleBtn) {
      dom.themeToggleBtn.innerHTML = theme === 'dark' ? '&#9788;' : '&#9790;';
    }
  }

  function toggleTheme() {
    var current = document.documentElement.dataset.theme || 'dark';
    var next = current === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    localStorage.setItem('theme', next);
    if (window.Stats && typeof window.Stats.redrawChart === 'function') {
      window.Stats.redrawChart();
    }
  }

  // =========================================================================
  // Sidebar splitter (drag to resize session panel)
  // =========================================================================

  function initSplitter() {
    var splitter = document.getElementById('splitter');
    var panel = document.getElementById('sessionPanel');
    if (!splitter || !panel) return;

    var startX, startWidth;

    splitter.addEventListener('mousedown', function (e) {
      e.preventDefault();
      startX = e.clientX;
      startWidth = panel.offsetWidth;
      splitter.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      function onMouseMove(e) {
        var newWidth = startWidth + (e.clientX - startX);
        if (newWidth < 240) newWidth = 240;
        if (newWidth > 500) newWidth = 500;
        panel.style.width = newWidth + 'px';
      }

      function onMouseUp() {
        splitter.classList.remove('dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        localStorage.setItem('sessionPanelWidth', panel.offsetWidth);
      }

      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    // Restore saved width
    var saved = localStorage.getItem('sessionPanelWidth');
    if (saved) {
      var w = parseInt(saved, 10);
      if (w >= 240 && w <= 500) {
        panel.style.width = w + 'px';
      }
    }
  }

  // =========================================================================
  // Initialization
  // =========================================================================

  async function init() {
    cacheDom();
    initTheme();
    bindEvents();

    // Initialize sub-modules
    if (window.ChatView && window.ChatView.init) window.ChatView.init();
    if (window.Stats && window.Stats.init) window.Stats.init();
    if (window.Search && window.Search.init) window.Search.init();
    if (window.Features && window.Features.init) window.Features.init();
    if (window.DiffView && window.DiffView.init) window.DiffView.init();
    if (window.Timeline && window.Timeline.init) window.Timeline.init();
    if (window.Prompts && window.Prompts.init) window.Prompts.init();

    setupVisibilityRefresh();
    initSplitter();
    initHideToolOnly();

    // Initialize button active states
    if (dom.groupToggleBtn) dom.groupToggleBtn.classList.toggle('active', state.listViewMode === 'grouped');
    updateBatchUI();
    updateProjectFilterUi();

    // Load unified session list
    await loadAllSessions();

    // Initialize router
    if (window.Router && window.Router.init) {
      window.Router.init();
    } else {
      showView('welcome');
    }
  }

  // =========================================================================
  // Expose window.App
  // =========================================================================

  window.App = {
    _routerDriven: false,
    state: state,
    api: api,
    showView: showView,
    showToast: showToast,
    loadAllSessions: loadAllSessions,
    openSession: openSession,
    goBackToSessions: goBackToSessions,
    refreshCurrentSession: refreshCurrentSession,
    escapeHtml: escapeHtml,
    formatDate: formatDate,
    formatTime: formatTime,
    updateFavoriteButton: updateFavoriteButton,
    toggleTheme: toggleTheme,
    showProjectSessions: showProjectSessions,
  };

  // =========================================================================
  // Boot
  // =========================================================================

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
