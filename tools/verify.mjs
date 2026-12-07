/* 迁移包自检：确认库能读、表齐、数据和静态资源都在。
   用法：node tools/verify.mjs
*/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bad = [];
const say = (ok, msg, extra = '') => {
  console.log(`${ok ? ' OK ' : 'FAIL'}  ${msg}${extra ? '  ' + extra : ''}`);
  if (!ok) bad.push(msg);
};

/* Node 版本：低于 22 会静默降级成 JSON 存储，data.db 就不起作用了 */
const major = Number(process.versions.node.split('.')[0]);
say(major >= 22, `Node 版本 ${process.versions.node}（需 >= 22 才用 SQLite）`, major >= 22 ? '' : '请升级 Node');

/* 静态资源 */
for (const f of ['server.mjs', 'package.json',
  'public/index.html', 'public/taoist-temple-courtyard.html', 'public/admin.html',
  'public/vendor/three/three.module.js', 'public/assets/actors/tex', 'public/assets/music']) {
  say(fs.existsSync(path.join(ROOT, f)), `存在 ${f}`);
}

/* 口令文件不进版本库，有或没有都算正常 */
if (fs.existsSync(path.join(ROOT, 'admin.token'))) {
  console.log('  OK   admin.token 存在');
} else if (process.env.ADMIN_TOKEN) {
  console.log('  OK   口令取自环境变量 ADMIN_TOKEN');
} else {
  console.log('  --  未设置口令：将使用兜底值 heqi2026，公网部署前务必改掉');
}

/* 数据库：全新站点没有 data.db 是正常的，首次启动会自动建库 */
const dbPath = path.join(ROOT, 'data.db');
if (!fs.existsSync(dbPath)) {
  console.log('  --  data.db 不存在：全新站点，首次 node server.mjs 会自动建库');
} else {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const one = (sql) => db.prepare(sql).get();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((x) => x.name);
  for (const t of ['cultivators', 'practice_log', 'invites', 'invite_uses', 'messages', 'wishes']) {
    say(tables.includes(t), `表 ${t}`);
  }
  const c = one('SELECT (SELECT COUNT(*) FROM cultivators) cu,(SELECT COUNT(*) FROM practice_log) pl,'
    + "(SELECT COUNT(*) FROM wishes) wi,(SELECT COUNT(*) FROM messages) me,(SELECT COUNT(*) FROM invites) iv,"
    + "(SELECT COUNT(*) FROM invite_uses) iu");
  console.log(`\n数据：修行者 ${c.cu} · 入殿日志 ${c.pl} · 愿望 ${c.wi} · 留言 ${c.me} · 邀请码 ${c.iv} · 使用记录 ${c.iu}`);
  say(one('PRAGMA integrity_check').integrity_check === 'ok', '库完整性');
  const r = one('SELECT MIN(created_at) a, MAX(created_at) b FROM practice_log');
  if (r && r.a) console.log(`日志区间：${r.a} → ${r.b}（UTC）`);
  const orphan = one('SELECT COUNT(*) n FROM practice_log p LEFT JOIN cultivators c ON c.id=p.cultivator_id WHERE c.id IS NULL').n;
  say(orphan === 0, '日志无孤儿记录', `孤儿 ${orphan}`);
  db.close();
}

console.log(bad.length ? `\n有 ${bad.length} 项未通过` : '\n全部通过，可以启动：node server.mjs');
process.exit(bad.length ? 1 : 0);
