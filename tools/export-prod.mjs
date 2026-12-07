/* 从现网后台重新导出一份数据（切走之前再同步一次用）。
   用法：
     HEQI_BASE=https://heqi-courtyard.app.workbuddy.host HEQI_TOKEN=xxxx node tools/export-prod.mjs
   产物：data-export/{wishes,messages,invites,visits}.json
*/
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'data-export');
const BASE = (process.env.HEQI_BASE || '').replace(/\/$/, '');
const TOKEN = process.env.HEQI_TOKEN || '';
const SHARE = process.env.HEQI_SHARE || '';
if (!BASE || !TOKEN) {
  console.error('需要 HEQI_BASE 与 HEQI_TOKEN');
  process.exit(1);
}

const qs = SHARE ? `?sharecode=${SHARE}` : '';
const get = async (p) => {
  const url = `${BASE}${p}${p.includes('?') ? '&' : '?'}${SHARE ? `sharecode=${SHARE}` : ''}`;
  const r = await fetch(url, { headers: { 'x-admin-token': TOKEN } });
  const j = await r.json();
  if (j.code && j.code !== 0) throw new Error(`${p} → ${j.code} ${j.message || ''}`);
  return j.data || j;
};

fs.mkdirSync(OUT, { recursive: true });
const jobs = [
  ['wishes', '/api/admin/wishes?limit=1000'],
  ['messages', '/api/admin/messages?limit=1000'],
  ['invites', '/api/admin/invites'],
  ['visits', '/api/admin/visits?days=90'],
];
for (const [name, p] of jobs) {
  const d = await get(p);
  fs.writeFileSync(path.join(OUT, name + '.json'), JSON.stringify(d, null, 1));
  const n = (d.list || d.recent || d.invites || []).length;
  console.log(name.padEnd(10), '条数', n);
}
console.log('导出完成：', OUT);
