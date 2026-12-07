/* 把 data-export/*.json 合并进 data.db（可重复跑，按业务键去重，不会重复插入）。
   用法：node tools/sync-from-export.mjs [--dry]
   场景：临上线前又有人许愿/留言，重新 export-prod 后再 sync 一次。
*/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = path.join(ROOT, 'data-export');
const DRY = process.argv.includes('--dry');
const read = (n) => {
  const p = path.join(EX, n + '.json');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
};

const db = new DatabaseSync(path.join(ROOT, 'data.db'));
const stat = { wishes: 0, messages: 0, invites: 0, uses: 0, cultivators: 0, logs: 0 };

db.exec('BEGIN');
try {
  /* 愿望：uuid 唯一 */
  const w = read('wishes');
  for (const x of (w && (w.list || [])) || []) {
    if (db.prepare('SELECT 1 FROM wishes WHERE uuid=?').get(x.uuid)) continue;
    db.prepare(`INSERT INTO wishes (uuid,name,content,ip,ua,created_at) VALUES (?,?,?,?,?,?)`)
      .run(x.uuid, x.name || '', x.content, x.ip || '', x.ua || '', x.created_at);
    stat.wishes++;
  }

  /* 留言：同人同分钟同内容视为同一条 */
  const m = read('messages');
  for (const x of (m && (m.list || [])) || []) {
    const dup = db.prepare(`SELECT 1 FROM messages WHERE created_at=? AND content=? AND IFNULL(name,'')=?`)
      .get(x.created_at, x.content, x.name || '');
    if (dup) continue;
    db.prepare(`INSERT INTO messages (name,contact,content,page,ip,ua,handled,created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(x.name || '', x.contact || '', x.content, x.page || '', x.ip || '', x.ua || '', x.handled ? 1 : 0, x.created_at);
    stat.messages++;
  }

  /* 邀请码：按 code 更新用量，没有就补 */
  const inv = read('invites');
  const invites = (inv && inv.invites) || [];
  for (const v of invites) {
    const cur = db.prepare('SELECT id,uses FROM invites WHERE code=?').get(v.code);
    if (cur) {
      db.prepare('UPDATE invites SET uses=?, last_used_at=?, disabled=? WHERE id=?')
        .run(Math.max(cur.uses, v.uses || 0), v.last_used_at || null, v.disabled ? 1 : 0, cur.id);
    } else {
      db.prepare(`INSERT INTO invites (code,note,channel,max_uses,uses,disabled,created_at,last_used_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(v.code, v.note || '', v.channel || '', v.max_uses || 0,
        v.uses || 0, v.disabled ? 1 : 0, v.created_at, v.last_used_at || null);
      stat.invites++;
    }
  }
  const code2id = new Map(db.prepare('SELECT code,id FROM invites').all().map((x) => [x.code, x.id]));

  /* 邀请码使用记录：同码同人同时间只留一条 */
  const uses = (inv && inv.stats && inv.stats.recent) || [];
  for (const u of uses) {
    const id = code2id.get(u.code);
    if (!id) continue;
    if (db.prepare('SELECT 1 FROM invite_uses WHERE code=? AND created_at=? AND IFNULL(name,\'\')=?')
      .get(u.code, u.created_at, u.name || '')) continue;
    db.prepare(`INSERT INTO invite_uses (invite_id,code,name,ip,ua,referer,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(id, u.code, u.name || '', u.ip || '', u.ua || '', u.referer || '', u.created_at);
    stat.uses++;
  }

  /* 入殿日志：先按法号补修行者，再按 (人, 动作, 时间) 去重插日志 */
  const vs = read('visits');
  const recent = (vs && vs.recent) || [];
  const name2id = new Map(db.prepare('SELECT name,id FROM cultivators').all().map((x) => [x.name, x.id]));
  const insC = db.prepare('INSERT INTO cultivators (name,created_at,last_seen) VALUES (?,?,?)');
  const insP = db.prepare('INSERT INTO practice_log (cultivator_id,action,count,minutes,created_at) VALUES (?,?,?,?,?)');
  for (const v of recent.slice().reverse()) {
    const nm = v.name || '(未署名)';
    let id = name2id.get(nm);
    if (!id) {
      id = Number(insC.run(nm, v.created_at, v.created_at).lastInsertRowid);
      name2id.set(nm, id);
      stat.cultivators++;
    }
  }
  for (const v of recent) {
    const id = name2id.get(v.name || '(未署名)');
    if (db.prepare('SELECT 1 FROM practice_log WHERE cultivator_id=? AND action=? AND created_at=?')
      .get(id, v.action, v.created_at)) continue;
    insP.run(id, v.action, Number(v.count) || 1, Number(v.minutes) || 0, v.created_at);
    stat.logs++;
  }

  if (DRY) { db.exec('ROLLBACK'); console.log('[dry] 未写入，将新增：', stat); }
  else { db.exec('COMMIT'); console.log('已合并：', stat); }
} catch (e) {
  db.exec('ROLLBACK');
  console.error('合并失败：', e.message);
  process.exit(1);
}
db.close();
