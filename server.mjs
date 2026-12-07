// 和气小院 · 线上道场 — 独立部署服务器（无平台依赖、零 npm 依赖）
// 运行：node server.mjs
// 环境变量：PORT（默认 8787）、HOST（默认 0.0.0.0）、DB_PATH（默认 ./data.db）
// 存储：优先使用内置 node:sqlite（Node 22+）；若运行环境不支持则自动降级为 JSON 文件存储。

import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');
const DB_PATH = process.env.DB_PATH || 'data.db';

/* ------------------------------------------------------------------ */
/* 存储层：SQLite 优先，失败自动降级 JSON                               */
/* ------------------------------------------------------------------ */

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cultivators (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS practice_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cultivator_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  minutes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_practice_c ON practice_log(cultivator_id, created_at);

CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  note TEXT NOT NULL DEFAULT '',
  channel TEXT NOT NULL DEFAULT '',
  max_uses INTEGER NOT NULL DEFAULT 0,
  uses INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS invite_uses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invite_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT '',
  referer TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_uses_i ON invite_uses(invite_id, created_at);

/* 访客留言 / 建议：作者简介下方的表单写进来，后台汇总 */
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  page TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT '',
  handled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_msg_t ON messages(created_at);
CREATE INDEX IF NOT EXISTS idx_msg_h ON messages(handled, created_at);

/* 许愿箱：香案上的愿望，带 uuid 便于对账与去重 */
CREATE TABLE IF NOT EXISTS wishes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_wish_t ON wishes(created_at);
`;

const nowSec = () => Math.floor(Date.now() / 1000);
/* 统一时间格式（UTC，与 SQLite datetime('now') 一致），前端负责转本地 */
const nowIso = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const normCode = (s) => String(s || '').trim().toUpperCase().replace(/[\s-]+/g, '');
/* 建码字符集：去掉 0/O/1/I/L 这些念不清、抄不对的 */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function makeInviteCode(len = 6) {
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return out;
}

async function makeSqliteStore() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(DB_PATH);
  /* 每次写入都 fsync 会让单次入殿卡到 600ms+（30 人进场就撞上 20s 空闲回收）。
     WAL + NORMAL 是 SQLite 官方推荐的并发读场景配置，落盘仍然安全。 */
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 3000');
  } catch { /* 老版本或只读介质上忽略 */ }
  db.exec(SCHEMA_SQL);
  const online = () => Number(db.prepare(
    `SELECT COUNT(*) AS n FROM cultivators WHERE last_seen >= datetime('now','-60 seconds')`
  ).get().n);
  return {
    kind: 'sqlite',
    enter(name) {
      const row = db.prepare('SELECT id FROM cultivators WHERE name = ? LIMIT 1').get(name);
      let id;
      if (row) {
        id = row.id;
        db.prepare(`UPDATE cultivators SET last_seen = datetime('now') WHERE id = ?`).run(id);
      } else {
        id = Number(db.prepare('INSERT INTO cultivators (name) VALUES (?)').run(name).lastInsertRowid);
      }
      db.prepare(`INSERT INTO practice_log (cultivator_id, action, count) VALUES (?, 'enter', 1)`).run(id);
      return id;
    },
    touch(cid) {
      db.prepare(`UPDATE cultivators SET last_seen = datetime('now') WHERE id = ?`).run(cid);
    },
    practice(cid, action, count, minutes) {
      db.prepare(`INSERT INTO practice_log (cultivator_id, action, count, minutes) VALUES (?,?,?,?)`)
        .run(cid, action, count, minutes);
      db.prepare(`UPDATE cultivators SET last_seen = datetime('now') WHERE id = ?`).run(cid);
    },
    stats() {
      return {
        cultivators: Number(db.prepare('SELECT COUNT(*) AS n FROM cultivators').get().n),
        sessions: Number(db.prepare(`SELECT COUNT(*) AS n FROM practice_log WHERE action='sit'`).get().n),
        minutes: Number(db.prepare(`SELECT COALESCE(SUM(minutes),0) AS n FROM practice_log WHERE action='session_end'`).get().n),
        online: online(),
      };
    },
    online,
    ...sqliteInvites(db),
    ...sqliteMessages(db),
    ...sqliteWishes(db),
    ...sqliteVisits(db),
  };
}

/* 访问统计：只读聚合。入殿时 practice_log 记一条 action='enter'，
   所以这里是唯一能还原「每天来了多少人」的地方。 */
function sqliteVisits(db) {
  return {
    visitStats(days = 14) {
      const span = `-${Math.max(1, Math.min(90, Number(days) || 14))} days`;
      const byDay = db.prepare(
        `SELECT date(created_at) AS day, COUNT(*) AS enters,
                COUNT(DISTINCT cultivator_id) AS people
           FROM practice_log
          WHERE action = 'enter' AND created_at >= datetime('now', ?)
          GROUP BY day ORDER BY day`
      ).all(span);
      const fresh = db.prepare(
        `SELECT date(created_at) AS day, COUNT(*) AS n
           FROM cultivators WHERE created_at >= datetime('now', ?)
          GROUP BY day ORDER BY day`
      ).all(span);
      const acts = db.prepare(
        `SELECT action, COUNT(*) AS n, COALESCE(SUM(minutes),0) AS minutes
           FROM practice_log WHERE created_at >= datetime('now', ?)
          GROUP BY action ORDER BY n DESC`
      ).all(span);
      const totalCultivators = Number(db.prepare('SELECT COUNT(*) AS n FROM cultivators').get().n);
      const totalEnters = Number(db.prepare(
        `SELECT COUNT(*) AS n FROM practice_log WHERE action = 'enter' AND created_at >= datetime('now', ?)`
      ).get(span).n);
      const uniquePeople = Number(db.prepare(
        `SELECT COUNT(DISTINCT cultivator_id) AS n FROM practice_log WHERE action = 'enter' AND created_at >= datetime('now', ?)`
      ).get(span).n);
      const byHour = db.prepare(
        `SELECT strftime('%H', created_at) AS hour, COUNT(*) AS n
           FROM practice_log
          WHERE action = 'enter' AND created_at >= datetime('now', ?)
          GROUP BY hour ORDER BY hour`
      ).all(span);
      const recent = db.prepare(
        `SELECT c.name AS name, p.action AS action, p.minutes AS minutes, p.created_at AS created_at
           FROM practice_log p LEFT JOIN cultivators c ON c.id = p.cultivator_id
          WHERE p.created_at >= datetime('now', ?)
          ORDER BY p.id DESC LIMIT 500`
      ).all(span);
      return { days: Number(days) || 14, totalCultivators, totalEnters, uniquePeople, byDay, fresh, acts, byHour, recent };
    },
  };
}

/* 邀请码：SQLite 实现（store 里 spread 进去） */
function sqliteInvites(db) {
  const row = (code) => db.prepare('SELECT * FROM invites WHERE code = ?').get(String(code || '').trim().toUpperCase());
  return {
    inviteCheck(code) {
      const r = row(code);
      if (!r) return { ok: false, reason: 'invalid' };
      if (r.disabled) return { ok: false, reason: 'disabled' };
      if (r.max_uses > 0 && r.uses >= r.max_uses) return { ok: false, reason: 'exhausted' };
      return { ok: true, invite: r };
    },
    inviteUse(code, meta = {}) {
      const r = row(code);
      if (!r) return false;
      db.prepare(`UPDATE invites SET uses = uses + 1, last_used_at = datetime('now') WHERE id = ?`).run(r.id);
      db.prepare(`INSERT INTO invite_uses (invite_id, code, name, ip, ua, referer) VALUES (?,?,?,?,?,?)`)
        .run(r.id, r.code, String(meta.name || '').slice(0, 24), String(meta.ip || '').slice(0, 64),
          String(meta.ua || '').slice(0, 240), String(meta.referer || '').slice(0, 240));
      return true;
    },
    inviteList() {
      return db.prepare('SELECT * FROM invites ORDER BY id DESC').all().map((r) => ({ ...r, disabled: !!r.disabled }));
    },
    inviteCreate({ code, note = '', channel = '', maxUses = 0 }) {
      try {
        db.prepare(`INSERT INTO invites (code, note, channel, max_uses) VALUES (?,?,?,?)`)
          .run(String(code).toUpperCase(), String(note).slice(0, 80), String(channel).slice(0, 40),
            Math.max(0, Number(maxUses) || 0));
        return true;
      } catch { return false; }
    },
    inviteUpdate(code, patch = {}) {
      const r = row(code);
      if (!r) return false;
      const sets = [], vals = [];
      if (patch.disabled != null) { sets.push('disabled = ?'); vals.push(patch.disabled ? 1 : 0); }
      if (patch.maxUses != null) { sets.push('max_uses = ?'); vals.push(Math.max(0, Number(patch.maxUses) || 0)); }
      if (patch.note != null) { sets.push('note = ?'); vals.push(String(patch.note).slice(0, 80)); }
      if (patch.channel != null) { sets.push('channel = ?'); vals.push(String(patch.channel).slice(0, 40)); }
      if (!sets.length) return true;
      db.prepare(`UPDATE invites SET ${sets.join(', ')} WHERE id = ?`).run(...vals, r.id);
      return true;
    },
    inviteDelete(code) {
      const r = row(code);
      if (!r) return false;
      db.prepare('DELETE FROM invite_uses WHERE invite_id = ?').run(r.id);
      db.prepare('DELETE FROM invites WHERE id = ?').run(r.id);
      return true;
    },
    inviteStats(limit = 60) {
      const n = (sql) => Number(db.prepare(sql).get().n);
      return {
        invites: n('SELECT COUNT(*) AS n FROM invites'),
        active: n('SELECT COUNT(*) AS n FROM invites WHERE disabled = 0'),
        uses: n('SELECT COUNT(*) AS n FROM invite_uses'),
        uniq: n(`SELECT COUNT(DISTINCT code || '|' || name) AS n FROM invite_uses`),
        today: n(`SELECT COUNT(*) AS n FROM invite_uses WHERE created_at >= datetime('now','start of day')`),
        byChannel: db.prepare(`SELECT COALESCE(NULLIF(i.channel,''),'未标注') AS channel, COUNT(*) AS n
          FROM invite_uses u LEFT JOIN invites i ON i.id = u.invite_id GROUP BY channel ORDER BY n DESC`).all(),
        recent: db.prepare(`SELECT u.code, u.name, u.ip, u.referer, u.ua, u.created_at, COALESCE(i.channel,'') AS channel
          FROM invite_uses u LEFT JOIN invites i ON i.id = u.invite_id ORDER BY u.id DESC LIMIT ?`).all(limit),
      };
    },
  };
}

/* 访客留言：SQLite 实现（store 里 spread 进去） */
function sqliteMessages(db) {
  return {
    messageCreate({ name = '', contact = '', content = '', page = '', ip = '', ua = '' }) {
      const id = Number(db.prepare(
        `INSERT INTO messages (name, contact, content, page, ip, ua) VALUES (?,?,?,?,?,?)`
      ).run(String(name), String(contact), String(content), String(page), String(ip), String(ua)).lastInsertRowid);
      return id;
    },
    messageList(limit = 200) {
      const n = Math.max(1, Math.min(1000, Number(limit) || 200));
      return db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT ?').all(n)
        .map((r) => ({ ...r, handled: !!r.handled }));
    },
    messageStats() {
      const g = (sql) => Number(db.prepare(sql).get().n);
      return {
        total: g('SELECT COUNT(*) AS n FROM messages'),
        unhandled: g('SELECT COUNT(*) AS n FROM messages WHERE handled = 0'),
        today: g(`SELECT COUNT(*) AS n FROM messages WHERE created_at >= datetime('now','start of day')`),
      };
    },
    messageHandle(id, handled = true) {
      const r = db.prepare('UPDATE messages SET handled = ? WHERE id = ?').run(handled ? 1 : 0, Number(id) || 0);
      return Number(r.changes) > 0;
    },
    messageDelete(id) {
      const r = db.prepare('DELETE FROM messages WHERE id = ?').run(Number(id) || 0);
      return Number(r.changes) > 0;
    },
  };
}

/* 许愿箱：SQLite 实现 */
function sqliteWishes(db) {
  return {
    wishCreate({ uuid, name = '', content = '', ip = '', ua = '' }) {
      const id = Number(db.prepare(
        `INSERT INTO wishes (uuid, name, content, ip, ua) VALUES (?,?,?,?,?)`
      ).run(String(uuid), String(name), String(content), String(ip), String(ua)).lastInsertRowid);
      return { id, uuid: String(uuid) };
    },
    wishList(limit = 200) {
      const n = Math.max(1, Math.min(2000, Number(limit) || 200));
      return db.prepare('SELECT * FROM wishes ORDER BY id DESC LIMIT ?').all(n);
    },
    wishStats() {
      const g = (sql) => Number(db.prepare(sql).get().n);
      return {
        total: g('SELECT COUNT(*) AS n FROM wishes'),
        today: g(`SELECT COUNT(*) AS n FROM wishes WHERE created_at >= datetime('now','start of day')`),
      };
    },
    wishDelete(id) {
      return Number(db.prepare('DELETE FROM wishes WHERE id = ?').run(Number(id)).changes);
    },
  };
}

async function makeJsonStore() {
  const file = DB_PATH.replace(/\.db$/i, '') + '.json';
  let state = { seq: 1, logSeq: 1, cultivators: [], practice: [], invites: [], inviteUses: [], inviteSeq: 1, useSeq: 1, messages: [], msgSeq: 1, wishes: [], wishSeq: 1 };
  try {
    if (existsSync(file)) state = { ...state, ...JSON.parse(await readFile(file, 'utf8')) };
  } catch { /* 损坏则以空库启动 */ }
  state.invites = state.invites || [];
  state.inviteUses = state.inviteUses || [];
  state.inviteSeq = state.inviteSeq || 1;
  state.useSeq = state.useSeq || 1;
  state.messages = state.messages || [];
  state.msgSeq = state.msgSeq || 1;
  state.wishes = state.wishes || [];
  state.wishSeq = state.wishSeq || 1;

  let flushTimer = null, flushing = false;
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(state));
    } catch { /* 忽略落盘失败，内存态仍可用 */ }
    finally { flushing = false; }
  }
  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => { flushTimer = null; flush(); }, 400);
  }

  const online = () => {
    const cut = nowSec() - 60;
    return state.cultivators.filter(c => c.last_seen >= cut).length;
  };

  return {
    kind: 'json',
    enter(name) {
      let c = state.cultivators.find(x => x.name === name);
      if (c) c.last_seen = nowSec();
      else { c = { id: state.seq++, name, created_at: nowSec(), last_seen: nowSec() }; state.cultivators.push(c); }
      state.practice.push({ id: state.logSeq++, cultivator_id: c.id, action: 'enter', count: 1, minutes: 0, created_at: nowSec() });
      scheduleFlush();
      return c.id;
    },
    touch(cid) {
      const c = state.cultivators.find(x => x.id === cid);
      if (c) { c.last_seen = nowSec(); scheduleFlush(); }
    },
    practice(cid, action, count, minutes) {
      state.practice.push({ id: state.logSeq++, cultivator_id: cid, action, count, minutes, created_at: nowSec() });
      const c = state.cultivators.find(x => x.id === cid);
      if (c) c.last_seen = nowSec();
      scheduleFlush();
    },
    stats() {
      return {
        cultivators: state.cultivators.length,
        sessions: state.practice.filter(p => p.action === 'sit').length,
        minutes: state.practice.filter(p => p.action === 'session_end').reduce((s, p) => s + (p.minutes || 0), 0),
        online: online(),
      };
    },
    online,
    /* ---- 邀请码（JSON 实现，与 SQLite 版同接口） ---- */
    inviteCheck(code) {
      const c = normCode(code);
      const inv = state.invites.find((x) => x.code === c);
      if (!inv) return { ok: false, reason: 'invalid' };
      if (inv.disabled) return { ok: false, reason: 'disabled' };
      if (inv.max_uses > 0 && inv.uses >= inv.max_uses) return { ok: false, reason: 'exhausted' };
      return { ok: true, invite: inv };
    },
    inviteUse(code, meta = {}) {
      const c = normCode(code);
      const inv = state.invites.find((x) => x.code === c);
      if (!inv) return false;
      inv.uses = (inv.uses || 0) + 1;
      inv.last_used_at = nowIso();
      state.inviteUses.push({
        id: state.useSeq++, invite_id: inv.id, code: inv.code,
        name: String(meta.name || '').slice(0, 24), ip: String(meta.ip || '').slice(0, 64),
        ua: String(meta.ua || '').slice(0, 240), referer: String(meta.referer || '').slice(0, 240),
        created_at: nowIso(),
      });
      scheduleFlush();
      return true;
    },
    inviteList() {
      return [...state.invites].sort((a, b) => b.id - a.id).map((x) => ({ ...x }));
    },
    inviteCreate({ code, note = '', channel = '', maxUses = 0 }) {
      const c = normCode(code);
      if (!c || state.invites.some((x) => x.code === c)) return false;
      state.invites.push({
        id: state.inviteSeq++, code: c, note: String(note).slice(0, 80), channel: String(channel).slice(0, 40),
        max_uses: Math.max(0, Number(maxUses) || 0), uses: 0, disabled: 0,
        created_at: nowIso(), last_used_at: null,
      });
      scheduleFlush();
      return true;
    },
    inviteUpdate(code, patch = {}) {
      const inv = state.invites.find((x) => x.code === normCode(code));
      if (!inv) return false;
      if (patch.disabled != null) inv.disabled = patch.disabled ? 1 : 0;
      if (patch.maxUses != null) inv.max_uses = Math.max(0, Number(patch.maxUses) || 0);
      if (patch.note != null) inv.note = String(patch.note).slice(0, 80);
      if (patch.channel != null) inv.channel = String(patch.channel).slice(0, 40);
      scheduleFlush();
      return true;
    },
    inviteDelete(code) {
      const c = normCode(code);
      const inv = state.invites.find((x) => x.code === c);
      if (!inv) return false;
      state.invites = state.invites.filter((x) => x.id !== inv.id);
      state.inviteUses = state.inviteUses.filter((u) => u.invite_id !== inv.id);
      scheduleFlush();
      return true;
    },
    inviteStats(limit = 60) {
      const todayStr = new Date().toISOString().slice(0, 10);
      const chMap = new Map();
      for (const u of state.inviteUses) {
        const inv = state.invites.find((x) => x.id === u.invite_id);
        const key = (inv && inv.channel) || '未标注';
        chMap.set(key, (chMap.get(key) || 0) + 1);
      }
      return {
        invites: state.invites.length,
        active: state.invites.filter((x) => !x.disabled).length,
        uses: state.inviteUses.length,
        uniq: new Set(state.inviteUses.map((u) => u.code + '|' + u.name)).size,
        today: state.inviteUses.filter((u) => String(u.created_at).startsWith(todayStr)).length,
        byChannel: [...chMap.entries()].map(([channel, n]) => ({ channel, n })).sort((a, b) => b.n - a.n),
        recent: [...state.inviteUses].sort((a, b) => b.id - a.id).slice(0, limit).map((u) => {
          const inv = state.invites.find((x) => x.id === u.invite_id);
          return { ...u, channel: (inv && inv.channel) || '' };
        }),
      };
    },
    /* ---- 访客留言（JSON 实现，与 SQLite 版同接口） ---- */
    messageCreate({ name = '', contact = '', content = '', page = '', ip = '', ua = '' }) {
      const m = {
        id: state.msgSeq++, name: String(name), contact: String(contact), content: String(content),
        page: String(page), ip: String(ip), ua: String(ua), handled: 0, created_at: nowIso(),
      };
      state.messages.push(m);
      scheduleFlush();
      return m.id;
    },
    messageList(limit = 200) {
      const n = Math.max(1, Math.min(1000, Number(limit) || 200));
      return [...state.messages].sort((a, b) => b.id - a.id).slice(0, n)
        .map((m) => ({ ...m, handled: !!m.handled }));
    },
    messageStats() {
      const todayStr = new Date().toISOString().slice(0, 10);
      return {
        total: state.messages.length,
        unhandled: state.messages.filter((m) => !m.handled).length,
        today: state.messages.filter((m) => String(m.created_at).startsWith(todayStr)).length,
      };
    },
    messageHandle(id, handled = true) {
      const m = state.messages.find((x) => x.id === Number(id));
      if (!m) return false;
      m.handled = handled ? 1 : 0;
      scheduleFlush();
      return true;
    },
    messageDelete(id) {
      const before = state.messages.length;
      state.messages = state.messages.filter((x) => x.id !== Number(id));
      if (state.messages.length === before) return false;
      scheduleFlush();
      return true;
    },
    wishCreate({ uuid, name = '', content = '', ip = '', ua = '' }) {
      const w = {
        id: state.wishSeq++, uuid: String(uuid), name: String(name), content: String(content),
        ip: String(ip), ua: String(ua), created_at: nowIso(),
      };
      state.wishes.push(w);
      scheduleFlush();
      return { id: w.id, uuid: w.uuid };
    },
    wishList(limit = 200) {
      const n = Math.max(1, Math.min(2000, Number(limit) || 200));
      return [...state.wishes].sort((a, b) => b.id - a.id).slice(0, n);
    },
    wishStats() {
      return {
        total: state.wishes.length,
        today: state.wishes.filter((w) => String(w.created_at).startsWith(todayStr)).length,
      };
    },
    wishDelete(id) {
      const i = state.wishes.findIndex((w) => Number(w.id) === Number(id));
      if (i < 0) return 0;
      state.wishes.splice(i, 1);
      scheduleFlush();
      return 1;
    },
    /* 与 SQLite 版同口径：practice_log 里 action='enter' 即一次入殿 */
    visitStats(days = 14) {
      const d = Math.max(1, Math.min(90, Number(days) || 14));
      const cut = Math.floor((Date.now() - d * 864e5) / 1000);
      const iso = (s) => new Date(s * 1000).toISOString().slice(0, 19).replace('T', ' ');
      const logs = state.practice.filter((p) => Number(p.created_at) >= cut);
      const dayMap = new Map();
      const hourMap = new Map();
      const actMap = new Map();
      for (const p of logs) {
        const t = iso(p.created_at);
        const a = actMap.get(p.action) || { action: p.action, n: 0, minutes: 0 };
        a.n += 1; a.minutes += Number(p.minutes) || 0;
        actMap.set(p.action, a);
        if (p.action !== 'enter') continue;
        const day = t.slice(0, 10);
        const e = dayMap.get(day) || { day, enters: 0, people: new Set() };
        e.enters += 1; e.people.add(p.cultivator_id);
        dayMap.set(day, e);
        const hh = t.slice(11, 13);
        hourMap.set(hh, (hourMap.get(hh) || 0) + 1);
      }
      const byDay = [...dayMap.values()].sort((a, b) => (a.day < b.day ? -1 : 1))
        .map((e) => ({ day: e.day, enters: e.enters, people: e.people.size }));
      const fresh = byDay.map((e) => ({
        day: e.day,
        n: state.cultivators.filter((c) => iso(c.created_at).slice(0, 10) === e.day).length,
      }));
      return {
        days: d,
        totalCultivators: state.cultivators.length,
        totalEnters: logs.filter((p) => p.action === 'enter').length,
        uniquePeople: new Set(logs.filter((p) => p.action === 'enter').map((p) => p.cultivator_id)).size,
        byDay, fresh,
        acts: [...actMap.values()].sort((a, b) => b.n - a.n),
        byHour: [...hourMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([hour, n]) => ({ hour, n })),
        recent: logs.slice().sort((a, b) => b.id - a.id).slice(0, 500).map((p) => {
          const c = state.cultivators.find((x) => x.id === p.cultivator_id) || {};
          return { name: c.name || '', action: p.action, minutes: p.minutes || 0, created_at: iso(p.created_at) };
        }),
      };
    },
  };
}

let store = null;
try {
  store = await makeSqliteStore();
} catch (e) {
  console.warn('[store] node:sqlite 不可用（' + (e && e.code || e.message) + '），降级为 JSON 文件存储');
  store = await makeJsonStore();
}
console.log('[store] backend =', store.kind);

/* ------------------------------------------------------------------ */
/* 邀请码 / 管理口令                                                    */
/* ------------------------------------------------------------------ */

/* 口令优先级：环境变量 > 项目根目录的 admin.token 文件 > 默认口令。
   发布工具传不了环境变量，所以线上靠 admin.token 这个文件换口令；
   它不在 public/ 下，静态服务取不到，只有能读服务器文件的人才看得见。 */
const ADMIN_TOKEN_FILE = (() => {
  try {
    const p = join(dirname(fileURLToPath(import.meta.url)), 'admin.token');
    return existsSync(p) ? readFileSync(p, 'utf8').trim() : '';
  } catch { return ''; }
})();
const ADMIN_TOKEN = String(process.env.ADMIN_TOKEN || ADMIN_TOKEN_FILE || 'heqi2026');
const ADMIN_DEFAULT = !process.env.ADMIN_TOKEN && !ADMIN_TOKEN_FILE;
/* 邀请码机制暂时下线：任何人留个法号即可入殿。
   保留 INVITE_REQUIRED 常量与后台邀请码数据，想恢复时把它改回环境变量即可。 */
const INVITE_REQUIRED = process.env.INVITE_REQUIRED === '1';

function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || '';
}

/* 管理口令错误限流：同一 IP 连错 8 次，锁 5 分钟 */
const adminFails = new Map();
function adminLockedFor(req) {
  const r = adminFails.get(clientIp(req));
  return r && r.until > Date.now() ? Math.ceil((r.until - Date.now()) / 1000) : 0;
}
function adminNoteFail(req) {
  const ip = clientIp(req);
  const r = adminFails.get(ip) || { n: 0, until: 0 };
  if (++r.n >= 8) { r.until = Date.now() + 5 * 60e3; r.n = 0; }
  adminFails.set(ip, r);
}
function adminAuthed(req, url) {
  const got = String(req.headers['x-admin-token'] || url.searchParams.get('token') || '');
  if (!got) return false;
  const a = Buffer.from(got), b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length) return false;
  try { return timingSafeEqual(a, b); } catch { return false; }
}

/* 首次启动一个码都没有时自动发一个，免得把自己锁在门外 */
try {
  if (INVITE_REQUIRED && store.inviteList().length === 0) {
    const c = makeInviteCode(6);
    store.inviteCreate({ code: c, note: '初始邀请码（首次启动自动生成）', channel: '系统', maxUses: 0 });
    console.log(`[invite] 初始邀请码 = ${c}   ← 记下来，登入 /admin.html 可以再发新的`);
  }
} catch (e) {
  console.warn('[invite] 初始化失败：' + (e && e.message));
}
if (ADMIN_DEFAULT) console.warn('[admin] 未设置 ADMIN_TOKEN / 也没有 admin.token，暂用默认口令 heqi2026（建议尽快改掉）');
else if (ADMIN_TOKEN_FILE && !process.env.ADMIN_TOKEN) console.log('[admin] 管理口令取自 admin.token 文件');

/* ------------------------------------------------------------------ */
/* HTTP 工具                                                           */
/* ------------------------------------------------------------------ */

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ code: 'OK', message: 'success', data }));
}
function fail(res, code, message, status = 400) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ code, message, data: null }));
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1e6) break;
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); }
  catch { return null; }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ktx2': 'image/ktx2', '.hdr': 'application/octet-stream',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

/* ------------------------------------------------------------------ */
/* 在线道场：房间 / 排队 / 蒲团（纯内存，进程重启即清空）                */
/* ------------------------------------------------------------------ */

const ROOM_MAX = Math.max(1, Number(process.env.ROOM_MAX || 30));   // 同时在殿人数上限
const ROOM_IDLE_MS = 20000;      // 无 SSE 且无心跳多久判定掉线
const ROOM_DROP_GRACE = 4000;    // SSE 断开后的重连宽限期
const ROOM_KEEP_MS = 20 * 60e3;  // 离开后形象保留 20 分钟，再彻底清除
const TICK_MS = 120;             // 位置快照广播间隔

const LAMP_N = 20;               // 蒲团两侧各 10 盏
const LAMP_MS = 3 * 60e3;        // 点亮后 3 分钟渐灭

const room = {
  nextId: 1,
  users: new Map(),      // id -> user
  byToken: new Map(),    // token -> user
  queue: [],             // 等待中的 token，先到先得
  seats: new Array(ROOM_MAX).fill(null),   // 蒲团 -> userId
  lamps: new Array(LAMP_N).fill(0),        // 每盏灯的到期时间戳（0 = 未点亮）
};

/* 每盏灯还剩多少毫秒（0 = 灭），前端按这个本地倒计时 */
function lampsRest() {
  const now = Date.now();
  return room.lamps.map((until) => (until > now ? until - now : 0));
}

const POSE = { kneel: 0, idle: 1, walk: 2, bow: 3 };

function admittedCount() {
  let n = 0;
  for (const u of room.users.values()) if (u.admitted && !u.gone) n++;
  return n;
}
function firstFreeSeat() {
  for (let i = 0; i < room.seats.length; i++) if (room.seats[i] == null) return i;
  return -1;
}
function queuePos(u) {
  const i = room.queue.indexOf(u.token);
  return i < 0 ? 0 : i + 1;
}
function sseWrite(u, payload) {
  if (!u.res) return;
  try { u.res.write(payload); } catch { u.res = null; }
}
function sendEvent(u, obj) {
  sseWrite(u, 'data: ' + JSON.stringify(obj) + '\n\n');
}
function broadcast(obj) {
  const payload = 'data: ' + JSON.stringify(obj) + '\n\n';
  for (const u of room.users.values()) if (u.admitted) sseWrite(u, payload);
}
function snapshotPayload() {
  const list = [];
  for (const u of room.users.values()) {
    if (!u.admitted) continue;
    list.push([u.id, +u.x.toFixed(2), +u.y.toFixed(2), +u.z.toFixed(2), +u.ry.toFixed(2), u.pose, u.name]);
  }
  return 'data: ' + JSON.stringify({ t: 's', u: list, s: room.seats, n: list.length, m: ROOM_MAX }) + '\n\n';
}
function namesMap() {
  const o = {};
  for (const u of room.users.values()) if (u.admitted) o[u.id] = u.name;
  return o;
}

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  // 去掉控制字符与零宽字符，压缩空白，限 12 字
  const s = raw.replace(/[\u0000-\u001f\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, 12).join('');
}

/* 留言文本清洗：去掉控制字符与零宽字符；keepLines 时保留换行（正文要分行） */
function cleanText(raw, max = 200, keepLines = false) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\ufeff]/g, '');
  s = keepLines
    ? s.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
    : s.replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, max).join('');
}

/* 留言限流：同一 IP 每分钟最多 3 条、每小时最多 12 条 */
const MSG_PER_MIN = 3;
const MSG_PER_HOUR = 12;
const msgHits = new Map();   // ip -> [ts, ...]
function msgRate(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const arr = (msgHits.get(key) || []).filter((t) => now - t < 3600e3);
  const lastMin = arr.filter((t) => now - t < 60e3);
  if (lastMin.length >= MSG_PER_MIN) {
    const wait = Math.max(1, Math.ceil((60e3 - (now - Math.min(...lastMin))) / 1000));
    msgHits.set(key, arr);
    return { ok: false, wait };
  }
  if (arr.length >= MSG_PER_HOUR) {
    const wait = Math.max(1, Math.ceil((3600e3 - (now - Math.min(...arr))) / 1000));
    msgHits.set(key, arr);
    return { ok: false, wait };
  }
  arr.push(now);
  msgHits.set(key, arr);
  if (msgHits.size > 4000) {
    for (const [k, v] of msgHits) if (!v.length || now - v[v.length - 1] > 3600e3) msgHits.delete(k);
  }
  return { ok: true };
}

/* 许愿限流：同一 IP 每分钟 2 条、每小时 20 条（比留言宽松，一人可能替全家许） */
const wishHits = new Map();
function wishRate(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const arr = (wishHits.get(key) || []).filter((t) => now - t < 3600e3);
  const lastMin = arr.filter((t) => now - t < 60e3);
  if (lastMin.length >= 2) {
    const wait = Math.max(1, Math.ceil((60e3 - (now - Math.min(...lastMin))) / 1000));
    wishHits.set(key, arr);
    return { ok: false, wait };
  }
  if (arr.length >= 20) {
    const wait = Math.max(1, Math.ceil((3600e3 - (now - Math.min(...arr))) / 1000));
    wishHits.set(key, arr);
    return { ok: false, wait };
  }
  arr.push(now);
  wishHits.set(key, arr);
  if (wishHits.size > 4000) {
    for (const [k, v] of wishHits) if (!v.length || now - v[v.length - 1] > 3600e3) wishHits.delete(k);
  }
  return { ok: true };
}

/* ================= 签筒：道家二十四签 =================
   签文按传统灵签体例自撰（七言四句 + 解曰），不袭任何一家签谱。
   一日一签由前端记在 localStorage，服务端只负责从签筒里摇一支出来。 */
const LOTS = [
  { no: 1, level: '上上', title: '紫气东来',
    poem: ['紫气东来满院春', '丹炉火候正逢辰', '莫嫌九转工夫缓', '自有青鸾报好音'],
    read: '所求之事渐入佳境。守正待时，不必催促，火候到了自然成。' },
  { no: 2, level: '上吉', title: '松间明月',
    poem: ['松间明月照空山', '一径苔痕未可攀', '忽有清风吹叶落', '方知大道在当前'],
    read: '不必远求，眼前即是。所问的人与事，近处自有应验。' },
  { no: 3, level: '中吉', title: '云开见鹤',
    poem: ['云开忽见九皋禽', '振羽何曾择故林', '若问前程何处是', '一江春水自浮沉'],
    read: '去处自有定数。随缘而行，勿与人强争先后。' },
  { no: 4, level: '中平', title: '石上清泉',
    poem: ['石上清泉日夜流', '不争先后自悠悠', '有人欲问源头事', '只在此山深处求'],
    read: '事在积累，急则无功。宜静守，宜读书养气。' },
  { no: 5, level: '上上', title: '钟鸣晓月',
    poem: ['晓月犹悬古观钟', '一声敲彻五更风', '十年面壁无人问', '此日开门万象通'],
    read: '久困将通。前功不可弃，必有回响，且待时至。' },
  { no: 6, level: '中吉', title: '炉中丹熟',
    poem: ['炉中丹熟火初温', '莫向他人问浅深', '九转自成还自用', '何须更觅水中金'],
    read: '自家有宝，勿信外言。此事宜自信自立，不必求人点头。' },
  { no: 7, level: '中平', title: '竹影扫阶',
    poem: ['竹影扫阶尘不动', '月轮穿海水无痕', '世间多少忙人事', '输与山翁一榻温'],
    read: '外扰虽多，此心不动则安。少应酬，多安睡。' },
  { no: 8, level: '下下', title: '逆风张帆',
    poem: ['逆风张帆欲何之', '浪打孤舟力已疲', '且向芦花深处泊', '待他潮信再开时'],
    read: '时运未至。宜退守收帆，切勿强行，待潮信再动。' },
  { no: 9, level: '上吉', title: '鹤驾云来',
    poem: ['鹤驾云来自九天', '青童持简下琼筵', '所祈已注长生录', '只待心香一炷燃'],
    read: '所求有应，唯在诚敬。宜行善事，功德自随。' },
  { no: 10, level: '中吉', title: '一炷心香',
    poem: ['一炷心香透九霄', '不须钟鼓不须饶', '但能方寸无欺处', '自有神明暗里招'],
    read: '以诚为本，不必多礼。所问之事，先问自己是否坦然。' },
  { no: 11, level: '中平', title: '溪桥独步',
    poem: ['溪桥独步晚风凉', '隔岸人家灯火黄', '欲渡且须寻旧路', '莫因水浅便轻量'],
    read: '路虽熟，亦须谨慎。勿轻信人言，勿轻下决断。' },
  { no: 12, level: '上上', title: '玉井莲开',
    poem: ['玉井莲开十丈花', '香风吹满玉皇家', '此中自有长生诀', '不向人间问丹砂'],
    read: '大吉。所求如意，然须自修，福不是求来的，是养出来的。' },
  { no: 13, level: '中吉', title: '云水相逢',
    poem: ['云水相逢信有缘', '一樽还酹古坛前', '明朝各向天涯去', '留得清风满目前'],
    read: '聚散有缘。宜惜当下之人，莫问来日之远。' },
  { no: 14, level: '中平', title: '古木寒鸦',
    poem: ['古木寒鸦噪晚晴', '空阶落叶自纵横', '莫将闲事萦心上', '一枕清风梦自平'],
    read: '闲事勿扰心。放下即安，不必事事辩明。' },
  { no: 15, level: '下下', title: '灯尽油干',
    poem: ['灯尽油干夜未央', '强支残焰照空堂', '不如及早添新火', '莫待更阑倍惨伤'],
    read: '力已竭。宜止、宜改、宜换一条路，切勿硬撑到底。' },
  { no: 16, level: '上吉', title: '春雷启蛰',
    poem: ['春雷一动万蛰惊', '枯木枝头渐有萌', '莫道今冬无限冷', '阳和只在片时生'],
    read: '转机将至。眼前之冷非终局，稍待即发。' },
  { no: 17, level: '中吉', title: '一叶知秋',
    poem: ['一叶知秋未觉寒', '西风先到白云端', '劝君早作归家计', '莫待霜深行路难'],
    read: '宜早作打算。见微知著，勿拖到难处再动。' },
  { no: 18, level: '上上', title: '丹凤朝阳',
    poem: ['丹凤朝阳振彩翎', '梧桐枝上宿明星', '人间万事从今顺', '一炷清香达帝庭'],
    read: '诸事顺遂。宜进不宜退，此时开口，多有应者。' },
  { no: 19, level: '中平', title: '潭底潜龙',
    poem: ['潭底潜龙未可窥', '风云未会且藏机', '一朝雷雨连天起', '直上青霄万里飞'],
    read: '时机未至。宜藏器待时，此时露面反招损。' },
  { no: 20, level: '中吉', title: '山高水长',
    poem: ['山高水长路悠悠', '行者何须问尽头', '但得此心无挂碍', '一筇一钵也风流'],
    read: '行则有路。勿忧远近，先走一步再说。' },
  { no: 21, level: '下下', title: '雾锁重关',
    poem: ['雾锁重关不见天', '欲行无路退无田', '且将门户牢关闭', '守到云开月自圆'],
    read: '进退皆难。宜守不宜动，宜省不宜争，静待雾散。' },
  { no: 22, level: '上吉', title: '松鹤延年',
    poem: ['松鹤延年岁月长', '一炉香火一炉霜', '所求不在荣华事', '只愿身心两安康'],
    read: '主安康。所问多是身心之事，吉。宜早睡，宜少忧。' },
  { no: 23, level: '中吉', title: '钟鼓齐鸣',
    poem: ['钟鼓齐鸣动九天', '十方善信共朝元', '同心便作通天路', '何必孤身问独行'],
    read: '宜合众力。此事不必独断，找人商量反有成。' },
  { no: 24, level: '中平', title: '月落乌啼',
    poem: ['月落乌啼霜满天', '孤灯一点照残篇', '功名自有来时路', '莫向寒窗叹不眠'],
    read: '辛苦有时，功名有分。勿躁，勿自弃。' },
];

/* 摇签限流：同一 IP 每分钟 10 次，够一个人反复看，也挡得住脚本 */
const lotHits = new Map();
function lotAllowed(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const arr = (lotHits.get(key) || []).filter((t) => now - t < 60e3);
  if (arr.length >= 10) { lotHits.set(key, arr); return false; }
  arr.push(now);
  lotHits.set(key, arr);
  if (lotHits.size > 4000) {
    for (const [k, v] of lotHits) if (!v.length || now - v[v.length - 1] > 60e3) lotHits.delete(k);
  }
  return true;
}
function lotDraw() {
  const l = LOTS[Math.floor(Math.random() * LOTS.length)];
  return { ...l, poem: l.poem.slice(), date: new Date().toISOString().slice(0, 10) };
}

function roomJoin(name, prevToken) {
  pruneRoom();
  const old = prevToken ? room.byToken.get(String(prevToken)) : null;
  if (old) {
    /* 带着旧令牌回来：原地复活，形象不重生、席位不丢，也不留一具幽灵。
       若旧页面还挂着流，直接顶掉（同一个人开两个标签页时以最新为准）。 */
    const admitted = admittedCount() < ROOM_MAX || (old.admitted && !old.gone);
    if (old.res) { try { old.res.end(); } catch { /* 已断 */ } old.res = null; }
    old.gone = false;
    old.goneAt = 0;
    old.admitted = admitted;
    old.name = name || old.name;
    old.lastSeen = Date.now();
    old.joinedAt = Date.now();
    old.dropTimer = null;
    room.byToken.delete(old.token);
    old.token = randomUUID();
    room.byToken.set(old.token, old);
    const qi = room.queue.indexOf(old.token);
    if (qi >= 0) room.queue.splice(qi, 1);
    if (!admitted && !room.queue.includes(old.token)) room.queue.push(old.token);
    if (process.env.ROOM_LOG) console.log(`[room~] #${old.id} ${old.name} revived admitted=${admitted}`);
    return old;
  }
  const token = randomUUID();
  const id = room.nextId++;
  const admitted = admittedCount() < ROOM_MAX;
  const u = {
    id, token, name, admitted,
    x: 0, y: 1.1, z: -2.6, ry: Math.PI, pose: POSE.idle,
    seat: null, res: null, lastSeen: Date.now(), joinedAt: Date.now(), dropTimer: null,
    gone: false, goneAt: 0,
  };
  room.users.set(id, u);
  room.byToken.set(token, u);
  if (!admitted) room.queue.push(token);
  if (process.env.ROOM_LOG) console.log(`[room+] #${id} ${name} admitted=${admitted} online=${admittedCount()}`);
  return u;
}

function releaseSeat(u) {
  if (u.seat != null) {
    if (room.seats[u.seat] === u.id) room.seats[u.seat] = null;
    u.seat = null;
  }
}

function roomRemove(u, why) {
  if (!u) return;
  if (process.env.ROOM_LOG) console.log(`[room-] #${u.id} ${u.name} ${why || ''}`);
  const wasAdmitted = u.admitted;
  releaseSeat(u);
  const qi = room.queue.indexOf(u.token);
  if (qi >= 0) room.queue.splice(qi, 1);
  room.users.delete(u.id);
  room.byToken.delete(u.token);
  if (u.dropTimer) { clearTimeout(u.dropTimer); u.dropTimer = null; }
  try { u.res?.end(); } catch { /* 已断 */ }
  if (wasAdmitted) {
    broadcast({ t: 'leave', id: u.id });
    admitNext();
    pushQueuePositions();
  } else {
    pushQueuePositions();
  }
}

/* 人走了，形象先留在原处：标记 gone、断开 SSE、让出在线名额，
   蒲团与坐标都保持不动，20 分钟后由 pruneRoom 真正清除。 */
function parkUser(u, why) {
  if (!u || u.gone) return;
  if (u.dropTimer) { clearTimeout(u.dropTimer); u.dropTimer = null; }
  u.gone = true;
  u.goneAt = Date.now();
  try { u.res?.end(); } catch { /* 已断 */ }
  u.res = null;
  if (process.env.ROOM_LOG) console.log(`[room~] #${u.id} ${u.name} parked ${why || ''} online=${admittedCount()}`);
  admitNext();
  pushQueuePositions();
}

function admitNext() {
  let changed = false;
  while (admittedCount() < ROOM_MAX && room.queue.length) {
    const tk = room.queue.shift();
    const u = room.byToken.get(tk);
    if (!u || u.admitted) continue;
    u.admitted = true;
    u.joinedAt = Date.now();
    u.lastSeen = Date.now();
    changed = true;
    sendEvent(u, { t: 'admit', online: admittedCount(), max: ROOM_MAX, queue: 0 });
    broadcast({ t: 'join', id: u.id, name: u.name });
  }
  return changed;
}

function pushQueuePositions() {
  for (const u of room.users.values()) {
    if (u.admitted) continue;
    sendEvent(u, { t: 'q', pos: queuePos(u), online: admittedCount(), max: ROOM_MAX });
  }
}

function pruneRoom() {
  const now = Date.now();
  for (const u of [...room.users.values()]) {
    // 已离场的形象：满 20 分钟才撤走
    if (u.gone) {
      if (now - u.goneAt > ROOM_KEEP_MS) roomRemove(u, 'kept 20min');
      continue;
    }
    if (u.res) continue;
    if (now - u.lastSeen > ROOM_IDLE_MS) parkUser(u, 'idle');
  }
}

// 位置快照广播
setInterval(() => {
  if (room.users.size === 0) return;
  pruneRoom();
  const payload = snapshotPayload();
  for (const u of room.users.values()) if (u.admitted) sseWrite(u, payload);
}, TICK_MS);

// SSE 心跳，防中间代理掐断
setInterval(() => {
  for (const u of room.users.values()) if (u.res) {
    try { u.res.write(': ping\n\n'); } catch { u.res = null; }
  }
}, 15000);

/* ------------------------------------------------------------------ */
/* 服务                                                                */
/* ------------------------------------------------------------------ */

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;

    // 健康检查（便于平台探活）
    if (path === '/healthz') return json(res, { ok: true, store: store.kind });

    // ---- API ----
    if (path === '/api/enter' && method === 'POST') {
      const body = await readBody(req);
      const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 12) : '';
      if (!name) return fail(res, 'INVALID', '请先取一个法号');
      const id = store.enter(name);
      return json(res, { cultivator_id: id, name });
    }

    if (path === '/api/heartbeat' && method === 'POST') {
      const body = await readBody(req);
      const cid = Number(body?.cultivator_id);
      if (!cid || cid < 1) return fail(res, 'INVALID', 'missing cultivator_id');
      try { store.touch(cid); } catch { /* 老身份已不存在时忽略 */ }
      let online = 1;
      try { online = store.online(); } catch { /* 保持 1 */ }
      return json(res, { online });
    }

    if (path === '/api/practice' && method === 'POST') {
      const body = await readBody(req);
      const cid = Number(body?.cultivator_id);
      const action = typeof body?.action === 'string' ? body.action : '';
      const count = Math.max(0, Math.min(999, Number(body?.count) || 0));
      const minutes = Math.max(0, Math.min(600, Number(body?.minutes) || 0));
      if (!cid || cid < 1 || !['enter', 'sit', 'kowtow', 'beads', 'session_end'].includes(action)) {
        return fail(res, 'INVALID', 'invalid practice payload');
      }
      store.practice(cid, action, count, minutes);
      return json(res, { saved: true });
    }

    /* 单独校验邀请码：首页先验，免得填完法号跳到殿内才发现码不对 */
    if (path === '/api/invite/check' && method === 'POST') {
      const body = await readBody(req);
      const code = normCode(body?.invite);
      if (!INVITE_REQUIRED) return json(res, { ok: true, required: false });
      if (!code) return json(res, { ok: false, reason: 'empty', message: '请填写邀请码' });
      const chk = store.inviteCheck(code);
      if (chk.ok) return json(res, { ok: true, required: true, note: chk.invite.note || '' });
      const msg = { invalid: '邀请码不存在', disabled: '此邀请码已停用', exhausted: '此邀请码已用尽' }[chk.reason]
        || '邀请码不可用';
      return json(res, { ok: false, reason: chk.reason, message: msg });
    }

    if (path === '/api/stats' && method === 'GET') {
      let out = { cultivators: 0, sessions: 0, minutes: 0, online: 0 };
      try { out = store.stats(); } catch { /* 空库 */ }
      return json(res, out);
    }

    /* 访客留言 / 建议：作者简介下方表单提交到这里，后台汇总 */
    if (path === '/api/message' && method === 'POST') {
      const body = await readBody(req);
      // 蜜罐字段：真人看不见，机器人会填，填了就当成功丢掉
      if (cleanText(body?.website, 80)) return json(res, { ok: true, id: 0 });
      const ip = clientIp(req);
      const lim = msgRate(ip);
      if (!lim.ok) return fail(res, 'TOO_MANY', `留言太频繁，请 ${lim.wait} 秒后再试`, 429);

      const name = cleanText(body?.name, 24);
      const contact = cleanText(body?.contact, 64);
      const content = cleanText(body?.content, 600, true);
      const page = ['home', 'temple'].includes(body?.from) ? body.from : 'other';
      if (Array.from(content).length < 2) return fail(res, 'EMPTY', '写两句再发吧', 400);

      let id = 0;
      try {
        id = store.messageCreate({
          name, contact, content, page, ip,
          ua: String(req.headers['user-agent'] || '').slice(0, 240),
        });
      } catch (e) {
        console.warn('[message] 写入失败：' + (e && e.message));
        return fail(res, 'STORE', '留言没能存下，稍后再试', 503);
      }
      return json(res, { ok: true, id });
    }

    if (path === '/api/room/join' && method === 'POST') {
      const body = await readBody(req);
      const name = cleanName(body?.name);
      if (!name) return fail(res, 'NO_NAME', '请先取一个法号', 400);

      /* 邀请码暂时下线：留个法号即可入殿。机制保留在 INVITE_REQUIRED 背后，随时可恢复。 */
      let invite = null;
      if (INVITE_REQUIRED) {
        const code = normCode(body?.invite);
        if (!code) return fail(res, 'INVITE_REQUIRED', '请填写邀请码', 403);
        const chk = store.inviteCheck(code);
        if (!chk.ok) {
          const msg = { invalid: '邀请码不存在', disabled: '此邀请码已停用', exhausted: '此邀请码已用尽' }[chk.reason]
            || '邀请码不可用';
          return fail(res, 'INVITE_' + String(chk.reason).toUpperCase(), msg, 403);
        }
        invite = chk.invite;
      }

      const u = roomJoin(name, typeof body?.prev === 'string' ? body.prev : '');
      try { store.enter(name); } catch { /* 统计失败不影响进场 */ }
      if (invite) {
        try {
          store.inviteUse(invite.code, {
            name, ip: clientIp(req),
            ua: req.headers['user-agent'] || '',
            referer: req.headers['referer'] || '',
          });
        } catch { /* 记流水失败不影响进场 */ }
      }
      return json(res, {
        token: u.token, id: u.id, admitted: u.admitted, name: u.name,
        online: admittedCount(), max: ROOM_MAX, pos: queuePos(u),
      });
    }

    /* ---- 管理后台：邀请码 ---- */
    if (path.startsWith('/api/admin/')) {
      const locked = adminLockedFor(req);
      if (locked) return fail(res, 'LOCKED', `口令错误次数过多，请 ${locked} 秒后再试`, 429);
      if (!adminAuthed(req, url)) {
        adminNoteFail(req);
        return fail(res, 'NO_AUTH', '管理口令不对', 401);
      }

      if (path === '/api/admin/ping') {
        return json(res, { ok: true, defaultToken: ADMIN_DEFAULT, required: INVITE_REQUIRED });
      }

      if (path === '/api/admin/invites' && method === 'GET') {
        return json(res, {
          invites: store.inviteList(),
          stats: store.inviteStats(),
          required: INVITE_REQUIRED,
          room: { online: admittedCount(), max: ROOM_MAX },
        });
      }

      if (path === '/api/admin/invites' && method === 'POST') {
        const body = await readBody(req);
        const n = Math.max(1, Math.min(30, Number(body?.count) || 1));
        const note = String(body?.note || '').slice(0, 80);
        const channel = String(body?.channel || '').slice(0, 40);
        const maxUses = Math.max(0, Number(body?.maxUses) || 0);
        const want = normCode(body?.code);
        const out = [];
        for (let i = 0; i < n; i++) {
          let ok = false, code = '';
          for (let t = 0; t < 6 && !ok; t++) {
            code = (want && n === 1 && t === 0) ? want : makeInviteCode(6);
            ok = store.inviteCreate({ code, note, channel, maxUses });
            if (!ok && want && n === 1) break;
          }
          if (!ok) return fail(res, 'DUP', '邀请码已存在：' + code, 409);
          out.push(code);
        }
        return json(res, { created: out });
      }

      if (path === '/api/admin/invites/update' && method === 'POST') {
        const body = await readBody(req);
        const ok = store.inviteUpdate(body?.code, {
          disabled: body?.disabled, maxUses: body?.maxUses, note: body?.note, channel: body?.channel,
        });
        if (!ok) return fail(res, 'NOT_FOUND', '没有这个邀请码', 404);
        return json(res, { ok: true });
      }

      if (path === '/api/admin/invites/delete' && method === 'POST') {
        const body = await readBody(req);
        const ok = store.inviteDelete(body?.code);
        if (!ok) return fail(res, 'NOT_FOUND', '没有这个邀请码', 404);
        return json(res, { ok: true });
      }

      /* ---- 管理后台：访客留言 ---- */
      if (path === '/api/admin/messages' && method === 'GET') {
        const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get('limit')) || 300));
        return json(res, {
          list: store.messageList(limit),
          stats: store.messageStats(),
        });
      }

      if (path === '/api/admin/messages/handled' && method === 'POST') {
        const body = await readBody(req);
        const ok = store.messageHandle(body?.id, body?.handled !== false);
        if (!ok) return fail(res, 'NOT_FOUND', '没有这条留言', 404);
        return json(res, { ok: true });
      }

      if (path === '/api/admin/messages/delete' && method === 'POST') {
        const body = await readBody(req);
        const ok = store.messageDelete(body?.id);
        if (!ok) return fail(res, 'NOT_FOUND', '没有这条留言', 404);
        return json(res, { ok: true });
      }

      /* 导出 CSV：带 BOM，Excel 直接打开不乱码 */
      if (path === '/api/admin/messages/export' && method === 'GET') {
        const PAGENAME = { home: '首页', temple: '殿内', other: '其他' };
        const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
        const rows = [['序号', '时间(UTC)', '称呼', '联系方式', '留言内容', '来源', 'IP']];
        for (const m of store.messageList(1000)) {
          rows.push([m.id, m.created_at, m.name, m.contact, m.content,
            PAGENAME[m.page] || m.page || '', m.ip]);
        }
        const csv = '\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n';
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="heqi-messages-${stamp}.csv"`,
          'Cache-Control': 'no-store',
        });
        return res.end(csv);
      }

      /* ---- 管理后台：访问统计（只读） ---- */
      if (path === '/api/admin/visits' && method === 'GET') {
        const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days')) || 14));
        return json(res, store.visitStats(days));
      }

      /* ---- 管理后台：许愿箱 ---- */
      if (path === '/api/admin/wishes' && method === 'GET') {
        const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get('limit')) || 300));
        return json(res, {
          list: store.wishList(limit),
          stats: store.wishStats(),
        });
      }

      if (path === '/api/admin/wishes/delete' && method === 'POST') {
        const wb = await readBody(req);
        const id = Number(wb?.id);
        if (!Number.isInteger(id) || id <= 0) return fail(res, 'INVALID', 'bad id', 400);
        const n = store.wishDelete(id);
        if (!n) return fail(res, 'NOT_FOUND', '没有这条愿望', 404);
        return json(res, { ok: true, removed: n });
      }

      if (path === '/api/admin/wishes/export' && method === 'GET') {
        const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
        const rows = [['序号', 'UUID', '时间(UTC)', '署名', '愿望内容', 'IP']];
        for (const w of store.wishList(2000)) {
          rows.push([w.id, w.uuid, w.created_at, w.name, w.content, w.ip]);
        }
        const csv = '\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n';
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="heqi-wishes-${stamp}.csv"`,
          'Cache-Control': 'no-store',
        });
        return res.end(csv);
      }

      return fail(res, 'NOT_FOUND', 'no such admin api', 404);
    }

    if (path === '/api/room/stream' && method === 'GET') {
      const token = url.searchParams.get('token') || '';
      const u = room.byToken.get(token);
      if (!u) return fail(res, 'NO_SESSION', '会话已失效，请重新入殿', 401);
      if (u.dropTimer) { clearTimeout(u.dropTimer); u.dropTimer = null; }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(': connected\n\n');
      if (process.env.ROOM_LOG) console.log(`[sse+] #${u.id} ${u.name}`);
      if (u.res && u.res !== res) { try { u.res.end(); } catch { /* ignore */ } }
      u.res = res;
      u.lastSeen = Date.now();
      const list = [];
      for (const x of room.users.values()) {
        if (!x.admitted) continue;
        list.push([x.id, +x.x.toFixed(2), +x.y.toFixed(2), +x.z.toFixed(2), +x.ry.toFixed(2), x.pose]);
      }
      sendEvent(u, {
        t: 'hello', id: u.id, admitted: u.admitted, name: u.name,
        online: admittedCount(), max: ROOM_MAX, qpos: queuePos(u),
        seats: room.seats, names: namesMap(), u: list, lamps: lampsRest(),
      });
      req.on('close', () => {
        if (process.env.ROOM_LOG) console.log(`[sse-] #${u.id} ${u.name}`);
        if (u.res !== res) return;
        u.res = null;
        u.lastSeen = Date.now();
        u.dropTimer = setTimeout(() => {
          u.dropTimer = null;
          if (!u.res) parkUser(u, 'stream closed');
        }, ROOM_DROP_GRACE);
      });
      return;
    }

    if (path === '/api/room/state' && method === 'POST') {
      const body = await readBody(req);
      const u = room.byToken.get(body?.token);
      if (!u || !u.admitted) return fail(res, 'NO_SESSION', 'not admitted', 401);
      const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
      u.x = Math.max(-60, Math.min(60, num(body.x, u.x)));
      u.y = Math.max(-5, Math.min(40, num(body.y, u.y)));
      u.z = Math.max(-60, Math.min(60, num(body.z, u.z)));
      u.ry = num(body.ry, u.ry);
      const p = Number(body.pose);
      u.pose = p >= 0 && p <= 3 ? p : u.pose;
      u.lastSeen = Date.now();
      return json(res, { ok: true, online: admittedCount() });
    }

    if (path === '/api/room/seat' && method === 'POST') {
      const body = await readBody(req);
      const u = room.byToken.get(body?.token);
      if (!u || !u.admitted) {
        if (process.env.ROOM_LOG) console.log(`[seat-401] token=${String(body?.token).slice(0, 8)}`);
        return fail(res, 'NO_SESSION', 'not admitted', 401);
      }
      u.lastSeen = Date.now();
      const raw = body?.seat;
      if (raw === null || raw === undefined) { releaseSeat(u); return json(res, { ok: true, seat: null }); }
      const s = Number(raw);
      if (!Number.isInteger(s) || s < 0 || s >= room.seats.length) return fail(res, 'INVALID', 'bad seat');
      if (room.seats[s] != null && room.seats[s] !== u.id) {
        if (process.env.ROOM_LOG) console.log(`[seat-x] #${u.id} ${u.name} ${s} taken by #${room.seats[s]}`);
        return json(res, { ok: false, reason: 'taken', seat: s, owner: room.seats[s] });
      }
      releaseSeat(u);
      room.seats[s] = u.id;
      u.seat = s;
      if (process.env.ROOM_LOG) console.log(`[seat+] #${u.id} ${u.name} -> ${s}`);
      return json(res, { ok: true, seat: s });
    }

    if (path === '/api/room/lamp' && method === 'POST') {
      const body = await readBody(req);
      const u = room.byToken.get(body?.token);
      if (!u || !u.admitted || u.gone) return fail(res, 'NO_SESSION', 'not admitted', 401);
      const i = Number(body?.index);
      if (!Number.isInteger(i) || i < 0 || i >= LAMP_N) return fail(res, 'INVALID', 'bad lamp', 400);
      const now = Date.now();
      if (room.lamps[i] <= now) {
        room.lamps[i] = now + LAMP_MS;
        broadcast({ t: 'lamps', rest: lampsRest() });
      }
      u.lastSeen = now;
      return json(res, { ok: true, index: i, rest: lampsRest() });
    }

    /* 许愿：香案上的宝箱，署名与愿望一起入库，带 uuid 便于对账 */
    if (path === '/api/wish' && method === 'POST') {
      const body = await readBody(req);
      if (cleanText(body?.website, 80)) return json(res, { ok: true, uuid: '' });   // 蜜罐
      const ip = clientIp(req);
      const lim = wishRate(ip);
      if (!lim.ok) return fail(res, 'TOO_MANY', `许愿太频繁，请 ${lim.wait} 秒后再试`, 429);
      const name = cleanText(body?.name, 24);
      const content = cleanText(body?.content, 300, true);
      if (Array.from(content).length < 2) return fail(res, 'EMPTY', '愿望还没写呢', 400);
      const uuid = randomUUID();
      try {
        store.wishCreate({ uuid, name, content, ip, ua: String(req.headers['user-agent'] || '').slice(0, 240) });
      } catch (e) {
        console.warn('[wish] 写入失败：' + (e && e.message));
        return fail(res, 'STORE', '愿望没能投进箱子，稍后再试', 503);
      }
      return json(res, { ok: true, uuid });
    }

    /* 抽签：香案旁的签筒，摇一支当日签 */
    if (path === '/api/lot' && method === 'POST') {
      if (!lotAllowed(clientIp(req))) return fail(res, 'TOO_MANY', '摇得太急，歇一歇再摇', 429);
      return json(res, lotDraw());
    }

    if (path === '/api/room/leave' && method === 'POST') {
      const body = await readBody(req);
      const u = room.byToken.get(body?.token);
      if (u) parkUser(u, 'leave');
      return json(res, { ok: true });
    }

    if (path === '/api/room/stat' && method === 'GET') {
      return json(res, {
        online: admittedCount(),
        max: ROOM_MAX,
        waiting: room.queue.length,
        seats: room.seats.filter((v) => v != null).length,
        inviteRequired: INVITE_REQUIRED,
        users: [...room.users.values()].map((u) => ({
          id: u.id, name: u.name, admitted: u.admitted, seat: u.seat,
          pose: u.pose, hasStream: !!u.res,
        })),
      });
    }

    if (path.startsWith('/api')) return fail(res, 'NOT_FOUND', 'not found', 404);

    // ---- 静态文件 ----
    let file = path === '/' ? '/index.html' : path;
    // Windows 下 normalize 会把分隔符换成反斜杠，后面的 startsWith('/assets/') 判断就全失效了，
    // 统一转回正斜杠再比对（join 仍能吃正斜杠）。
    file = normalize(file).replace(/^(\.\.[/\\])+/, '').replace(/\\/g, '/');
    if (file.includes('..')) return fail(res, 'NOT_FOUND', 'not found', 404);
    try {
      const abs = join(PUBLIC_DIR, file);
      const st = await stat(abs);
      if (!st.isFile()) throw new Error('not a file');

      const ext = extname(file).toLowerCase();
      const type = MIME[ext] || 'application/octet-stream';
      const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;

      // 缓存策略：vendor 带版本目录可长缓存；assets 里的模型/贴图/音频很大且很少改，给 7 天；
      // 入口 html 必须每次校验（发版即生效）。
      let cache;
      if (file.startsWith('/vendor/')) cache = 'public, max-age=31536000, immutable';
      else if (file.startsWith('/assets/')) cache = 'public, max-age=604800';
      else if (ext === '.html') cache = 'no-cache';
      else cache = 'public, max-age=3600';

      // 条件请求：命中则 304，省掉整包重传（配合上面的 max-age，二次进入几乎零流量）
      const inm = req.headers['if-none-match'];
      if (inm && inm === etag && !req.headers.range) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': cache });
        return res.end();
      }

      // Range 支持：音频拖拽/接续播放需要（否则 currentTime 赋值会被丢弃）。
      // 注意只看原文件，压缩副本不支持 Range（音频本身不压缩，不受影响）。
      const range = req.headers.range;
      const m = range && /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (m) {
        const buf = await readFile(abs);
        let start = m[1] === '' ? null : Number(m[1]);
        let end = m[2] === '' ? null : Number(m[2]);
        if (start === null && end !== null) {           // bytes=-N 末尾 N 字节
          start = Math.max(0, buf.length - end);
          end = buf.length - 1;
        } else {
          if (start === null) start = 0;
          if (end === null || end >= buf.length) end = buf.length - 1;
        }
        if (start > end || start >= buf.length) {
          res.writeHead(416, { 'Content-Range': `bytes */${buf.length}`, 'Accept-Ranges': 'bytes' });
          return res.end();
        }
        res.writeHead(206, {
          'Content-Type': type,
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${buf.length}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': cache,
          ETag: etag,
        });
        return res.end(buf.subarray(start, end + 1));
      }

      // 预压缩副本：构建时用 brotli -q11 / gzip -9 生成 .br / .gz，命中就直接发，
      // 线上零压缩 CPU。没有副本的类型（jpg/webp/mp3）走原文件。
      // 关键：副本必须比源文件新，否则改完源文件忘了重新压，线上会一直发旧内容。
      const fresh = async (p) => {
        try { return (await stat(p)).mtimeMs >= st.mtimeMs; } catch { return false; }
      };
      const ae = String(req.headers['accept-encoding'] || '');
      let enc = null, body = null;
      if (/\bbr\b/.test(ae) && (await fresh(abs + '.br'))) {
        body = await readFile(abs + '.br'); enc = 'br';
      } else if (/\bgzip\b/.test(ae) && (await fresh(abs + '.gz'))) {
        body = await readFile(abs + '.gz'); enc = 'gzip';
      }

      const headers = {
        'Content-Type': type,
        'Cache-Control': cache,
        ETag: etag,
        Vary: 'Accept-Encoding',
        'Accept-Ranges': 'bytes',
      };
      if (enc) {
        headers['Content-Encoding'] = enc;
        headers['Content-Length'] = body.length;
      } else {
        body = await readFile(abs);
        headers['Content-Length'] = body.length;
      }
      res.writeHead(200, headers);
      res.end(body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>404</title>'
        + '<body style="font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0;background:#0d0b09;color:#d9c9a3">'
        + '<div style="text-align:center"><h1 style="font-weight:400;letter-spacing:.2em">小院无此门</h1>'
        + '<p><a href="/" style="color:#c9a227">回到山门</a></p></div></body>');
    }
  } catch (e) {
    fail(res, 'SERVER_ERROR', '小院暂不可用，请稍后再试', 500);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`和气小院 · 线上道场 已启动: http://${HOST}:${PORT}  (static: ${PUBLIC_DIR})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { server.close(); } catch {} process.exit(0); });
}
