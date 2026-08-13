#!/usr/bin/env node

/**
 * Inkstone - Command Line Interface
 *
 * Usage:
 *   inkstone start   Start the server (background)
 *   inkstone stop    Stop the running server
 *   inkstone status  Check if server is running
 *   inkstone open    Start and open in browser
 *   inkstone update  Check for updates and self-upgrade (npm global installs)
 *   inkstone         Start in foreground (default)
 */

'use strict';

var fs = require('fs');
var path = require('path');
var os = require('os');
var childProcess = require('child_process');

var PID_FILE = path.join(os.tmpdir(), 'inkstone.pid');
var DEFAULT_PORT = process.env.PORT || 3456;
var SERVER_SCRIPT = path.join(__dirname, '..', 'server.js');
var UPDATE_PACKAGE = '@banlan/inkstone';

var command = process.argv[2] || 'foreground';

// Parse --port flag
var portIdx = process.argv.indexOf('--port');
if (portIdx !== -1 && process.argv[portIdx + 1]) {
  DEFAULT_PORT = parseInt(process.argv[portIdx + 1], 10);
}

switch (command) {
  case 'start':
    startBackground();
    break;
  case 'stop':
    stop();
    break;
  case 'status':
    status();
    break;
  case 'open':
    startBackground(function () {
      openBrowser('http://localhost:' + DEFAULT_PORT);
    });
    break;
  case 'update':
    update();
    break;
  case 'foreground':
  case 'serve':
    startForeground();
    break;
  case '--help':
  case '-h':
  case 'help':
    printHelp();
    break;
  case '--version':
  case '-v':
    printVersion();
    break;
  default:
    console.error('Unknown command: ' + command);
    printHelp();
    process.exit(1);
}

function startForeground() {
  process.env.PORT = DEFAULT_PORT;
  require(SERVER_SCRIPT);
}

function startBackground(callback) {
  // Check if already running
  var pid = readPid();
  if (pid && isProcessRunning(pid)) {
    console.log('Inkstone is already running (PID: ' + pid + ')');
    console.log('  http://localhost:' + DEFAULT_PORT);
    if (callback) callback();
    return;
  }

  var child = childProcess.spawn(process.execPath, [SERVER_SCRIPT], {
    env: Object.assign({}, process.env, { PORT: String(DEFAULT_PORT) }),
    detached: true,
    stdio: 'ignore',
  });

  child.unref();
  fs.writeFileSync(PID_FILE, String(child.pid));

  console.log('Inkstone started (PID: ' + child.pid + ')');
  console.log('  http://localhost:' + DEFAULT_PORT);
  console.log('');
  console.log('Run "inkstone stop" to stop the server.');

  if (callback) {
    setTimeout(callback, 800);
  }
}

function stop() {
  var pid = readPid();
  if (!pid) {
    console.log('Inkstone is not running (no PID file).');
    return;
  }

  if (!isProcessRunning(pid)) {
    console.log('Inkstone is not running (stale PID: ' + pid + ').');
    removePid();
    return;
  }

  try {
    process.kill(pid, 'SIGTERM');
    console.log('Inkstone stopped (PID: ' + pid + ').');
    removePid();
  } catch (e) {
    console.error('Failed to stop process: ' + e.message);
  }
}

function status() {
  var pid = readPid();
  if (pid && isProcessRunning(pid)) {
    console.log('Inkstone is running (PID: ' + pid + ')');
    console.log('  http://localhost:' + DEFAULT_PORT);
  } else {
    console.log('Inkstone is not running.');
    if (pid) removePid();
  }
}

function readPid() {
  try {
    var content = fs.readFileSync(PID_FILE, 'utf-8').trim();
    return parseInt(content, 10) || null;
  } catch (e) {
    return null;
  }
}

function removePid() {
  try { fs.unlinkSync(PID_FILE); } catch (e) { /* ignore */ }
}

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

function openBrowser(url) {
  var cmd;
  switch (process.platform) {
    case 'darwin': cmd = 'open'; break;
    case 'win32': cmd = 'start'; break;
    default: cmd = 'xdg-open';
  }
  childProcess.exec(cmd + ' ' + url);
}

function printVersion() {
  try {
    var pkg = require(path.join(__dirname, '..', 'package.json'));
    console.log('inkstone v' + pkg.version);
  } catch (e) {
    console.log('inkstone (unknown version)');
  }
}


// ---------------------------------------------------------------------------
// Self-update: inkstone update [--check] [<version>]
// 通过 npm 全局安装时支持自升级；便携版 / pkg 打包版提示手动升级。
// ---------------------------------------------------------------------------

function runNpm(args, capture) {
  // Windows 上 npm 是 npm.cmd，需经 shell 解析
  var cmd = process.platform === "win32" ? "npm.cmd" : "npm";
  var opts = { shell: process.platform === "win32" };
  if (capture) {
    opts.encoding = "utf-8";
    opts.stdio = ["ignore", "pipe", "pipe"];
  } else {
    opts.stdio = "inherit";
  }
  try {
    return childProcess.spawnSync(cmd, args, opts);
  } catch (e) {
    return { status: -1, error: e };
  }
}

function getInstalledVersion() {
  try {
    var pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf-8"));
    return pkg.version || null;
  } catch (e) {
    return null;
  }
}

function compareVersions(a, b) {
  var pa = String(a).split(".").map(Number);
  var pb = String(b).split(".").map(Number);
  for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
    var x = pa[i] || 0;
    var y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/**
 * 检测安装方式：
 *  - npm-global: 位于 npm 全局目录的 @banlan/inkstone（支持自升级）
 *  - pkg/portable: pkg 打包版或便携版（不支持自升级）
 *  - unknown: 其他安装方式
 */
function detectInstallKind() {
  var res = runNpm(["root", "-g"], true);
  if (res && res.status === 0 && res.stdout) {
    var globalRoot = res.stdout.trim();
    var globalCli = path.join(globalRoot, "@banlan", "inkstone", "bin", "cli.js");
    if (fs.existsSync(globalCli) && path.resolve(globalCli) === path.resolve(__filename)) {
      return "npm-global";
    }
  }
  if (process.pkg) return "pkg";
  return "unknown";
}

function getLatestVersion() {
  var res = runNpm(["view", UPDATE_PACKAGE, "version"], true);
  if (res && res.status === 0 && res.stdout) {
    return res.stdout.trim() || null;
  }
  return null;
}

function update() {
  var args = process.argv.slice(3);
  var checkOnly = args.indexOf("--check") !== -1 || args.indexOf("-c") !== -1;
  var target = args.filter(function (a) { return a !== "--check" && a !== "-c"; })[0] || "latest";

  var current = getInstalledVersion();
  if (!current) {
    console.error("无法读取当前安装版本。");
    process.exit(1);
  }

  var kind = detectInstallKind();
  if (kind !== "npm-global") {
    console.error("当前安装方式（" + kind + "）不支持自动升级。");
    console.error("请手动执行: npm install -g " + UPDATE_PACKAGE + "@latest");
    process.exit(1);
  }

  console.log("当前版本: v" + current);

  var latest = getLatestVersion();
  if (!latest) {
    console.error("无法获取最新版本（请检查网络或 npm registry 配置）。");
    process.exit(1);
  }
  console.log("最新版本: v" + latest);

  var isLatest = target === "latest" ? compareVersions(latest, current) <= 0 : compareVersions(target, current) <= 0;
  if (isLatest) {
    var effective = target === "latest" ? latest : target;
    console.log("已是最新版本（v" + effective + "），无需升级。");
    return;
  }

  if (checkOnly) {
    console.log("发现新版本 v" + latest + "，运行 \"inkstone update\" 升级。");
    return;
  }

  console.log("正在升级到 " + (target === "latest" ? "v" + latest : "v" + target) + " ...");
  console.log("");

  var spec = target === "latest" ? UPDATE_PACKAGE + "@latest" : UPDATE_PACKAGE + "@" + target;
  var res = runNpm(["install", "-g", spec]);
  if (!res || res.status !== 0) {
    console.error("升级失败（npm install 退出码: " + (res ? res.status : "n/a") + "）。");
    console.error("可手动执行: npm install -g " + UPDATE_PACKAGE + "@latest");
    process.exit(1);
  }

  var installed = getInstalledVersion();
  if (installed && compareVersions(installed, current) > 0) {
    console.log("");
    console.log("升级完成: v" + current + " -> v" + installed);
  } else {
    console.log("");
    console.log("升级完成，请运行 \"inkstone --version\" 确认版本。");
  }

  var pid = readPid();
  if (pid && isProcessRunning(pid)) {
    console.log("");
    console.log("提示: 服务器正在运行（PID: " + pid + "），重启后新版本生效:");
    console.log("  inkstone stop && inkstone start");
  }
}
function printHelp() {
  console.log('');
  console.log('  Inkstone - Browse AI coding assistant conversation history');
  console.log('');
  console.log('  Usage: inkstone [command] [options]');
  console.log('');
  console.log('  Commands:');
  console.log('    start          Start the server in background');
  console.log('    stop           Stop the running server');
  console.log('    status         Check if server is running');
  console.log('    open           Start and open in browser');
  console.log('    update         Check for updates and self-upgrade (--check to check only)');
  console.log('    (no command)   Start in foreground');
  console.log('');
  console.log('  Options:');
  console.log('    --port <num>   Port number (default: 3456)');
  console.log('    --help, -h     Show this help');
  console.log('    --version, -v  Show version');
  console.log('');
}
