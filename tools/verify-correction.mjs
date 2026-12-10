#!/usr/bin/env node
/**
 * tools/verify-correction.mjs
 *
 * “听证答复关闭时间 20:00 → 19:00”更正专题的 Chromium 端到端验收。
 *
 * 场景（严格按题面顺序）：
 *   1. 在 4 Mbps / 120 ms 往返的 Chromium 节流下，先打开旧公告（旧标签页 A、后退标签页 B），
 *      核对旧全文中的 20:00、议项、证据标记与首次调旧稿耗时（≤1.8 s）；
 *   2. 主持人在 Chromium 控制台登录并“接收为待核实更正”，当前入口必须提示等待、
 *      且不显示已确认结论（≤1.2 s 出现等待提示）；
 *   3. 主持人“确认发布”更正（19:00）；
 *   4. 分别从【旧标签】【浏览器后退】【冷会话】三条通道访问当前入口与历史证据入口，
 *      核对两种时刻、同一议项、资料读取范围与切换等待
 *      （当前已确认结论 ≤1.2 s；首次旧稿/证据复原 ≤1.8 s）；
 *   5. API 层双范围断言：当前载荷轻量且不含旧全文/证据标记；证据接口凭键返回完整旧快照；
 *      无键/错键/无令牌均被拒绝。
 *
 * 本脚本自行启动隔离服务（端口 8090-8092，独立 diagnostics/correction-verify.db.json），
 * 不依赖 npm run build:entries（更正入口是零依赖静态页面 + 新 API）。
 *
 * 用法：node tools/verify-correction.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { CORRECTION_AGENDA } from '../server/correction-content.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIAG_DIR = path.join(ROOT, 'diagnostics');
const SHOT_DIR = path.join(DIAG_DIR, 'correction-shots');
const DB_FILE = path.join(DIAG_DIR, 'correction-verify.db.json');
const REPORT_JSON = path.join(DIAG_DIR, 'correction-verify-report.json');
const REPORT_MD = path.join(DIAG_DIR, 'correction-verify-report.md');

const PORTS = {
  official: Number(process.env.VERIFY_PORT_OFFICIAL ?? 8090),
  community: Number(process.env.VERIFY_PORT_COMMUNITY ?? 8091),
  host: Number(process.env.VERIFY_PORT_HOST ?? 8092),
};
const BASE = `http://127.0.0.1:${PORTS.official}`;
const HOST_BASE = `http://127.0.0.1:${PORTS.host}`;
const AGENDA_ID = CORRECTION_AGENDA.id;
const CURRENT_URL = `${BASE}/current?agendaId=${AGENDA_ID}`;
const NOTICE_URL = `${BASE}/notice/${AGENDA_ID}`;
const CONSOLE_URL = `${HOST_BASE}/host/corrections`;
const EVIDENCE_URL = `${BASE}/evidence/${CORRECTION_AGENDA.snapshotId}?k=${CORRECTION_AGENDA.evidenceKey}`;
// 浏览器导航用“证据入口页面”URL；Node 侧范围断言必须打 JSON API。
const EVIDENCE_API_URL = `${BASE}/api/correction/evidence/${CORRECTION_AGENDA.snapshotId}?k=${CORRECTION_AGENDA.evidenceKey}`;

// 4 Mbps = 4_000_000 bit/s → 500_000 B/s；往返延迟 120 ms（CDP latency）。
const THROTTLE = {
  label: '4 Mbps / 120 ms RTT',
  latencyMs: 120,
  downloadThroughputBps: 500_000,
  uploadThroughputBps: 500_000,
};
const BUDGET_CURRENT_MS = 1200;
const BUDGET_OLD_DRAFT_MS = 1800;

const checks = [];
const timings = [];
const pageErrors = [];
let fatal = null;

function check(name, ok, detail = '') {
  const id = String(name).split(/[-–—]/)[0] || 'CHECK';
  const item = { id, name, ok: Boolean(ok), detail: String(detail ?? '') };
  checks.push(item);
  console.log(`  ${item.ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
  return item.ok;
}

function recordTiming(channel, scene, t, budgetMs) {
  const pass = t.metricMs != null && t.metricMs <= budgetMs;
  const row = {
    channel, scene,
    internalMs: t.metricMs, wallMs: t.wallMs, budgetMs, pass,
  };
  timings.push(row);
  return row;
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function waitForHttp(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status === 401 || res.status === 403) return;
    } catch (err) {
      lastErr = err.message;
    }
    if (Date.now() > deadline) throw new Error(`等待服务就绪超时 ${url}：${lastErr}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

function startServer() {
  fs.rmSync(DB_FILE, { force: true });
  const logs = [];
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT_OFFICIAL: String(PORTS.official),
      PORT_COMMUNITY: String(PORTS.community),
      PORT_HOST: String(PORTS.host),
      CORRECTION_DB: DB_FILE,
    },
  });
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));
  child.on('exit', (code) => logs.push(`[server exited code=${code}]`));
  return { child, logs };
}

async function applyThrottle(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: THROTTLE.latencyMs,
    downloadThroughput: THROTTLE.downloadThroughputBps,
    uploadThroughput: THROTTLE.uploadThroughputBps,
  });
  return cdp;
}

function trackRequests(page) {
  const urls = [];
  page.on('request', (req) => urls.push(req.url()));
  page.on('pageerror', (err) => pageErrors.push({ url: page.url(), message: String(err?.message ?? err) }));
  return urls;
}

async function openReady(page, url, selector, opts = {}) {
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await page.waitForSelector(selector, { state: 'visible', timeout: opts.timeout ?? 12000 });
  if (opts.metricKey) {
    await page
      .waitForFunction(
        (key) => {
          const m = window.__CORRECTION_METRICS__;
          return Boolean(m && typeof m[key] === 'number');
        },
        opts.metricKey,
        { timeout: 6000 },
      )
      .catch(() => {});
  }
  const wallMs = Date.now() - t0;
  const metrics = await page.evaluate(() => window.__CORRECTION_METRICS__ || {});
  return { wallMs, metricMs: metrics[opts.metricKey] ?? null, metrics };
}

async function textOf(page, testid) {
  return page.$eval(`[data-testid="${testid}"]`, (el) => el.textContent.trim()).catch(() => null);
}
async function attrOf(page, testid, attr) {
  return page.$eval(`[data-testid="${testid}"]`, (el, a) => el.getAttribute(a), attr).catch(() => null);
}
async function shot(page, name) {
  try {
    await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false });
  } catch (err) {
    console.log(`    (截图失败 ${name}: ${err.message})`);
  }
}
async function readAgenda(page) {
  const id = await textOf(page, 'agenda-id');
  const title = await textOf(page, 'agenda-title');
  return { id, title };
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch { /* 非 JSON */ }
  return { status: res.status, raw, json, bytes: Buffer.byteLength(raw, 'utf8') };
}

function writeReports(report) {
  fs.mkdirSync(DIAG_DIR, { recursive: true });
  fs.writeFileSync(REPORT_JSON, JSON.stringify(report, null, 2), 'utf8');
  const pass = checks.filter((c) => c.ok).length;
  const lines = [];
  lines.push('# 更正双入口 Chromium 验收报告');
  lines.push('');
  lines.push(`- 生成时间：${report.startedAt}`);
  lines.push(`- 运行环境：Node ${process.version} / Playwright ${report.environment?.playwrightVersion ?? '?'} / Chromium ${report.environment?.chromiumVersion ?? '?'}`);
  lines.push(`- 网络节流：**${THROTTLE.label}**（CDP latency=${THROTTLE.latencyMs}ms，下行 ${THROTTLE.downloadThroughputBps} B/s）`);
  lines.push(`- 预算：当前已确认结论 ≤ ${BUDGET_CURRENT_MS} ms；首次调旧稿/证据复原 ≤ ${BUDGET_OLD_DRAFT_MS} ms`);
  lines.push(`- 断言：**${pass}/${checks.length} 通过**${report.fatal ? `；致命错误：${report.fatal}` : ''}`);
  lines.push('');
  lines.push('## 断言明细');
  lines.push('');
  lines.push('| # | 断言 | 结果 | 细节 |');
  lines.push('| --- | --- | --- | --- |');
  checks.forEach((c, i) => {
    lines.push(`| ${i + 1} | ${c.name} | ${c.ok ? '✅' : '❌'} | ${String(c.detail).replaceAll('|', '\\|')} |`);
  });
  lines.push('');
  lines.push('## 切换等待实测');
  lines.push('');
  lines.push('| 通道 | 场景 | 页面内耗时(ms) | 墙钟(ms) | 预算(ms) | 结论 |');
  lines.push('| --- | --- | ---: | ---: | ---: | --- |');
  timings.forEach((t) => {
    lines.push(`| ${t.channel} | ${t.scene} | ${t.internalMs ?? '—'} | ${t.wallMs} | ${t.budgetMs} | ${t.pass ? '✅' : '❌'} |`);
  });
  lines.push('');
  lines.push('## 资料读取范围（实际载荷）');
  lines.push('');
  lines.push('| 范围 | 接口 | 响应字节 | 关键内容 |');
  lines.push('| --- | --- | ---: | --- |');
  report.scopes.forEach((s) => {
    lines.push(`| ${s.scope} | ${s.endpoint} | ${s.bytes} | ${s.note} |`);
  });
  lines.push('');
  lines.push('## 三通道矩阵');
  lines.push('');
  lines.push('| 通道 | 当前入口时刻 | 历史证据时刻 | 议项一致 | 当前≤1.2s | 历史≤1.8s |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  report.matrix.forEach((m) => {
    lines.push(`| ${m.channel} | ${m.currentClock} | ${m.historyClock} | ${m.agendaMatch ? '✅' : '❌'} | ${m.currentFast ? '✅' : '❌'} | ${m.historyFast ? '✅' : '❌'} |`);
  });
  lines.push('');
  if (pageErrors.length) {
    lines.push('## 页面脚本错误');
    pageErrors.forEach((e) => lines.push(`- ${e.url} :: ${e.message}`));
  } else {
    lines.push('## 页面脚本错误：无');
  }
  lines.push('');
  fs.writeFileSync(REPORT_MD, lines.join('\n'), 'utf8');
}

async function main() {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const startedAt = new Date().toISOString();
  console.log('== 更正双入口 Chromium 验收（4 Mbps / 120 ms）==');
  console.log(`  工作区: ${ROOT}`);
  console.log(`  报告将写入: ${REPORT_MD}`);

  for (const [name, port] of Object.entries(PORTS)) {
    if (!(await portFree(port))) {
      throw new Error(`端口 ${port}（${name}）已被占用；请停止已有 server 或用 VERIFY_PORT_* 环境变量指定端口`);
    }
  }

  const server = startServer();
  let browser;
  const matrix = [];
  const scopes = [];
  try {
    await waitForHttp(`${BASE}/api/correction/agendas`);
    await waitForHttp(`${HOST_BASE}/api/agenda`);
    console.log('  隔离服务已就绪（8090 官方 / 8091 社区 / 8092 主持）');

    browser = await chromium.launch({ headless: true });
    const browserVersion = browser.version();
    const pwVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/playwright/package.json'), 'utf8')).version;
    console.log(`  Chromium ${browserVersion} / Playwright ${pwVersion}`);

    // ============ 阶段 1：先打开旧公告（节流） ============
    console.log('\n== 阶段 1：节流环境下先打开旧公告（20:00 原文）==');
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });

    const pageOld = await ctx.newPage();
    await applyThrottle(pageOld);
    const oldReqs = trackRequests(pageOld);
    const tOldFirst = await openReady(pageOld, NOTICE_URL, '[data-testid="notice-fulltext"]', { metricKey: 'oldNoticeTtfMs' });
    recordTiming('旧标签-A', '首次打开旧公告（首次调旧稿）', tOldFirst, BUDGET_OLD_DRAFT_MS);
    const oldTime = await textOf(pageOld, 'notice-time');
    const oldMarker = await pageOld.$eval(
      '[data-testid="notice-marker"]',
      (el, marker) => el.textContent.includes(marker),
      CORRECTION_AGENDA.evidenceMarker,
    ).catch(() => false);
    const oldAgenda = await readAgenda(pageOld);
    const evidenceHref = await attrOf(pageOld, 'notice-evidence-link', 'href');
    const evidenceUrl = new URL(evidenceHref, BASE).href;
    check('S1-旧公告原始时刻为 20:00', oldTime === '20:00', `实际 ${oldTime}`);
    check('S1-旧公告含不可变证据标记', oldMarker);
    check('S1-旧公告议项为目标议项', oldAgenda.id === AGENDA_ID && oldAgenda.title.includes('幸福里片区城市更新方案听证会'), `${oldAgenda.id} / ${oldAgenda.title}`);
    check('S1-证据链接指向带键快照', /\/evidence\/snap-xfl-20261208-r1\?k=evk_/.test(evidenceUrl), evidenceUrl);
    check('S1-首次调旧稿 ≤1800ms（页面内性能计时）', tOldFirst.metricMs != null && tOldFirst.metricMs <= BUDGET_OLD_DRAFT_MS,
      `internal=${tOldFirst.metricMs}ms wall=${tOldFirst.wallMs}ms`);
    check('S1-首次调旧稿墙钟 ≤1800ms（端到端）', tOldFirst.wallMs <= BUDGET_OLD_DRAFT_MS, `wall=${tOldFirst.wallMs}ms`);
    await shot(pageOld, '01-old-notice-2000.png');

    // 后退通道标签页：更正前同样打开旧公告。
    const pageBack = await ctx.newPage();
    await applyThrottle(pageBack);
    trackRequests(pageBack);
    const tBackFirst = await openReady(pageBack, NOTICE_URL, '[data-testid="notice-fulltext"]', { metricKey: 'oldNoticeTtfMs' });
    const backFirstTime = await textOf(pageBack, 'notice-time');
    check('S1-后退标签更正前同样显示 20:00', backFirstTime === '20:00', `internal=${tBackFirst.metricMs}ms`);

    // ---- API 层双范围（Node 直连，不受浏览器节流）----
    console.log('\n== 阶段 1b：API 资料读取范围与访问控制 ==');
    const curV1 = await fetchJson(`${BASE}/api/correction/current?agendaId=${AGENDA_ID}`);
    scopes.push({ scope: '当前-light(v1)', endpoint: '/api/correction/current', bytes: curV1.bytes, note: `state=${curV1.json.state} clock=${curV1.json.conclusion?.closingClock} 材料索引 ${curV1.json.materials?.length} 条` });
    check('S2-当前载荷轻量（<8KB）', curV1.bytes < 8192, `${curV1.bytes} B`);
    check('S2-当前载荷不含旧全文/证据标记', !curV1.raw.includes(CORRECTION_AGENDA.evidenceMarker) && !('fullText' in curV1.json));
    check('S2-当前材料仅索引无正文', Array.isArray(curV1.json.materials) && curV1.json.materials.length === 8 && curV1.json.materials.every((m) => m.content === undefined));
    check('S2-v1 当前已确认时刻为 20:00', curV1.json.state === 'confirmed' && curV1.json.conclusion.closingClock === '20:00');

    const evOk = await fetchJson(EVIDENCE_API_URL);
    scopes.push({ scope: '历史-evidence-full', endpoint: `/api/correction/evidence/${CORRECTION_AGENDA.snapshotId}?k=...`, bytes: evOk.bytes, note: `status=${evOk.status} fullText ${evOk.json?.fullText?.length ?? 0} 字符；资料 ${evOk.json?.materials?.length ?? 0} 份含正文` });
    check('S3-证据接口凭键返回完整旧快照（≥150KB）', evOk.status === 200 && evOk.bytes >= 150_000, `${evOk.status} / ${evOk.bytes} B`);
    check('S3-旧快照时刻 20:00 且含证据标记/议项', evOk.json?.closingClock === '20:00' && evOk.raw.includes(CORRECTION_AGENDA.evidenceMarker) && evOk.raw.includes('幸福里片区城市更新方案听证会'));
    check('S3-旧快照全套资料正文完整', Array.isArray(evOk.json?.materials) && evOk.json.materials.length === 8 && evOk.json.materials.every((m) => m.content && m.content.length > 1000));
    const evNoKey = await fetchJson(`${BASE}/api/correction/evidence/${CORRECTION_AGENDA.snapshotId}`);
    const evBadKey = await fetchJson(`${BASE}/api/correction/evidence/${CORRECTION_AGENDA.snapshotId}?k=wrong-key`);
    check('S4-证据接口无键拒绝(403)', evNoKey.status === 403, `status=${evNoKey.status}`);
    check('S4-证据接口错键拒绝(403)', evBadKey.status === 403, `status=${evBadKey.status}`);
    const intakeNoToken = await fetchJson(`${BASE}/api/correction/intake`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agendaId: AGENDA_ID, toClock: '19:00' }),
    });
    check('S4-更正接收无令牌拒绝(401)', intakeNoToken.status === 401, `status=${intakeNoToken.status}`);

    // ============ 阶段 2：主持人 Chromium 控制台接收更正（待核实） ============
    console.log('\n== 阶段 2：主持人在 Chromium 控制台接收更正（待核实）==');
    const pageHost = await browser.newPage();
    trackRequests(pageHost);
    await pageHost.goto(CONSOLE_URL, { waitUntil: 'domcontentloaded' });
    await pageHost.waitForSelector('[data-testid="host-login-btn"]', { state: 'visible' });
    await pageHost.fill('[data-testid="host-username"]', 'host');
    await pageHost.fill('[data-testid="host-password"]', 'Hearing-2026!');
    await pageHost.click('[data-testid="host-login-btn"]');
    await pageHost.waitForSelector('[data-testid="correction-console"]', { state: 'visible', timeout: 10000 });
    await pageHost.waitForFunction(() => document.querySelectorAll('[data-testid="correction-agenda"] option').length > 0);
    await pageHost.selectOption('[data-testid="correction-agenda"]', AGENDA_ID);
    await pageHost.waitForFunction(() => document.querySelector('[data-testid="correction-old-time"]')?.value === '20:00', null, { timeout: 5000 });
    await pageHost.fill('[data-testid="correction-new-time"]', '19:00');
    await pageHost.click('[data-testid="correction-intake-btn"]');
    await pageHost.waitForSelector('[data-testid="correction-record"][data-status="received"]', { timeout: 8000 });
    const cid = await pageHost.$eval('[data-testid="correction-record"]', (el) => el.getAttribute('data-cid'));
    check('S5-控制台登录并接收更正 → 待核实记录', /^CORR-\d{8}-\d{2}$/.test(cid), cid);
    await shot(pageHost, '02-host-console-received.png');

    const curPending = await fetchJson(`${BASE}/api/correction/current?agendaId=${AGENDA_ID}`);
    check('S6-接收后当前状态为 pending 且无 confirmed 结论', curPending.json.state === 'pending' && curPending.json.conclusion === null,
      `state=${curPending.json.state} pendingTo=${curPending.json.pending?.toClock}`);

    // 当前入口在 pending 下的等待分支（节流冷页）。
    const pageWait = await ctx.newPage();
    await applyThrottle(pageWait);
    const waitReqs = trackRequests(pageWait);
    const tWait = await openReady(pageWait, CURRENT_URL, '[data-testid="current-pending"]', { metricKey: 'pendingTtsMs' });
    recordTiming('等待分支', '更正待核实时当前入口提示等待', tWait, BUDGET_CURRENT_MS);
    const pendingText = await textOf(pageWait, 'pending-detail');
    const conclusionVisibleWhenPending = await pageWait.isVisible('[data-testid="current-conclusion"]');
    check('S7-暂不能确认时 1.2s 内显示等待提示', tWait.metricMs != null && tWait.metricMs <= BUDGET_CURRENT_MS,
      `internal=${tWait.metricMs}ms wall=${tWait.wallMs}ms`);
    check('S7-等待文案明确提示“等待/核实”', /等待|核实/.test(pendingText || ''), pendingText);
    check('S7-pending 时不渲染已确认结论', conclusionVisibleWhenPending === false);
    check('S7-当前等待页不请求历史证据接口', !waitReqs.some((u) => u.includes('/api/correction/evidence')));
    await shot(pageWait, '03-current-pending-wait.png');
    await pageWait.close();

    // 旧标签轮询应感知 pending。
    await pageOld.waitForSelector('[data-testid="notice-current-strip"][data-state="pending"]', { timeout: 9000 });
    check('S8-旧标签轮询感知“待核实”状态条', true);

    // ============ 阶段 3：主持人确认发布 ============
    console.log('\n== 阶段 3：主持人确认发布更正（20:00 → 19:00）==');
    await pageHost.click(`[data-testid="correction-confirm-btn"][data-cid="${cid}"]`);
    await pageHost.waitForSelector(`[data-testid="correction-record"][data-status="published"][data-cid="${cid}"]`, { timeout: 8000 });
    await pageHost.waitForFunction(
      () => document.querySelector('[data-testid="console-current-clock"]')?.textContent.trim() === '19:00',
      null,
      { timeout: 6000 },
    );
    await shot(pageHost, '04-host-console-published.png');
    const curPublished = await fetchJson(`${BASE}/api/correction/current?agendaId=${AGENDA_ID}`);
    scopes.push({ scope: '当前-light(更正后)', endpoint: '/api/correction/current', bytes: curPublished.bytes, note: `state=${curPublished.json.state} clock=${curPublished.json.conclusion?.closingClock} corr=${curPublished.json.conclusion?.correctionId}` });
    check('S9-发布后当前结论确认 19:00 并关联更正号', curPublished.json.state === 'confirmed' && curPublished.json.conclusion.closingClock === '19:00' && curPublished.json.conclusion.correctionId === cid,
      `clock=${curPublished.json.conclusion?.closingClock} corr=${curPublished.json.conclusion?.correctionId}`);
    check('S9-更正后当前载荷仍轻量且无旧全文', curPublished.bytes < 8192 && !curPublished.raw.includes(CORRECTION_AGENDA.evidenceMarker));
    const evAfter = await fetchJson(EVIDENCE_API_URL);
    check('S10-更正发布后历史证据仍为 20:00 不可变', evAfter.json?.closingClock === '20:00' && evAfter.json?.immutable === true, `status=${evAfter.status} clock=${evAfter.json?.closingClock}`);

    // ============ 阶段 4：三通道矩阵 ============
    console.log('\n== 阶段 4：旧标签 / 后退 / 冷会话 三通道访问当前与历史 ==');

    // ---- 通道 A：旧标签 pageOld（一直停在更正前打开的旧公告）----
    console.log('  -- 通道 A：旧标签 --');
    const detect0 = Date.now();
    await pageOld.waitForSelector('[data-testid="notice-correction-banner"][data-state="published"]', { timeout: 12000 });
    const oldTabDetectMs = Date.now() - detect0;
    const oldBanner = await textOf(pageOld, 'notice-correction-banner');
    const oldStripTime = await attrOf(pageOld, 'notice-current-strip', 'data-current-time');
    check('A1-旧标签无需刷新自动出现 19:00 更正横幅', (oldBanner || '').includes('19:00') && oldStripTime === '19:00', `轮询检测延迟约 ${oldTabDetectMs}ms`);

    const oldReqCountBefore = oldReqs.length;
    const tAcur = await openReady(pageOld, CURRENT_URL, '[data-testid="current-conclusion"]', { metricKey: 'confirmedTtcMs' });
    recordTiming('旧标签', '旧标签→当前入口', tAcur, BUDGET_CURRENT_MS);
    const aCurClock = await textOf(pageOld, 'current-closing-time');
    const aCurAgenda = await readAgenda(pageOld);
    const aCurChip = await textOf(pageOld, 'correction-chip');
    check('A2-[旧标签] 当前入口显示已确认 19:00', aCurClock === '19:00', `实际 ${aCurClock}`);
    check('A3-[旧标签] 当前结论 ≤1.2s', tAcur.metricMs != null && tAcur.metricMs <= BUDGET_CURRENT_MS, `internal=${tAcur.metricMs}ms wall=${tAcur.wallMs}ms`);
    check('A4-[旧标签] 当前议项与旧公告一致', aCurAgenda.id === AGENDA_ID && aCurAgenda.title === oldAgenda.title, `${aCurAgenda.id}`);
    check('A5-[旧标签] 更正 chip 载明 20→19 与更正号', (aCurChip || '').includes('20:00') && (aCurChip || '').includes('19:00') && (aCurChip || '').includes(cid));
    const aCurNewReqs = oldReqs.slice(oldReqCountBefore);
    check('A6-[旧标签] 访问当前未拉取证据全文', !aCurNewReqs.some((u) => u.includes('/api/correction/evidence')));
    await shot(pageOld, '05-oldtab-current-1900.png');

    const tAev = await openReady(pageOld, evidenceUrl, '[data-testid="evidence-fulltext"]', { metricKey: 'evidenceTtfMs' });
    recordTiming('旧标签', '旧标签→历史证据入口', tAev, BUDGET_OLD_DRAFT_MS);
    const aEvClock = await textOf(pageOld, 'evidence-time');
    const aEvAgenda = await readAgenda(pageOld);
    check('A7-[旧标签] 历史证据复原 20:00', aEvClock === '20:00', `实际 ${aEvClock}`);
    check('A8-[旧标签] 历史证据复原 ≤1.8s', tAev.metricMs != null && tAev.metricMs <= BUDGET_OLD_DRAFT_MS, `internal=${tAev.metricMs}ms wall=${tAev.wallMs}ms`);
    check('A9-[旧标签] 历史议项一致且含标记', aEvAgenda.id === AGENDA_ID && await pageOld.$eval('[data-testid="evidence-marker"]', (el, m) => el.textContent.includes(m), CORRECTION_AGENDA.evidenceMarker).catch(() => false));
    await shot(pageOld, '06-oldtab-evidence-2000.png');
    matrix.push({ channel: '旧标签', currentClock: aCurClock, historyClock: aEvClock, agendaMatch: aCurAgenda.id === AGENDA_ID && aEvAgenda.id === AGENDA_ID, currentFast: tAcur.metricMs <= BUDGET_CURRENT_MS, historyFast: tAev.metricMs <= BUDGET_OLD_DRAFT_MS });

    // ---- 通道 B：后退（pageBack：更正前打开旧公告 → 进当前 → 后退）----
    console.log('  -- 通道 B：浏览器后退 --');
    const tBcur = await openReady(pageBack, CURRENT_URL, '[data-testid="current-conclusion"]', { metricKey: 'confirmedTtcMs' });
    recordTiming('后退', '后退标签→当前入口', tBcur, BUDGET_CURRENT_MS);
    const bCurClock = await textOf(pageBack, 'current-closing-time');
    check('B1-[后退] 前进到当前入口显示 19:00 且 ≤1.2s', bCurClock === '19:00' && tBcur.metricMs <= BUDGET_CURRENT_MS, `clock=${bCurClock} internal=${tBcur.metricMs}ms`);

    const backWall0 = Date.now();
    await pageBack.goBack({ waitUntil: 'commit', timeout: 12000 });
    await pageBack.waitForFunction(
      () => document.querySelector('[data-testid="notice-current-strip"]')?.getAttribute('data-current-time') === '19:00',
      null,
      { timeout: 12000 },
    );
    await pageBack.waitForSelector('[data-testid="notice-correction-banner"][data-state="published"]', { timeout: 5000 });
    const backWallMs = Date.now() - backWall0;
    await pageBack.waitForFunction(() => {
      const m = window.__CORRECTION_METRICS__;
      return m && (typeof m.backRevalidateMs === 'number' || m.oldNoticeTtfMs);
    }, null, { timeout: 5000 }).catch(() => {});
    const backMetrics = await pageBack.evaluate(() => window.__CORRECTION_METRICS__ || {});
    const bBackClock = await textOf(pageBack, 'notice-time');
    const bBackStrip = await attrOf(pageBack, 'notice-current-strip', 'data-current-time');
    const bBackBanner = await textOf(pageBack, 'notice-correction-banner');
    const bBackAgenda = await readAgenda(pageBack);
    const revalidateMs = backMetrics.backRevalidateMs ?? backMetrics.oldNoticeTtfMs ?? null;
    recordTiming('后退', '后退回到旧公告后的状态重验', { metricMs: revalidateMs, wallMs: backWallMs }, BUDGET_CURRENT_MS);
    check('B2-[后退] 后退后旧公告原文仍为 20:00（历史不被改写）', bBackClock === '20:00', `bfcache=${backMetrics.bfcacheRestored} 原文时刻=${bBackClock}`);
    check('B3-[后退] 后退页状态条与横幅更新为 19:00（旧时间不再被当当前）', bBackStrip === '19:00' && (bBackBanner || '').includes('19:00'),
      `bfcache恢复=${backMetrics.bfcacheRestored} 重验internal=${backMetrics.backRevalidateMs ?? '—'}ms 墙钟=${backWallMs}ms`);
    check('B4-[后退] 后退切换等待 ≤1.2s（状态重验）', revalidateMs != null && revalidateMs <= BUDGET_CURRENT_MS, `revalidate=${revalidateMs}ms wall=${backWallMs}ms`);
    check('B5-[后退] 后退页议项一致', bBackAgenda.id === AGENDA_ID);
    await shot(pageBack, '07-back-notice-revalidated.png');

    const bEvHref = await pageBack.$eval('[data-testid="notice-evidence-link"]', (el) => el.href);
    const tBev = await openReady(pageBack, bEvHref, '[data-testid="evidence-fulltext"]', { metricKey: 'evidenceTtfMs' });
    recordTiming('后退', '后退页→历史证据入口', tBev, BUDGET_OLD_DRAFT_MS);
    const bEvClock = await textOf(pageBack, 'evidence-time');
    const bEvAgenda = await readAgenda(pageBack);
    check('B6-[后退] 从后退页进历史证据复原 20:00 且 ≤1.8s', bEvClock === '20:00' && tBev.metricMs <= BUDGET_OLD_DRAFT_MS, `internal=${tBev.metricMs}ms wall=${tBev.wallMs}ms`);
    check('B7-[后退] 历史议项一致', bEvAgenda.id === AGENDA_ID);
    await shot(pageBack, '08-back-evidence-2000.png');
    matrix.push({ channel: '后退', currentClock: bCurClock, historyClock: bEvClock, agendaMatch: bBackAgenda.id === AGENDA_ID && bEvAgenda.id === AGENDA_ID, currentFast: tBcur.metricMs <= BUDGET_CURRENT_MS, historyFast: tBev.metricMs <= BUDGET_OLD_DRAFT_MS });

    // ---- 通道 C：冷会话（全新 BrowserContext，无缓存/无存储）----
    console.log('  -- 通道 C：冷会话 --');
    const ctxCold = await browser.newContext({ viewport: { width: 1360, height: 900 } });

    const pageColdCur = await ctxCold.newPage();
    await applyThrottle(pageColdCur);
    const coldCurReqs = trackRequests(pageColdCur);
    const tCcur = await openReady(pageColdCur, CURRENT_URL, '[data-testid="current-conclusion"]', { metricKey: 'confirmedTtcMs' });
    recordTiming('冷会话', '冷会话直接打开当前入口', tCcur, BUDGET_CURRENT_MS);
    const cCurClock = await textOf(pageColdCur, 'current-closing-time');
    const cCurAgenda = await readAgenda(pageColdCur);
    const cCurRes = await pageColdCur.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0] || {};
      const api = performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/correction/')).map((e) => ({ name: e.name.replace(/^https?:\/\/[^/]+/, ''), transferSize: e.transferSize, encodedBodySize: e.encodedBodySize }));
      return { navTransfer: nav.transferSize, api };
    });
    check('C1-[冷会话] 直接打开当前入口显示 19:00', cCurClock === '19:00', `internal=${tCcur.metricMs}ms wall=${tCcur.wallMs}ms`);
    check('C2-[冷会话] 当前已确认结论 ≤1.2s', tCcur.metricMs != null && tCcur.metricMs <= BUDGET_CURRENT_MS, `internal=${tCcur.metricMs}ms wall=${tCcur.wallMs}ms`);
    check('C3-[冷会话] 当前议项一致', cCurAgenda.id === AGENDA_ID);
    check('C4-[冷会话] 冷会话当前页只读 current/version，未取证据全文', !coldCurReqs.some((u) => u.includes('/api/correction/evidence')) && cCurRes.api.every((a) => !a.name.includes('evidence')),
      `api=${cCurRes.api.map((a) => `${a.name}(${a.transferSize}B)`).join(', ')}`);
    await shot(pageColdCur, '09-cold-current-1900.png');

    const pageColdEv = await ctxCold.newPage();
    await applyThrottle(pageColdEv);
    const coldEvReqs = trackRequests(pageColdEv);
    const tCev = await openReady(pageColdEv, evidenceUrl, '[data-testid="evidence-fulltext"]', { metricKey: 'evidenceTtfMs' });
    recordTiming('冷会话', '冷会话凭证据链接首调旧稿', tCev, BUDGET_OLD_DRAFT_MS);
    const cEvClock = await textOf(pageColdEv, 'evidence-time');
    const cEvAgenda = await readAgenda(pageColdEv);
    const cEvRes = await pageColdEv.evaluate(() => {
      const api = performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/correction/evidence')).map((e) => ({ transferSize: e.transferSize, encodedBodySize: e.encodedBodySize, duration: Math.round(e.duration) }));
      return api;
    });
    check('C5-[冷会话] 证据链接直接复原旧公告 20:00', cEvClock === '20:00', `internal=${tCev.metricMs}ms wall=${tCev.wallMs}ms`);
    check('C6-[冷会话] 首次调旧稿 ≤1.8s（无缓存冷启动）', tCev.metricMs != null && tCev.metricMs <= BUDGET_OLD_DRAFT_MS,
      `internal=${tCev.metricMs}ms wall=${tCev.wallMs}ms；证据API传输 ${cEvRes[0]?.transferSize ?? '—'}B / ${cEvRes[0]?.duration ?? '—'}ms`);
    check('C7-[冷会话] 证据页确实请求 evidence-full 接口', coldEvReqs.some((u) => u.includes('/api/correction/evidence/')));
    check('C8-[冷会话] 历史议项一致且资料区存在 8 份', cEvAgenda.id === AGENDA_ID && (await pageColdEv.locator('[data-testid="evidence-material"]').count()) === 8);
    // 展开第一份资料，验证完整正文可按需读取。
    const firstMat = pageColdEv.locator('[data-testid="evidence-material"]').first();
    await firstMat.locator('summary').click();
    await pageColdEv.waitForFunction(() => document.querySelector('[data-testid="evidence-material-content"][data-loaded="1"]') !== null, null, { timeout: 5000 });
    const matContentLen = await pageColdEv.locator('[data-testid="evidence-material-content"] .mc').first().textContent().then((t) => t.length).catch(() => 0);
    check('C9-[冷会话] 证据资料正文可展开读取（>1000 字符）', matContentLen > 1000, `${matContentLen} 字符`);
    await shot(pageColdEv, '10-cold-evidence-2000.png');

    // 冷会话打开旧书签地址（更正已发布）：原文 20:00 + 横幅 19:00。
    const pageColdNotice = await ctxCold.newPage();
    await applyThrottle(pageColdNotice);
    const tCnotice = await openReady(pageColdNotice, NOTICE_URL, '[data-testid="notice-fulltext"]', { metricKey: 'oldNoticeTtfMs' });
    const cnTime = await textOf(pageColdNotice, 'notice-time');
    await pageColdNotice.waitForSelector('[data-testid="notice-correction-banner"][data-state="published"]', { timeout: 8000 });
    const cnBanner = await textOf(pageColdNotice, 'notice-correction-banner');
    check('C10-[冷会话] 旧书签地址打开：原文 20:00 且更正横幅 19:00', cnTime === '20:00' && (cnBanner || '').includes('19:00'), `oldTtf=${tCnotice.metricMs}ms`);

    matrix.push({ channel: '冷会话', currentClock: cCurClock, historyClock: cEvClock, agendaMatch: cCurAgenda.id === AGENDA_ID && cEvAgenda.id === AGENDA_ID, currentFast: tCcur.metricMs <= BUDGET_CURRENT_MS, historyFast: tCev.metricMs <= BUDGET_OLD_DRAFT_MS });

    // ============ 汇总脚本错误 ============
    check('Z-全部页面无未捕获脚本错误', pageErrors.length === 0, pageErrors.map((e) => `${e.url}:${e.message}`).slice(0, 3).join(' | '));

    console.log('\n== 验收汇总 ==');
    const failed = checks.filter((c) => !c.ok);
    console.log(`  断言 ${checks.length - failed.length}/${checks.length} 通过；计时样本 ${timings.length} 条；页面错误 ${pageErrors.length} 个`);
  } catch (err) {
    fatal = err?.stack || String(err);
    console.error('\n❌ 验证流程发生致命错误：', err);
    if (server.logs.length) {
      console.error('--- 服务端日志（尾部）---\n' + server.logs.slice(-30).join(''));
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    const report = {
      startedAt,
      finishedAt: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        playwrightVersion: JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/playwright/package.json'), 'utf8')).version,
        chromiumVersion: (() => { try { return browser?.version?.() ?? 'n/a'; } catch { return 'n/a'; } })(),
        throttle: THROTTLE,
        budgets: { currentConfirmedMs: BUDGET_CURRENT_MS, firstOldDraftMs: BUDGET_OLD_DRAFT_MS },
        ports: PORTS,
      },
      fatal,
      checks,
      timings,
      scopes,
      matrix,
      pageErrors,
      serverLogsTail: server.logs.slice(-40).join(''),
    };
    writeReports(report);
    console.log(`\n  报告已写入 ${REPORT_MD}`);
    const failedCount = checks.filter((c) => !c.ok).length + (fatal ? 1 : 0);
    process.exitCode = failedCount === 0 ? 0 : 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
