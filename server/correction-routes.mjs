/**
 * server/correction-routes.mjs
 *
 * 更正专题的 HTTP 层：
 *  - createCorrectionRouter(store, deps)：挂载于 /api/correction 的 JSON API；
 *  - registerCorrectionPages(app)：注册可独立打开的页面入口（直接发送
 *    entries/ 下的零依赖静态 HTML，无需 Vite 构建即可使用）。
 *
 * 页面入口：
 *  GET /current                         当前办理入口（轻量，居民）
 *  GET /evidence[/:snapshotId]          历史证据入口（证据链接，查证人员）
 *  GET /notice/:agendaId                旧书签公告页（原始发布页 + 更正状态条）
 *  GET /host/corrections                主持端更正接收控制台
 */

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENTRIES_DIR = path.resolve(__dirname, '../entries');

const DEFAULT_AGENDA_ID = 'agenda-xfl-update-2026';

function sendEntry(file) {
  const full = path.join(ENTRIES_DIR, file);
  return (req, res) => {
    // 入口 HTML 始终重新校验；数据接口本身使用 no-store / 快照缓存策略。
    res.set('Cache-Control', 'no-cache');
    res.sendFile(full, (err) => {
      if (err && !res.headersSent) {
        res.status(500).send(`入口页面缺失: ${file}`);
      }
    });
  };
}

/** 校验主持端令牌（复用既有 Store 的令牌体系）。 */
function requireHost(deps) {
  return (req, res, next) => {
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token || typeof deps.validToken !== 'function' || !deps.validToken(token)) {
      return res.status(401).json({ error: '未登录或令牌已失效，请先在主持端控制台登录' });
    }
    next();
  };
}

export function createCorrectionRouter(store, deps = {}) {
  const router = express.Router();

  // 允许 file:// 直接打开入口页时跨源访问本机 API（演示/查证场景）。
  router.use((req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  router.get('/agendas', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ defaultAgendaId: DEFAULT_AGENDA_ID, agendas: store.listAgendas() });
  });

  /** 当前轻量结论：只返回当前已确认状态，绝不携带历史全文。 */
  router.get('/current', (req, res) => {
    const agendaId = String(req.query.agendaId || DEFAULT_AGENDA_ID);
    const view = store.currentView(agendaId);
    if (!view) return res.status(404).json({ error: '议项不存在' });
    res.set('Cache-Control', 'no-store');
    res.json(view);
  });

  /** 极轻量版本轮询信号。 */
  router.get('/version', (req, res) => {
    const agendaId = String(req.query.agendaId || DEFAULT_AGENDA_ID);
    const view = store.versionView(agendaId);
    if (!view) return res.status(404).json({ error: '议项不存在' });
    res.set('Cache-Control', 'no-store');
    res.json(view);
  });

  /** 旧书签公告页引导元数据。 */
  router.get('/notice/:agendaId/meta', (req, res) => {
    const meta = store.noticeMeta(req.params.agendaId);
    if (!meta) return res.status(404).json({ error: '公告不存在' });
    res.set('Cache-Control', 'no-store');
    res.json(meta);
  });

  /** 历史证据：凭证据链接中的能力键返回不可变旧快照完整内容。 */
  router.get('/evidence/:snapshotId', (req, res) => {
    const key = String(req.query.k ?? '');
    const result = store.getEvidence(req.params.snapshotId, key);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    // 快照不可变，可缓存；键在 URL 中，访问即持有证据链接。
    res.set('Cache-Control', 'public, max-age=86400');
    res.json({ scope: 'evidence-full', ...result.snapshot });
  });

  // ---- 主持端更正接收（需要令牌）----

  router.get('/corrections', requireHost(deps), (req, res) => {
    res.json({ corrections: store.listCorrections() });
  });

  router.post('/intake', requireHost(deps), (req, res) => {
    const body = req.body ?? {};
    const result = store.intakeCorrection({
      agendaId: String(body.agendaId || DEFAULT_AGENDA_ID),
      field: body.field || 'closingTime',
      fromClock: body.fromClock || '',
      toClock: String(body.toClock ?? ''),
      reason: String(body.reason ?? ''),
      operator: String(body.operator ?? 'host'),
    });
    if (result.error) return res.status(result.status ?? 400).json({ error: result.error });
    res.status(201).json({ ok: true, correction: result.correction });
  });

  router.post('/corrections/:id/confirm', requireHost(deps), (req, res) => {
    const result = store.confirmCorrection(req.params.id, String(req.body?.operator ?? 'host'));
    if (result.error) return res.status(result.status ?? 400).json({ error: result.error });
    res.json({ ok: true, correction: result.correction, current: result.current });
  });

  router.post('/publish', requireHost(deps), (req, res) => {
    const body = req.body ?? {};
    const result = store.publishCorrection(
      {
        agendaId: String(body.agendaId || DEFAULT_AGENDA_ID),
        field: body.field || 'closingTime',
        fromClock: body.fromClock || '',
        toClock: String(body.toClock ?? ''),
        reason: String(body.reason ?? ''),
        operator: String(body.operator ?? 'host'),
      },
      String(body.operator ?? 'host'),
    );
    if (result.error) return res.status(result.status ?? 400).json({ error: result.error });
    res.status(201).json({ ok: true, correction: result.correction, current: result.current });
  });

  return router;
}

/** 注册三个公开/内部页面入口（在发行静态兜底之前注册）。 */
export function registerCorrectionPages(app, store) {
  app.get('/current', sendEntry('current.html'));
  app.get('/correction', (req, res) => res.redirect(302, `/current?agendaId=${DEFAULT_AGENDA_ID}`));
  app.get('/evidence', sendEntry('evidence.html'));
  app.get('/evidence/:snapshotId', sendEntry('evidence.html'));
  // 旧书签公告页：把轻量引导（快照定位 + 证据键 + 链接）直接注入 HTML，
  // 使旧标签首次打开旧稿时少一次串行请求，预算更充裕。
  app.get('/notice/:agendaId', (req, res) => {
    const file = path.join(ENTRIES_DIR, 'old-notice.html');
    res.set('Cache-Control', 'no-cache');
    fs.readFile(file, 'utf8', (err, html) => {
      if (err) {
        if (!res.headersSent) res.status(500).send('入口页面缺失: old-notice.html');
        return;
      }
      const meta = store ? store.noticeMeta(req.params.agendaId) : null;
      if (!meta) {
        // 议项不存在时仍发送页面，由页面经 meta API 得到 404 并提示。
        res.type('html').send(html);
        return;
      }
      const bootstrap = `<script>window.__NOTICE_BOOTSTRAP__=${JSON.stringify(meta).replace(/</g, '\\u003c')};</script>`;
      res.type('html').send(html.replace('</head>', `${bootstrap}\n</head>`));
    });
  });
  app.get('/host/corrections', sendEntry('host-correction.html'));
}

export { DEFAULT_AGENDA_ID };
