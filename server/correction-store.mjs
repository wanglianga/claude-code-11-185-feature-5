/**
 * server/correction-store.mjs
 *
 * “关闭时间更正”专题的 JSON 文件存储与领域状态机。
 *
 * 两条读取范围严格分离：
 *  - current 视图（GET /api/correction/current）：只有当前已确认的轻量结论
 *    （时刻、议项、更正记录号、轻量资料索引），**绝不包含旧全文**；
 *  - evidence 快照（GET /api/correction/evidence/:id?k=）：凭证据链接能力键
 *    返回不可变旧公告完整快照（大全文 + 全部资料正文）。
 *
 * 更正生命周期：
 *  intake   → corrections 新增 status='received'，current.state='pending'
 *  confirm  → 更正发布 status='published'，current.state='confirmed'，时刻更新
 *  publish  → intake + confirm 一步完成（主持端“接收并发布”）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildOriginalSnapshot, lightMaterialIndex, CORRECTION_AGENDA } from './correction-content.mjs';

const DEFAULT_DB = path.resolve('data/correction.json');

function nowIso() {
  return new Date().toISOString();
}

/** 由业务日期 + HH:MM（北京时区）构造带 +08:00 偏移的 ISO 字符串。 */
function beijingIso(date, clock) {
  return `${date}T${clock}:00+08:00`;
}

function clockFromIso(iso) {
  // iso 形如 2026-12-10T19:00:00+08:00，直接取偏移表示下的 HH:MM。
  const m = /T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[1]}:${m[2]}` : '';
}

function formatChineseLabel(date, clock) {
  const [y, mo, d] = date.split('-');
  const dt = new Date(`${date}T12:00:00+08:00`);
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const wd = weekdays[dt.getUTCDay()];
  return `${y}年${Number(mo)}月${Number(d)}日（${wd}）${clock}`;
}

/** 播种数据：一个议项 + 一份不可变旧快照 + v1 当前结论（20:00）。 */
function seed() {
  const snapshot = buildOriginalSnapshot();
  const a = CORRECTION_AGENDA;
  return {
    schema: 'hearing-correction-v1',
    seededAt: nowIso(),
    agendas: [
      {
        id: a.id,
        title: a.agendaTitle,
        noticeTitle: a.title,
        businessName: a.businessName,
        venue: a.venue,
        hearingDate: a.hearingDate,
        organizer: a.organizer,
        contact: a.contact,
        defaultSnapshotId: a.snapshotId,
      },
    ],
    snapshots: {
      [snapshot.id]: snapshot,
    },
    materialIndex: {
      [a.id]: lightMaterialIndex(snapshot),
    },
    // 每个议项一条当前结论状态。
    current: {
      [a.id]: {
        rev: 1,
        state: 'confirmed', // confirmed | pending
        version: 1,
        agendaId: a.id,
        snapshotId: snapshot.id,
        correctionId: null,
        closingClock: a.originalClosingClock,
        closingLabel: a.originalClosingLabel,
        closingIso: a.originalClosingIso,
        updatedAt: a.publishedAt,
        pendingCorrectionId: null,
      },
    },
    corrections: [],
  };
}

export class CorrectionStore {
  constructor(dbFile = process.env.CORRECTION_DB || DEFAULT_DB) {
    this.dbFile = dbFile;
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    if (fs.existsSync(dbFile)) {
      try {
        this.db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
      } catch {
        // 损坏的演示库直接重新播种。
        this.db = seed();
        this.save();
      }
    } else {
      this.db = seed();
      this.save();
    }
  }

  save() {
    const tmp = `${this.dbFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2));
    fs.renameSync(tmp, this.dbFile);
  }

  listAgendas() {
    return this.db.agendas.map((a) => ({ ...a }));
  }

  getAgenda(agendaId) {
    return this.db.agendas.find((a) => a.id === agendaId) ?? null;
  }

  _currentRow(agendaId) {
    const row = this.db.current[agendaId];
    if (!row) return null;
    return row;
  }

  /** 计算办理窗口状态（基于带偏移的截止 ISO 与服务器时钟）。 */
  eligibility(closingIso) {
    const ms = Date.parse(closingIso);
    const diffMin = Math.round((ms - Date.now()) / 60000);
    if (diffMin < 0) {
      return { status: 'closed', diffMinutes: diffMin, text: '关闭时间已过，本事项当前不可线上办理' };
    }
    if (diffMin <= 120) {
      return { status: 'closing-soon', diffMinutes: diffMin, text: `即将关闭，距截止约 ${diffMin} 分钟，请尽快办理` };
    }
    const h = Math.floor(diffMin / 60);
    return { status: 'open', diffMinutes: diffMin, text: `当前可办理，距关闭还有约 ${h} 小时` };
  }

  /**
   * 当前入口视图（轻量）。
   * pending 状态下不返回任何“已确认新时刻”，页面据此提示等待。
   */
  currentView(agendaId) {
    const agenda = this.getAgenda(agendaId);
    if (!agenda) return null;
    const row = this._currentRow(agendaId);
    const materials = this.db.materialIndex[agendaId] ?? [];
    const base = {
      agendaId: agenda.id,
      agendaTitle: agenda.title,
      noticeTitle: agenda.noticeTitle,
      businessName: agenda.businessName,
      venue: agenda.venue,
      hearingDate: agenda.hearingDate,
      organizer: agenda.organizer,
      serverTime: nowIso(),
      materials,
      scope: 'current-light',
    };

    if (row.state === 'pending') {
      const corr = this.db.corrections.find((c) => c.id === row.pendingCorrectionId) ?? null;
      return {
        ...base,
        state: 'pending',
        rev: row.rev,
        conclusion: null,
        pending: corr
          ? {
              correctionId: corr.id,
              field: corr.field,
              fromClock: corr.fromClock,
              toClock: corr.toClock,
              reason: corr.reason,
              operator: corr.operator,
              receivedAt: corr.receivedAt,
            }
          : null,
        // 最后一个已确认版本仍可标识来源，但不作为“当前结论”渲染。
        lastConfirmed: {
          version: row.version,
          closingClock: row.closingClock,
          closingLabel: row.closingLabel,
          closingIso: row.closingIso,
          snapshotId: row.snapshotId,
        },
      };
    }

    const correction = row.correctionId
      ? this.db.corrections.find((c) => c.id === row.correctionId) ?? null
      : null;
    const evidenceUrl = correction?.evidenceUrl
      ?? `/evidence/${row.snapshotId}?k=${this.db.snapshots[row.snapshotId]?.evidenceKey ?? ''}`;
    return {
      ...base,
      state: 'confirmed',
      rev: row.rev,
      conclusion: {
        version: row.version,
        closingClock: row.closingClock,
        closingLabel: row.closingLabel,
        closingIso: row.closingIso,
        updatedAt: row.updatedAt,
        correctionId: row.correctionId,
        correctedFromClock: correction?.fromClock ?? null,
        correctionReason: correction?.reason ?? null,
        correctionPublishedAt: correction?.publishedAt ?? null,
        snapshotId: row.snapshotId,
        evidenceUrl,
        eligibility: this.eligibility(row.closingIso),
      },
    };
  }

  /** 轮询用的极轻量版本信号。 */
  versionView(agendaId) {
    const row = this._currentRow(agendaId);
    if (!row) return null;
    return {
      agendaId,
      rev: row.rev,
      state: row.state,
      version: row.version,
      closingClock: row.closingClock,
      correctionId: row.correctionId,
      updatedAt: row.updatedAt,
      serverTime: nowIso(),
    };
  }

  /** 旧书签公告页引导元数据（轻量；只给快照定位与证据键，不给全文）。 */
  noticeMeta(agendaId) {
    const agenda = this.getAgenda(agendaId);
    if (!agenda) return null;
    const row = this._currentRow(agendaId);
    const snapshot = this.db.snapshots[agenda.defaultSnapshotId];
    if (!snapshot) return null;
    return {
      agendaId: agenda.id,
      agendaTitle: agenda.title,
      noticeTitle: agenda.noticeTitle,
      noticeId: snapshot.noticeId,
      snapshotId: snapshot.id,
      evidenceKey: snapshot.evidenceKey,
      evidenceUrl: `/evidence/${snapshot.id}?k=${snapshot.evidenceKey}`,
      currentUrl: `/current?agendaId=${agenda.id}`,
      currentState: row.state,
      currentRev: row.rev,
      originalClosingClock: snapshot.closingClock,
      originalClosingLabel: snapshot.closingLabel,
      publishedAtLabel: snapshot.publishedAtLabel,
    };
  }

  /** 证据接口：键匹配才返回完整不可变快照。 */
  getEvidence(snapshotId, key) {
    const snapshot = this.db.snapshots[snapshotId];
    if (!snapshot) return { ok: false, status: 404, error: '证据快照不存在或已归档移除' };
    if (!key || key !== snapshot.evidenceKey) {
      return { ok: false, status: 403, error: '证据链接无效或缺少访问键，不能复原历史全文' };
    }
    return { ok: true, snapshot };
  }

  listCorrections() {
    return this.db.corrections.map((c) => ({ ...c }));
  }

  _nextCorrectionId() {
    const d = new Date();
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const seq = this.db.corrections.length + 1;
    return `CORR-${ymd}-${String(seq).padStart(2, '0')}`;
  }

  /** 接收一条更正（进入待核实 / pending）。 */
  intakeCorrection({ agendaId, field = 'closingTime', fromClock, toClock, reason = '', operator = 'host' }) {
    const agenda = this.getAgenda(agendaId);
    if (!agenda) return { error: '议项不存在', status: 404 };
    if (field !== 'closingTime') return { error: '本专题仅支持关闭时间更正', status: 400 };
    const row = this._currentRow(agendaId);
    if (row.state === 'pending') {
      return { error: '已有一条更正待确认，请先确认或撤回', status: 409 };
    }
    if (!/^\d{2}:\d{2}$/.test(String(toClock))) {
      return { error: '新时刻格式应为 HH:MM', status: 400 };
    }
    const expectedFrom = row.closingClock;
    if (fromClock && fromClock !== expectedFrom) {
      return { error: `原时刻与当前已确认结论不一致（当前为 ${expectedFrom}）`, status: 409 };
    }
    if (toClock === expectedFrom) {
      return { error: '新时刻与当前时刻相同，无需更正', status: 400 };
    }
    const id = this._nextCorrectionId();
    const corr = {
      id,
      agendaId,
      field,
      fromClock: expectedFrom,
      toClock: String(toClock),
      reason: String(reason).trim() || '听证答复复核后更正关闭时间。',
      operator: String(operator),
      status: 'received', // received → published
      receivedAt: nowIso(),
      publishedAt: null,
      evidenceSnapshotId: agenda.defaultSnapshotId,
      evidenceUrl: `/evidence/${agenda.defaultSnapshotId}?k=${this.db.snapshots[agenda.defaultSnapshotId].evidenceKey}`,
    };
    this.db.corrections.push(corr);
    row.state = 'pending';
    row.pendingCorrectionId = id;
    row.rev += 1;
    this.save();
    return { correction: { ...corr } };
  }

  /** 确认并发布待核实更正：当前结论切换到新时刻，旧快照保持不动。 */
  confirmCorrection(correctionId, operator = 'host') {
    const corr = this.db.corrections.find((c) => c.id === correctionId);
    if (!corr) return { error: '更正记录不存在', status: 404 };
    if (corr.status !== 'received') return { error: '该更正已发布或已处理', status: 409 };
    const row = this._currentRow(corr.agendaId);
    const agenda = this.getAgenda(corr.agendaId);
    corr.status = 'published';
    corr.publishedAt = nowIso();
    corr.confirmedBy = operator;

    row.state = 'confirmed';
    row.pendingCorrectionId = null;
    row.correctionId = corr.id;
    row.version += 1;
    row.closingClock = corr.toClock;
    row.closingLabel = formatChineseLabel(agenda.hearingDate, corr.toClock);
    row.closingIso = beijingIso(agenda.hearingDate, corr.toClock);
    row.updatedAt = corr.publishedAt;
    row.rev += 1;
    this.save();
    return { correction: { ...corr }, current: this.currentView(corr.agendaId) };
  }

  /** 一步接收并发布（主持端“接收并发布更正”）。 */
  publishCorrection(input, operator = 'host') {
    const intake = this.intakeCorrection(input, operator);
    if (intake.error) return intake;
    return this.confirmCorrection(intake.correction.id, operator);
  }
}

export { clockFromIso, formatChineseLabel };
