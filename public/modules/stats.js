/**
 * stats.js - Token usage statistics panel for Inkstone
 *
 * Provides summary cards, a daily token usage bar chart (canvas-based),
 * and breakdown tables by project and model (#5).
 */

window.Stats = (function () {
  // DOM references (resolved lazily on init)
  let statsView;
  let statsBackBtn;
  let statsProjectFilter;
  let statsCards;
  let tokenChart;
  let statsBreakdown;

  const MODEL_PRICING = [
    { regex: /opus/i, in: 15, out: 75 },
    { regex: /sonnet/i, in: 3, out: 15 },
    { regex: /haiku/i, in: 0.25, out: 1.25 },
    { regex: /synthetic/i, in: 0, out: 0 }
  ];
  const DEFAULT_PRICING = { in: 3, out: 15 };
  const MODEL_COLOR_PALETTE = [
    '#ff6b6b',
    '#4dabf7',
    '#ffd43b',
    '#51cf66',
    '#f783ac',
    '#845ef7',
    '#ffa94d',
    '#2ec4b6',
    '#e64980',
    '#94d82d',
    '#339af0',
    '#fcc419',
    '#20c997',
    '#ff922b',
    '#5c7cfa',
    '#66d9e8'
  ];

  let modelChartMode = 'cost'; // 'cost' or 'tokens'
  let cachedByModelData = [];
  const statsProjects = new Map();
  let requestId = 0;

  /**
   * Initialize the stats module: cache DOM elements, bind listeners.
   */
  function init() {
    statsView = document.getElementById('statsView');
    statsBackBtn = document.getElementById('statsBackBtn');
    statsProjectFilter = document.getElementById('statsProjectFilter');
    statsCards = document.getElementById('statsCards');
    tokenChart = document.getElementById('tokenChart');
    statsBreakdown = document.getElementById('statsBreakdown');

    // Back button -> navigate back to previous view
    if (statsBackBtn) {
      statsBackBtn.addEventListener('click', function () {
        var App = window.App;
        if (!App) return;
        // Determine which view to return to based on current state
        if (App.state.selectedSession) {
          App.showView('chat');
          var s = App.state.selectedSession;
          if (window.Router) window.Router.navigate('#/session/' + encodeURIComponent(s.source) + '/' + encodeURIComponent(s.projectId) + '/' + encodeURIComponent(s.sessionId));
        } else {
          App.showView('welcome');
          if (window.Router) window.Router.navigate('#/');
        }
      });
    }

    // Project filter change -> re-fetch stats
    if (statsProjectFilter) {
      statsProjectFilter.addEventListener('change', function () {
        var projectId = statsProjectFilter.value || null;
        show(projectId);
      });
    }
  }

  /**
   * Show the stats view and load data.
   * @param {string|null} projectId - optional project ID to filter
   */
  async function show(projectId) {
    var request = ++requestId;
    // Navigate to stats view
    if (window.App && typeof window.App.showView === 'function') {
      window.App.showView('stats');
    }

    // Update URL
    if (window.Router && window.Router.navigate && !(window.App && window.App._routerDriven)) {
      var statsHash = projectId ? '#/stats/' + encodeURIComponent(projectId) : '#/stats';
      window.Router.navigate(statsHash);
    }

    // Fetch stats from API
    try {
      var url = '/api/stats';
      if (projectId) {
        url += '?project=' + encodeURIComponent(projectId);
      }

      var app = window.App;
      var projectsRequest = app && app.api ? app.api('/api/projects').catch(function (err) {
        console.warn('Failed to load project catalog:', err);
        return [];
      }) : [];
      var statsRequest = app && app.api ? app.api(url) : fetch(url).then(function (res) { return res.json(); });
      var [data, projects] = await Promise.all([statsRequest, projectsRequest]);
      if (request !== requestId) return;
      if (!projectId) statsProjects.clear();
      (data.byProject || []).forEach(function (p) { statsProjects.set(p.projectId, p); });
      populateProjectFilter(projectId, projects || []);
      renderSummaryCards(data);
      renderDailyChart(data.daily || []);
      renderBreakdown(data);
    } catch (err) {
      if (request !== requestId) return;
      console.error('Failed to load stats:', err);
      if (statsCards) {
        statsCards.innerHTML = '<p style="color: var(--text-muted);">Failed to load statistics.</p>';
      }
      renderDailyChart([]);
      renderBreakdown({});
    }
  }

  // -----------------------------------------------------------------------
  // Populate project filter
  // -----------------------------------------------------------------------

  function populateProjectFilter(selectedProjectId, projects) {
    if (!statsProjectFilter) return;

    var catalog = new Map();
    projects.forEach(function (p) {
      var ids = p.ids || [p.id];
      ids.forEach(function (id) {
        if (!id) return;
        catalog.set(id, {
          source: p.source || '',
          name: (p.shortName || p.name || id) + (ids.length > 1 ? ' (' + id + ')' : ''),
        });
      });
    });

    // Stats rows contain the exact IDs used by /api/stats. Keep them as a
    // fallback for projects omitted by a stale or lite project catalog.
    statsProjects.forEach(function (p, id) {
      if (!id || catalog.has(id)) return;
      catalog.set(id, {
        source: p.source || '',
        name: p.projectName || id,
      });
    });

    var sessions = window.App && window.App.state ? window.App.state.allSessions : [];
    (sessions || []).forEach(function (s) {
      if (!s.projectId || catalog.has(s.projectId)) return;
      catalog.set(s.projectId, { source: s.source, name: s.projectDir || s.projectId });
    });
    if (selectedProjectId && !catalog.has(selectedProjectId)) {
      catalog.set(selectedProjectId, { name: selectedProjectId });
    }

    statsProjectFilter.innerHTML = '<option value="">All Projects</option>';

    catalog.forEach(function (p, id) {
      var opt = document.createElement('option');
      opt.value = id;
      var sourceLabel = sourceLabelFor(p.source);
      opt.textContent = sourceLabel ? p.name + ' · ' + sourceLabel : p.name;
      statsProjectFilter.appendChild(opt);
    });

    statsProjectFilter.value = selectedProjectId || '';
  }

  // -----------------------------------------------------------------------
  // Render summary cards
  // -----------------------------------------------------------------------

  function renderSummaryCards(data) {
    if (!statsCards) return;

    var totalTokens = data.totalTokens || {};
    var inputTokens = usageValue(totalTokens, 'input');
    var outputTokens = usageValue(totalTokens, 'output');
    var cacheReadTokens = usageValue(totalTokens, 'cacheRead');
    var cacheWriteTokens = usageValue(totalTokens, 'cacheWrite');
    var totalSessions = data.totalSessions || 0;
    var totalMessages = data.totalMessages || 0;
    var totalCredits = usageValue(data, 'totalCredits');

    statsCards.innerHTML =
      createCard('Total Input Tokens', formatTokenCount(inputTokens)) +
      createCard('Total Output Tokens', formatTokenCount(outputTokens)) +
      createCard('Cache Read Tokens', formatTokenCount(cacheReadTokens)) +
      createCard('Cache Write Tokens', formatTokenCount(cacheWriteTokens)) +
      (totalCredits > 0 ? createCard('Total Credits', formatCredits(totalCredits)) : '') +
      createCard('Total Sessions', formatNumber(totalSessions)) +
      createCard('Total Messages', formatNumber(totalMessages));
  }

  function createCard(label, value) {
    return (
      '<div class="stats-card">' +
        '<div class="stats-card-value">' + value + '</div>' +
        '<div class="stats-card-label">' + escapeHtml(label) + '</div>' +
      '</div>'
    );
  }

  // -----------------------------------------------------------------------
  // Render daily token usage chart on canvas
  // -----------------------------------------------------------------------

  function renderDailyChart(daily) {
    if (!tokenChart) return;

    var canvas = tokenChart;
    var ctx = canvas.getContext('2d');

    // Handle high-DPI displays
    var dpr = window.devicePixelRatio || 1;
    var displayWidth = canvas.clientWidth || 800;
    var displayHeight = canvas.clientHeight || 300;
    canvas.width = displayWidth * dpr;
    canvas.height = displayHeight * dpr;
    ctx.scale(dpr, dpr);

    var width = displayWidth;
    var height = displayHeight;

    // Clear canvas
    ctx.clearRect(0, 0, width, height);

    // Padding
    var padLeft = 70;
    var padRight = 20;
    var padTop = 20;
    var padBottom = 50;

    var chartWidth = width - padLeft - padRight;
    var chartHeight = height - padTop - padBottom;

    // If no data, show message
    if (!daily || daily.length === 0) {
      ctx.fillStyle = '#8b949e';
      ctx.font = '14px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No token usage data available', width / 2, height / 2);
      return;
    }

    // Extract output tokens for each day
    var values = daily.map(function (d) { return d.output || 0; });
    var maxVal = Math.max.apply(null, values);
    if (maxVal === 0) maxVal = 1; // avoid division by zero

    // Round up max for nice Y-axis
    var niceMax = niceRoundUp(maxVal);

    var barCount = daily.length;
    var barGap = Math.max(1, Math.floor(chartWidth / barCount * 0.2));
    var barWidth = Math.max(2, Math.floor((chartWidth - barGap * barCount) / barCount));

    // Draw grid lines (5 horizontal lines)
    ctx.strokeStyle = '#30363d';
    ctx.lineWidth = 0.5;
    ctx.fillStyle = '#8b949e';
    ctx.font = '11px -apple-system, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    var gridLines = 5;
    for (var i = 0; i <= gridLines; i++) {
      var yVal = (niceMax / gridLines) * i;
      var y = padTop + chartHeight - (yVal / niceMax) * chartHeight;

      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(width - padRight, y);
      ctx.stroke();

      // Y-axis label
      ctx.fillText(formatShortNumber(yVal), padLeft - 8, y);
    }

    // Draw bars
    ctx.fillStyle = '#58a6ff';
    for (var j = 0; j < barCount; j++) {
      var val = values[j];
      var barH = (val / niceMax) * chartHeight;
      var x = padLeft + j * (barWidth + barGap) + barGap / 2;
      var y2 = padTop + chartHeight - barH;

      ctx.fillStyle = '#58a6ff';
      ctx.fillRect(x, y2, barWidth, barH);
    }

    // Draw X-axis labels (show every Nth date to avoid crowding)
    ctx.fillStyle = '#8b949e';
    ctx.font = '10px -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    var labelInterval = Math.max(1, Math.ceil(barCount / 6));
    for (var k = 0; k < barCount; k++) {
      if (k % labelInterval === 0 || k === barCount - 1) {
        var xLabel = padLeft + k * (barWidth + barGap) + barGap / 2 + barWidth / 2;
        var dateStr = daily[k].date || '';
        // Show MM/DD format
        var shortDate = dateStr.substring(5); // "2026-03-15" -> "03-15"
        ctx.fillText(shortDate, xLabel, padTop + chartHeight + 8);
      }
    }

    // Draw axes
    ctx.strokeStyle = '#30363d';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padLeft, padTop);
    ctx.lineTo(padLeft, padTop + chartHeight);
    ctx.lineTo(width - padRight, padTop + chartHeight);
    ctx.stroke();
  }

  /**
   * Round up to a "nice" number for the Y-axis scale.
   */
  function niceRoundUp(val) {
    if (val <= 0) return 1;
    var magnitude = Math.pow(10, Math.floor(Math.log10(val)));
    var normalized = val / magnitude;
    var nice;
    if (normalized <= 1) nice = 1;
    else if (normalized <= 2) nice = 2;
    else if (normalized <= 5) nice = 5;
    else nice = 10;
    return nice * magnitude;
  }

  // -----------------------------------------------------------------------
  // Render breakdown tables
  // -----------------------------------------------------------------------

  function renderBreakdown(data) {
    if (!statsBreakdown) return;

    var byProject = data.byProject || [];
    var byModel = data.byModel || [];
    var byAgent = data.byAgent || {};
    var projectHasCredits = byProject.some(function (project) {
      return usageValue(project, 'credits') > 0;
    });
    var agentHasCredits = Object.values(byAgent).some(function (agent) {
      return usageValue(agent, 'credits') > 0;
    });
    var html = '';

    // By Project table
    html += '<div class="breakdown-section project-analytics">';
    html += '<h3>By Project</h3>';
    if (byProject.length === 0) {
      html += '<p class="no-data">No project data</p>';
    } else {
      html += '<table class="breakdown-table">';
      html += '<thead><tr><th>Project</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th>' +
        (projectHasCredits ? '<th>Credits</th>' : '') + '</tr></thead>';
      html += '<tbody>';
      byProject.forEach(function (p) {
        var canNavigate = p.projectId && p.source !== 'gemini' && !p.projectId.startsWith('gemini:');
        var name = escapeHtml(shortenProjectName(p.projectName || p.projectId || ''));
        var source = sourceLabelFor(p.source);
        html +=
          '<tr' + (canNavigate ? ' class="clickable-row" data-project="' + escapeHtml(p.projectId || '') + '" data-source="' + escapeHtml(p.source || '') + '"' : '') + '>' +
            '<td title="' + escapeHtml(p.projectName || '') + '">' +
              (canNavigate ? '<button type="button" class="stats-project-link">' + name + '</button>' : name) +
              (source ? '<span class="stats-project-source">' + escapeHtml(source) + '</span>' : '') +
            '</td>' +
            '<td>' + formatTokenCount(usageValue(p, 'input')) + '</td>' +
            '<td>' + formatTokenCount(usageValue(p, 'output')) + '</td>' +
            '<td>' + formatTokenCount(usageValue(p, 'cacheRead')) + '</td>' +
            '<td>' + formatTokenCount(usageValue(p, 'cacheWrite')) + '</td>' +
            (projectHasCredits ? '<td>' + formatCredits(usageValue(p, 'credits')) + '</td>' : '') +
          '</tr>';
      });
      html += '</tbody></table>';
    }
    html += '</div>';

    // Model Analytics
    cachedByModelData = byModel;
    html += '<div class="breakdown-section model-analytics">';
    html += '<div class="model-analytics-header">';
    html += '<h3>Model Analytics</h3>';
    if (byModel.length > 0) {
      html += '<div class="chart-toggle">';
      html += '<button id="btnCostMode" class="toggle-btn ' + (modelChartMode === 'cost' ? 'active' : '') + '">Cost ($)</button>';
      html += '<button id="btnTokensMode" class="toggle-btn ' + (modelChartMode === 'tokens' ? 'active' : '') + '">Tokens</button>';
      html += '</div>';
    }
    html += '</div>';

    if (byModel.length === 0) {
      html += '<p class="no-data">No model data</p>';
    } else {
      html += '<div class="chart-container-donut">';
      html += '<div class="donut-canvas-wrapper">';
      html += '<canvas id="modelPieChart"></canvas>';
      html += '</div>';
      html += '<div id="modelLegend" class="model-legend"></div>';
      html += '</div>';
    }
    html += '</div>';

    // By Agent table
    html += '<div class="breakdown-section agent-analytics">';
    html += '<h3>By Agent</h3>';
    var agentEntries = Object.entries(byAgent);
    if (agentEntries.length === 0) {
      html += '<p class="no-data">No agent data</p>';
    } else {
      html += '<table class="breakdown-table">';
      html += '<thead><tr><th>Agent</th><th>Sessions</th><th>Messages</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th>' +
        (agentHasCredits ? '<th>Credits</th>' : '') + '</tr></thead>';
      html += '<tbody>';
      agentEntries.forEach(function (entry) {
        var source = entry[0];
        var stats = entry[1] || {};
        html += '<tr>' +
          '<td>' + escapeHtml(sourceLabelFor(source) || source) + '</td>' +
          '<td>' + formatNumber(stats.totalSessions || 0) + '</td>' +
          '<td>' + formatNumber(stats.totalMessages || 0) + '</td>' +
          '<td>' + formatTokenCount(usageValue(stats, 'input')) + '</td>' +
          '<td>' + formatTokenCount(usageValue(stats, 'output')) + '</td>' +
          '<td>' + formatTokenCount(usageValue(stats, 'cacheRead')) + '</td>' +
          '<td>' + formatTokenCount(usageValue(stats, 'cacheWrite')) + '</td>' +
          (agentHasCredits ? '<td>' + formatCredits(usageValue(stats, 'credits')) + '</td>' : '') +
        '</tr>';
      });
      html += '</tbody></table>';
    }
    html += '</div>';

    statsBreakdown.innerHTML = html;

    if (byModel.length > 0) {
      drawModelDoughnut();

      var btnCost = document.getElementById('btnCostMode');
      var btnTokens = document.getElementById('btnTokensMode');

      if (btnCost && btnTokens) {
        btnCost.addEventListener('click', function() {
          if (modelChartMode === 'cost') return;
          modelChartMode = 'cost';
          btnCost.classList.add('active');
          btnTokens.classList.remove('active');
          drawModelDoughnut();
        });
        btnTokens.addEventListener('click', function() {
          if (modelChartMode === 'tokens') return;
          modelChartMode = 'tokens';
          btnTokens.classList.add('active');
          btnCost.classList.remove('active');
          drawModelDoughnut();
        });
      }
    }

    // Bind click events to project rows
    var rows = statsBreakdown.querySelectorAll('.clickable-row');
    rows.forEach(function(row) {
      row.addEventListener('click', function() {
        var pId = row.getAttribute('data-project');
        var source = row.getAttribute('data-source');
        if (pId && window.App && typeof window.App.showProjectSessions === 'function') {
          window.App.showProjectSessions(pId, source);
          if (window.Router) window.Router.navigate('#/');
        }
      });
    });
  }

  // Cached slices for hover redraws (avoid recalculating on every hover)
  var cachedSlices = [];
  var cachedTotal = 0;

  /**
   * Build slices data from cachedByModelData and current mode.
   */
  function buildSlices() {
    var slices = [];
    var totalVal = 0;
    var usedColors = new Set();
    cachedByModelData.forEach(function(m) {
      var modelName = m.model || 'unknown';
      var pricing = DEFAULT_PRICING;
      for (var i = 0; i < MODEL_PRICING.length; i++) {
        if (MODEL_PRICING[i].regex.test(modelName)) {
          pricing = MODEL_PRICING[i];
          break;
        }
      }

      var val = 0;
      var labelVal = '';
      if (modelChartMode === 'cost') {
        var costIn = ((m.input || 0) / 1000000) * pricing.in;
        var costOut = ((m.output || 0) / 1000000) * pricing.out;
        val = costIn + costOut;
        labelVal = '$' + val.toFixed(2);
      } else {
        val = (m.input || 0) + (m.output || 0);
        labelVal = formatShortNumber(val) + ' Tkns';
      }

      if (val > 0) {
        slices.push({
          model: modelName,
          val: val,
          labelVal: labelVal,
          color: getModelColor(modelName, usedColors)
        });
        totalVal += val;
      }
    });
    slices.sort(function(a, b) { return b.val - a.val; });
    cachedSlices = slices;
    cachedTotal = totalVal;
  }

  /**
   * Draw the Doughnut Chart on Canvas (only canvas, no DOM rebuild).
   */
  function drawDoughnutCanvas(hoverIndex) {
    var canvas = document.getElementById('modelPieChart');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');

    // Handle HiDPI displays
    var dpr = window.devicePixelRatio || 1;
    var displaySize = 180;
    canvas.width = displaySize * dpr;
    canvas.height = displaySize * dpr;
    ctx.scale(dpr, dpr);

    var cx = displaySize / 2;
    var cy = displaySize / 2;
    var radius = cx - 5;
    var innerRadius = radius * 0.6;

    ctx.clearRect(0, 0, displaySize, displaySize);

    if (cachedTotal === 0) {
      ctx.fillStyle = '#8b949e';
      ctx.font = '14px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No Data', cx, cy);
      return;
    }

    var startAngle = -Math.PI / 2;
    cachedSlices.forEach(function(slice, idx) {
      var sliceAngle = (slice.val / cachedTotal) * 2 * Math.PI;
      var endAngle = startAngle + sliceAngle;
      var isFaded = hoverIndex !== undefined && hoverIndex !== idx;

      ctx.beginPath();
      ctx.arc(cx, cy, radius, startAngle, endAngle);
      ctx.arc(cx, cy, innerRadius, endAngle, startAngle, true);
      ctx.closePath();

      ctx.fillStyle = slice.color;
      ctx.globalAlpha = isFaded ? 0.2 : 1.0;
      ctx.fill();

      var theme = document.documentElement.getAttribute('data-theme');
      ctx.strokeStyle = theme === 'light' ? '#ffffff' : '#0d1117';
      ctx.lineWidth = 2;
      ctx.stroke();

      startAngle = endAngle;
    });

    ctx.globalAlpha = 1.0;
  }

  /**
   * Build legend DOM and bind hover events (called once per data change).
   */
  function buildLegend() {
    var legendContainer = document.getElementById('modelLegend');
    if (!legendContainer) return;

    var html = '';
    cachedSlices.forEach(function(slice, idx) {
      var pct = cachedTotal > 0 ? ((slice.val / cachedTotal) * 100).toFixed(1) + '%' : '0%';
      html += '<div class="legend-item" data-idx="' + idx + '">';
      html += '<div class="legend-color" style="background-color:' + slice.color + ';"></div>';
      html += '<div class="legend-info">';
      html += '<span class="legend-model">' + escapeHtml(slice.model) + '</span>';
      html += '<span class="legend-detail">' + slice.labelVal + ' (' + pct + ')</span>';
      html += '</div></div>';
    });
    legendContainer.innerHTML = html;

    // Bind hover: only update canvas + opacity, no DOM rebuild
    var items = legendContainer.querySelectorAll('.legend-item');
    items.forEach(function(item) {
      item.addEventListener('mouseenter', function() {
        var idx = parseInt(item.getAttribute('data-idx'), 10);
        drawDoughnutCanvas(idx);
        updateLegendHighlight(idx);
      });
      item.addEventListener('mouseleave', function() {
        drawDoughnutCanvas();
        updateLegendHighlight();
      });
    });
  }

  /**
   * Update legend item opacity without rebuilding DOM.
   */
  function updateLegendHighlight(hoverIndex) {
    var legendContainer = document.getElementById('modelLegend');
    if (!legendContainer) return;
    var items = legendContainer.querySelectorAll('.legend-item');
    items.forEach(function(item) {
      var idx = parseInt(item.getAttribute('data-idx'), 10);
      if (hoverIndex !== undefined && hoverIndex !== idx) {
        item.style.opacity = '0.4';
      } else {
        item.style.opacity = '1';
      }
    });
  }

  /**
   * Full redraw: rebuild slices, draw canvas, rebuild legend.
   */
  function drawModelDoughnut() {
    buildSlices();
    drawDoughnutCanvas();
    buildLegend();
  }

  /**
   * Shorten a long project path for display.
   */
  function shortenProjectName(name) {
    if (!name) return '';
    var parts = name.split('/').filter(Boolean);
    if (parts.length > 2) {
      return parts.slice(-2).join('/');
    }
    return name;
  }

  // -----------------------------------------------------------------------
  // Utility helpers
  // -----------------------------------------------------------------------

  function usageValue(usage, field) {
    if (!usage) return 0;
    var value = usage[field];
    if (field === 'cacheWrite' && (value === undefined || value === null)) value = usage.cacheCreation;
    var number = Number(value);
    return isFinite(number) && number > 0 ? number : 0;
  }

  function sourceLabelFor(source) {
    var labels = {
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
    return labels[source] || source || '';
  }

  function escapeHtml(str) {
    if (window.App && typeof window.App.escapeHtml === 'function') {
      return window.App.escapeHtml(str);
    }
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * Format a number with commas: e.g., 1234567 -> "1,234,567"
   */
  function formatNumber(n) {
    if (typeof n !== 'number') return String(n);
    return n.toLocaleString('en-US');
  }

  /**
   * Format token counts, using M for values >= 1,000,000.
   * e.g., 950000 -> "950,000", 1500000 -> "1.5M"
   */
  function formatTokenCount(n) {
    if (typeof n !== 'number') return String(n);
    if (n >= 1000000) {
      var millions = n / 1000000;
      return (millions % 1 === 0 ? millions.toFixed(0) : millions.toFixed(1)) + 'M';
    }
    return formatNumber(n);
  }

  function formatCredits(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '0';
    return formatNumber(Math.round(n * 100) / 100);
  }

  /**
   * Format a number with K/M suffix for chart labels.
   * e.g., 1200 -> "1.2K", 1500000 -> "1.5M"
   */
  function formatShortNumber(n) {
    if (n >= 1000000) {
      var m = n / 1000000;
      return (m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)) + 'M';
    }
    if (n >= 1000) {
      var k = n / 1000;
      return (k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)) + 'K';
    }
    return String(Math.round(n));
  }

  function getModelColor(modelName, usedColors) {
    var baseIndex = Math.abs(hashString(modelName)) % MODEL_COLOR_PALETTE.length;
    for (var i = 0; i < MODEL_COLOR_PALETTE.length; i++) {
      var color = MODEL_COLOR_PALETTE[(baseIndex + i) % MODEL_COLOR_PALETTE.length];
      if (!usedColors.has(color)) {
        usedColors.add(color);
        return color;
      }
    }

    var fallbackHue = Math.abs(hashString(modelName)) % 360;
    var fallbackColor = 'hsl(' + fallbackHue + ', 70%, 58%)';
    usedColors.add(fallbackColor);
    return fallbackColor;
  }

  function hashString(str) {
    var hash = 0;
    var input = String(str || '');
    for (var i = 0; i < input.length; i++) {
      hash = ((hash << 5) - hash) + input.charCodeAt(i);
      hash |= 0;
    }
    return hash;
  }

  return {
    init: init,
    show: show,
    redrawChart: drawDoughnutCanvas,
  };
})();
