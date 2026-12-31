const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const serverPath = path.join(__dirname, '..', 'server.js');
const serverCode = fs.readFileSync(serverPath, 'utf8');
const detailRoute = '/api/projects/:pid/sessions/:sid';

function createFixture(t, dependencies = {}, logger = console) {
  const home = fs.mkdtempSync(path.join(__dirname, '.stats-'));
  const cleanup = [];
  t.after(() => {
    for (const close of cleanup) close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const routes = new Map();
  const app = { get: (route, handler) => routes.set(route, handler), post() {}, put() {}, use() {}, listen() {} };
  const express = Object.assign(() => app, { json() {}, static() {} });
  vm.runInNewContext(serverCode, {
    __dirname: path.dirname(serverPath),
    Buffer,
    console: logger,
    setTimeout() { return {}; },
    clearTimeout() {},
    process: { platform: 'linux', env: {}, on() {} },
    require(name) {
      if (name === 'express') return express;
      if (name === 'os') return { homedir: () => home };
      if (name === 'adm-zip') return {};
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      return require(name);
    },
  }, { filename: serverPath });

  return {
    home,
    onCleanup: close => cleanup.push(close),
    write(relativePath, content) {
      const filePath = path.join(home, relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
      return filePath;
    },
    request(route, { params = {}, query = {} } = {}) {
      let status = 200;
      let body;
      routes.get(route)({ params, query }, {
        status(code) { status = code; return this; },
        json(data) { body = JSON.parse(JSON.stringify(data)); },
      });
      assert.equal(status, 200, JSON.stringify(body));
      return body;
    },
  };
}

const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
const nextDay = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const outsideWindow = new Date(Date.now() - 40 * 86400000).toISOString();

function tokenCount(timestamp, info) {
  return { type: 'event_msg', timestamp, payload: { type: 'token_count', info } };
}

function codexSession(fixture, id, cwd, events, { archive = false, source = 'cli' } = {}) {
  const meta = { type: 'session_meta', payload: { id, cwd, source } };
  const dir = archive ? 'archived_sessions' : 'sessions';
  const lines = [meta, ...events].map(event => typeof event === 'string' ? event : JSON.stringify(event));
  fixture.write(`.codex/${dir}/${id}.jsonl`, lines.join('\n'));
}

const modernMessages = [
  { type: 'response_item', payload: { type: 'message', role: 'user' } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant' } },
];
const legacyMessages = [
  { type: 'event_msg', payload: { type: 'user_message' } },
  { type: 'event_msg', payload: { type: 'agent_message' } },
];
const expectedUsage = (input, output, cacheRead, cacheWrite) => ({ input, output, cacheRead, cacheWrite });
const expectedStatsUsage = (input, output, cacheRead, cacheWrite) => ({
  ...expectedUsage(input, output, cacheRead, cacheWrite), cacheCreation: cacheWrite,
});
const expectedStatsUsageWithCredits = (input, output, cacheRead, cacheWrite, credits) => ({
  ...expectedUsage(input, output, cacheRead, cacheWrite), credits,
});

test('Codex uses the final cumulative snapshot and counts the modern message stream once', t => {
  const fixture = createFixture(t);
  const first = { input_tokens: 100, output_tokens: 25, cached_input_tokens: 40 };
  const last = { input_tokens: 160, output_tokens: 40, cached_input_tokens: 70 };
  const events = [
    ...modernMessages,
    ...legacyMessages,
    { type: 'turn_context', payload: { model: 'gpt-first' } },
    tokenCount(outsideWindow, { total_token_usage: first }),
    tokenCount(`${day}T23:59:59Z`, { total_token_usage: first }),
    { type: 'turn_context', payload: { model: 'gpt-last' } },
    tokenCount(`${nextDay}T00:00:01Z`, { total_token_usage: last }),
    tokenCount(`${nextDay}T00:00:10Z`, { total_token_usage: {}, last_token_usage: first }),
    tokenCount(`${nextDay}T00:00:20Z`, { last_token_usage: first }),
    'invalid json',
    'null',
  ];
  codexSession(fixture, 'main', '/project/main', events);
  codexSession(fixture, 'main', '/project/main', events, { archive: true });
  codexSession(fixture, 'subagent', '/project/main', events, { source: { subagent: 'test' } });
  codexSession(fixture, 'deleted', '/project/main', events);
  fixture.write('.codex/sessions/session-meta/deleted.json', '{"isDeleted":true}');

  const pid = 'codex:project-main';
  const stats = fixture.request('/api/stats', { query: { project: pid } });
  const detail = fixture.request(detailRoute, { params: { pid, sid: 'main' }, query: { limit: '1' } });
  assert.equal(stats.totalMessages, 2);
  assert.deepEqual(stats.totalTokens, expectedStatsUsage(160, 40, 70, 0));
  assert.deepEqual(detail.usageTotals, expectedUsage(160, 40, 70, 0));
  assert.equal(detail.totalMessages, 2);
  assert.equal(stats.totalSessions, 1);
  assert.deepEqual(stats.daily, [{ date: nextDay, ...expectedStatsUsageWithCredits(60, 15, 30, 0, 0) }]);
  assert.deepEqual(stats.byModel, [{ model: 'gpt-last', count: 3, ...expectedStatsUsageWithCredits(160, 40, 70, 0, 0) }]);
  assert.deepEqual(stats.byProject, [{
    projectId: pid, projectName: '/project/main', source: 'codex', ...expectedStatsUsageWithCredits(160, 40, 70, 0, 0),
  }]);
  assert.deepEqual(stats.byAgent.codex, { totalSessions: 1, totalMessages: 2, ...expectedStatsUsageWithCredits(160, 40, 70, 0, 0) });
  assert.deepEqual(fixture.request('/api/stats'), stats);
});

test('Codex sums legacy usage including cache aliases when snapshots are absent', t => {
  const fixture = createFixture(t);
  codexSession(fixture, 'legacy', '/project/legacy', [
    ...legacyMessages,
    tokenCount(`${day}T23:59:59Z`, {
      total_token_usage: { input_tokens: null },
      last_token_usage: { input_tokens: '20', output_tokens: 4, cache_read_input_tokens: 5, cache_write_tokens: 7 },
    }),
    tokenCount(`${nextDay}T00:00:01Z`, {
      last_token_usage: { input_tokens: 30, output_tokens: 6, cache_write_input_tokens: 5 },
    }),
  ], { archive: true });

  const pid = 'codex:project-legacy';
  const stats = fixture.request('/api/stats', { query: { project: pid } });
  assert.equal(stats.totalMessages, 2);
  assert.equal(stats.totalSessions, 1);
  assert.deepEqual(stats.totalTokens, expectedStatsUsage(50, 10, 5, 12));
  assert.deepEqual(fixture.request(detailRoute, { params: { pid, sid: 'legacy' } }).usageTotals,
    expectedUsage(50, 10, 5, 12));
  assert.deepEqual(stats.daily, [
    { date: day, ...expectedStatsUsageWithCredits(20, 4, 5, 7, 0) },
    { date: nextDay, ...expectedStatsUsageWithCredits(30, 6, 0, 5, 0) },
  ]);
});

test('Codex cumulative corrections reduce earlier attribution per field', t => {
  const fixture = createFixture(t);
  codexSession(fixture, 'corrected', '/project/corrected', [
    ...modernMessages,
    tokenCount(outsideWindow, { total_token_usage: { input_tokens: 100, output_tokens: 15, cached_input_tokens: 20 } }),
    tokenCount(`${day}T23:59:59Z`, { total_token_usage: { input_tokens: 160, output_tokens: 18, cached_input_tokens: 30 } }),
    tokenCount(`${nextDay}T00:00:01Z`, { total_token_usage: { input_tokens: 90, output_tokens: 20, cached_input_tokens: 25 } }),
  ]);

  const stats = fixture.request('/api/stats');
  assert.deepEqual(stats.totalTokens, expectedStatsUsage(90, 20, 25, 0));
  assert.deepEqual(stats.daily, [
    { date: day, ...expectedStatsUsageWithCredits(0, 3, 5, 0, 0) },
    { date: nextDay, ...expectedStatsUsageWithCredits(0, 2, 0, 0, 0) },
  ]);
});

function openCodeFixture(t) {
  let Database;
  try {
    Database = require('better-sqlite3');
    const probe = new Database(':memory:');
    probe.close();
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    Database = class extends DatabaseSync {
      constructor(file, options = {}) {
        super(file, { readOnly: options.readonly || false });
      }
    };
  }
  const fixture = createFixture(t, {
    'better-sqlite3': class extends Database {
      constructor(file, options) {
        assert.equal(options.readonly, true);
        super(file, options);
        fixture.onCleanup(() => this.close());
      }
    },
  });
  const database = new Database(fixture.write('.local/share/opencode/opencode.db', ''));
  fixture.onCleanup(() => database.close());
  database.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE INDEX message_session_idx ON message (session_id);
  `);
  return { fixture, database };
}

test('OpenCode contributes session totals and counts to Stats without loading parts', t => {
  const { fixture, database } = openCodeFixture(t);
  database.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT, title TEXT, directory TEXT, model TEXT, tokens_input INTEGER,
      tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER,
      cost REAL, time_created INTEGER, time_updated INTEGER, time_archived INTEGER
    );
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
  `);
  const insertSession = database.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertMessage = database.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
  const model = JSON.stringify({ providerID: 'provider', modelID: 'model-a' });
  const updated = Date.parse(`${nextDay}T00:00:00Z`);
  const created = updated - 1;
  for (const [id, directory, usage, archived] of [
    ['one', '/project/a #1', [120, 15, 55, 8], null],
    ['two', '/project/b', [0, 0, 3, null], null],
    ['gone', '/project/a #1', [500, 500, 500, 500], null],
    ['archive', '/project/a #1', [700, 700, 700, 700], updated],
  ]) {
    const [input, output, cacheRead, cacheWrite] = usage;
    insertSession.run(id, 'global', id, directory, model, input, output, 40, cacheRead, cacheWrite,
      0.25, created, updated, archived);
    insertMessage.run(id + '-message', id, created, '{"role":"assistant","tokens":{"input":999}}');
  }
  insertMessage.run('one-user', 'one', created, '{"role":"user"}');
  fixture.write('.local/share/opencode/storage/session-meta/gone.json', '{"isDeleted":true}');
  codexSession(fixture, 'codex', '/project/codex', [
    ...modernMessages,
    tokenCount(outsideWindow, { total_token_usage: { input_tokens: 2, output_tokens: 3 } }),
  ]);

  const pid = 'opencode:project-a #1';
  const detail = fixture.request(detailRoute, { params: { pid, sid: 'one' } });
  assert.deepEqual(detail.usageTotals, expectedUsage(120, 15, 55, 8));
  assert.equal(detail.totalMessages, 2);
  assert.equal(detail.tokensReasoning, 40);
  assert.equal(detail.cost, 0.25);
  database.exec('DROP TABLE part');

  const stats = fixture.request('/api/stats');
  assert.deepEqual(stats.totalTokens, expectedStatsUsage(122, 18, 58, 8));
  assert.equal(stats.totalSessions, 3);
  assert.equal(stats.totalMessages, 5);
  assert.deepEqual(stats.byAgent.opencode, { totalSessions: 2, totalMessages: 3, ...expectedStatsUsageWithCredits(120, 15, 58, 8, 0) });
  assert.deepEqual(stats.daily, [{ date: nextDay, ...expectedStatsUsageWithCredits(120, 15, 58, 8, 0) }]);
  assert.deepEqual(stats.byModel[0], { model: 'provider/model-a', count: 2, ...expectedStatsUsageWithCredits(120, 15, 58, 8, 0) });
  assert.deepEqual(stats.byProject.find(p => p.projectId === 'opencode:project-b'), {
    projectId: 'opencode:project-b', projectName: '/project/b', source: 'opencode', ...expectedStatsUsageWithCredits(0, 0, 3, 0, 0),
  });
  const project = fixture.request('/api/stats', { query: { project: pid } });
  assert.deepEqual(project.totalTokens, expectedStatsUsage(120, 15, 55, 8));
  assert.equal(project.totalSessions, 1);
  assert.equal(project.totalMessages, 2);
  assert.deepEqual(Object.keys(project.byAgent), ['opencode']);
});

test('OpenCode tolerates older SQLite schemas without usage columns', t => {
  const { fixture, database } = openCodeFixture(t);
  database.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER
    );
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    INSERT INTO session VALUES ('legacy', 'Legacy', '/project/legacy', 1, 2);
    INSERT INTO message VALUES ('legacy-msg', 'legacy', 1, '{"role":"user"}');
  `);

  const pid = 'opencode:project-legacy';
  const detail = fixture.request(detailRoute, { params: { pid, sid: 'legacy' } });
  const stats = fixture.request('/api/stats', { query: { project: pid } });
  assert.deepEqual(detail.usageTotals, expectedUsage(0, 0, 0, 0));
  assert.deepEqual(stats.totalTokens, expectedStatsUsage(0, 0, 0, 0));
  assert.deepEqual(stats.byAgent.opencode, { totalSessions: 1, totalMessages: 1, ...expectedStatsUsageWithCredits(0, 0, 0, 0, 0) });
});

test('Claude, Gemini and Reasonix remain available when OpenCode cannot open its database', t => {
  const errors = [];
  const fixture = createFixture(t, {
    'better-sqlite3': class {
      constructor() { throw new Error('SQLite driver unavailable'); }
    },
  }, { error: (...args) => errors.push(args.join(' ')) });
  fixture.write('.local/share/opencode/opencode.db', '');
  const timestamp = `${day}T12:00:00Z`;
  fixture.write('.claude/projects/project-claude/session.jsonl', [
    { type: 'user', timestamp, cwd: '/project/claude', message: { content: 'Hello' } },
    { type: 'assistant', timestamp, message: { model: 'claude', usage: { input_tokens: '12', cache_creation_input_tokens: 4 } } },
    { type: 'assistant', timestamp, message: { model: 'claude', usage: { input_tokens: 8, output_tokens: 5, cache_read_input_tokens: 6 } } },
  ].map(event => JSON.stringify(event)).join('\n'));
  fixture.write('.gemini/tmp/chat/session-gemini.json', JSON.stringify({
    sessionId: 'gemini', projectHash: 'hash',
    messages: [
      { type: 'user', timestamp },
      { type: 'gemini', timestamp, model: 'gemini', tokens: { input: 7, output: 3, cached: 2 } },
    ],
  }));
  fixture.write('.reasonix/sessions/session.jsonl', JSON.stringify({ role: 'user', content: 'Hello' }));

  const stats = fixture.request('/api/stats');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /SQLite driver unavailable/);
  assert.equal(stats.totalSessions, 3);
  assert.equal(stats.totalMessages, 6);
  assert.deepEqual(stats.totalTokens, expectedStatsUsage(27, 8, 8, 4));
  assert.deepEqual(stats.daily, [{ date: day, ...expectedStatsUsageWithCredits(27, 8, 8, 4, 0) }]);
  assert.deepEqual(stats.byAgent.reasonix, { totalSessions: 1, totalMessages: 1, ...expectedStatsUsageWithCredits(0, 0, 0, 0, 0) });
  assert.deepEqual(stats.byModel[0], { model: 'claude', count: 2, ...expectedStatsUsageWithCredits(20, 5, 6, 4, 0) });
  const detail = fixture.request(detailRoute, { params: { pid: 'project-claude', sid: 'session' } });
  assert.deepEqual(detail.usageTotals, expectedUsage(20, 5, 6, 4));
  const gemini = fixture.request('/api/stats', { query: { project: 'gemini:hash' } });
  assert.deepEqual(gemini.totalTokens, expectedStatsUsage(7, 3, 2, 0));
  assert.deepEqual(Object.keys(gemini.byAgent), ['gemini']);
});

test('PI-Desktop and WorkBuddy retain their usage across Stats and session details', t => {
  const fixture = createFixture(t);
  const timestamp = Date.parse(nextDay + 'T12:00:00Z');
  const content = [{ type: 'text', text: 'Hello' }];

  fixture.write('.pi-desktop/sessions/pidesk-test.jsonl', JSON.stringify({
    type: 'message', role: 'assistant', createdAt: timestamp, blocks: content,
    meta: {
      modelId: 'pi-test-model',
      usage: { inputTokens: 8, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 4 },
    },
  }));
  fixture.write('.workbuddy/projects/example/workbuddy-test.jsonl', JSON.stringify({
    type: 'message', role: 'assistant', timestamp, cwd: '/project/example', content,
    providerData: {
      model: 'workbuddy-test-model',
      usage: { inputTokens: 20, outputTokens: 5, inputTokensDetails: [{ cached_tokens: 6 }] },
      rawUsage: { cache_creation_input_tokens: 7 },
    },
  }));

  const stats = fixture.request('/api/stats');
  assert.deepEqual(stats.totalTokens, expectedStatsUsage(28, 8, 8, 11));
  assert.deepEqual(stats.daily, [{ date: nextDay, ...expectedStatsUsageWithCredits(28, 8, 8, 11, 0) }]);
  for (const [source, usage] of [
    ['pidesk', expectedUsage(8, 3, 2, 4)],
    ['workbuddy', expectedUsage(20, 5, 6, 7)],
  ]) {
    const projects = stats.byProject.filter(project => project.source === source);
    assert.equal(projects.length, 1);
    const [{ projectId, projectName }] = projects;
    assert.deepEqual(projects[0], { projectId, projectName, source, ...usage, credits: 0 });
    assert.deepEqual(stats.byAgent[source], { totalSessions: 1, totalMessages: 1, ...usage, credits: 0 });

    const detail = fixture.request(detailRoute, { params: { pid: projectId, sid: source + '-test' } });
    assert.equal(detail.source, source);
    assert.deepEqual(detail.usageTotals, usage);

    const filtered = fixture.request('/api/stats', { query: { project: projectId } });
    assert.deepEqual(filtered.totalTokens, { ...usage, cacheCreation: usage.cacheWrite });
    assert.deepEqual(Object.keys(filtered.byAgent), [source]);
  }
});

test('WorkBuddy credits sum rawUsage.credit from assistant and function_call steps', t => {
  const fixture = createFixture(t);
  const timestamp = Date.parse(nextDay + 'T12:00:00Z');
  const lines = [
    {
      type: 'message', role: 'assistant', timestamp, cwd: '/project/credits',
      content: [{ type: 'output_text', text: 'Final answer' }],
      providerData: {
        messageId: 'step-1', model: 'deepseek-v4.1-flash',
        usage: { inputTokens: 100, outputTokens: 20, inputTokensDetails: [{ cached_tokens: 10 }] },
        rawUsage: { credit: 1.25, original_credit: 2.5, cache_creation_input_tokens: 4 },
      },
    },
    {
      type: 'function_call', callId: 'call-1', name: 'Bash', arguments: '{}', timestamp, cwd: '/project/credits',
      providerData: {
        messageId: 'step-2', model: 'deepseek-v4.1-flash',
        usage: { inputTokens: 200, outputTokens: 30, inputTokensDetails: [{ cached_tokens: 20 }] },
        rawUsage: { credit: 0.75, original_credit: 1.5, cache_creation_input_tokens: 6 },
      },
    },
    {
      type: 'function_call', callId: 'call-2', name: 'Bash', arguments: '{}', timestamp, cwd: '/project/credits',
      providerData: {
        messageId: 'step-3', model: 'deepseek-v4.1-flash',
        usage: { inputTokens: 300, outputTokens: 40, inputTokensDetails: [{ cached_tokens: 30 }] },
        rawUsage: { original_credit: 9, quota: { model: 'deepseek-v4.1-flash', percent: 75 } },
      },
    },
    {
      type: 'function_call', callId: 'call-3', name: 'Bash', arguments: '{}', timestamp, cwd: '/project/credits',
      providerData: {
        messageId: 'step-4', model: 'kimi-k3.2-flash',
        usage: { inputTokens: 200, outputTokens: 25, inputTokensDetails: [{ cached_tokens: 20 }] },
        rawUsage: { credit: 0.1, original_credit: 1 },
      },
    },
    {
      type: 'function_call', callId: 'call-4', name: 'Bash', arguments: '{}', timestamp, cwd: '/project/credits',
      providerData: {
        messageId: 'step-5', model: 'kimi-k3.2-flash',
        usage: { inputTokens: 200, outputTokens: 25, inputTokensDetails: [{ cached_tokens: 20 }] },
        rawUsage: { credit: 0.2, original_credit: 1 },
      },
    },
  ];
  fixture.write('.workbuddy/projects/credits/credits-test.jsonl', lines.map(line => JSON.stringify(line)).join('\n'));

  const projectId = fixture.request('/api/stats').byProject[0].projectId;
  const stats = fixture.request('/api/stats', { query: { project: projectId } });
  const detail = fixture.request(detailRoute, { params: { pid: projectId, sid: 'credits-test' } });

  assert.equal(stats.totalCredits, 2.3);
  assert.equal(stats.byProject[0].credits, 2.3);
  assert.equal(stats.byAgent.workbuddy.credits, 2.3);
  assert.equal(stats.daily[0].credits, 2.3);
  assert.equal(detail.credits, 2.3);
  assert.deepEqual(
    detail.messages.map(message => message.usage && message.usage.credits || 0),
    [1.25, 0.75, 0, 0.1, 0.2]
  );
  assert.equal(stats.byModel.find(model => model.model === 'deepseek-v4.1-flash').credits, 2);
  assert.equal(stats.byModel.find(model => model.model === 'kimi-k3.2-flash').credits, 0.3);
});
