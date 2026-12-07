/* 打一个干净的上线包：只带主场景真正用到的文件，把开发期试验素材挡在外面。
   文本文件现场生成 .br/.gz 预压缩副本，服务端命中就直接发。

   用法：node build/pack-deploy.cjs [输出目录]     // 默认 dist/
*/
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'dist');

/* 白名单：相对仓库根目录；目录结尾带 / 表示整目录收 */
const INCLUDE = [
  'server.mjs',
  'package.json',
  'public/index.html',
  'public/scene.html',
  'public/taoist-temple-courtyard.html',
  'public/admin.html',
  'public/vendor/',
  'public/assets/actors/',
  'public/assets/music/',
];

/* 目录白名单里也要挑一挑：说明文件、源工程文件不进包 */
const DROP_EXT = new Set(['.md', '.fbx', '.zip', '.psd', '.blend']);

const TEXT_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.xml', '.map']);

const bytes = { n: 0 };
const log = [];

/* 清掉上一轮试跑留下的运行时产物，别把测试数据带上线 */
for (const junk of ['data.db', 'data.db-wal', 'data.db-shm', 'data.json', '_server.log']) {
  fs.rmSync(path.join(OUT, junk), { force: true });
}

function ensureDir(p) { fs.mkdirSync(path.dirname(p), { recursive: true }); }

/* 每次打包都按当前内容重压：源目录里可能留着旧副本，按 mtime 判断会回退到原文 */
function packPrecompressed(from, to, rel) {
  if (!TEXT_EXT.has(path.extname(rel).toLowerCase())) return;
  const buf = fs.readFileSync(from);
  try {
    const br = zlib.brotliCompressSync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length },
    });
    fs.writeFileSync(to + '.br', br);
    bytes.n += br.length;
    log.push([rel + '.br', br.length]);
  } catch (e) { console.log('!! brotli 失败:', rel, e.message); }
  try {
    const gz = zlib.gzipSync(buf, { level: 9 });
    fs.writeFileSync(to + '.gz', gz);
    bytes.n += gz.length;
    log.push([rel + '.gz', gz.length]);
  } catch (e) { console.log('!! gzip 失败:', rel, e.message); }
}

function copyFile(rel) {
  const from = path.join(ROOT, rel);
  const to = path.join(OUT, rel);
  ensureDir(to);
  fs.copyFileSync(from, to);
  const s = fs.statSync(from).size;
  bytes.n += s;
  log.push([rel, s]);
  packPrecompressed(from, to, rel);
}

function walk(dir, relBase) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    const rel = relBase + '/' + e.name;
    if (e.isDirectory()) { walk(abs, rel); continue; }
    if (DROP_EXT.has(path.extname(e.name).toLowerCase())) continue;
    if (/\.(br|gz)$/i.test(e.name)) continue;   // 预压缩副本一律现场重压
    copyFile(rel);
  }
}

if (fs.existsSync(OUT)) {
  for (const e of fs.readdirSync(OUT)) fs.rmSync(path.join(OUT, e), { recursive: true, force: true });
}
fs.mkdirSync(OUT, { recursive: true });

/* 管理口令文件不在版本库里，本地有就带上，没有就由部署者自己设 */
if (fs.existsSync(path.join(ROOT, 'admin.token'))) {
  copyFile('admin.token');
  console.log('· 已带上 admin.token');
} else {
  console.log('· 未发现 admin.token，上线后请用 ADMIN_TOKEN 环境变量设置口令');
}

for (const item of INCLUDE) {
  const abs = path.join(ROOT, item);
  if (!fs.existsSync(abs)) { console.log('!! 缺失:', item); continue; }
  if (item.endsWith('/')) walk(abs, item.replace(/\/$/, ''));
  else copyFile(item);
}

const byDir = {};
for (const [rel, s] of log) {
  const key = rel.split('/').slice(0, 3).join('/');
  byDir[key] = (byDir[key] || 0) + s;
}
const mb = (n) => (n / 1048576).toFixed(2) + ' MB';

const need = ['public/assets/actors/tex', 'public/assets/actors/lod', 'public/assets/music', 'public/vendor/three/addons/libs'];
const miss = need.filter((n) => !fs.existsSync(path.join(OUT, n)));
if (miss.length) console.log('!! 包内缺少:', miss.join(', '));

fs.writeFileSync(path.join(OUT, 'DEPLOY.md'), `# 上线包

\`\`\`bash
node server.mjs          # 默认 8787
PORT=80 node server.mjs  # 换端口
ADMIN_TOKEN='口令' node server.mjs
\`\`\`

- 入口：\`/\`（首页 → 殿内主场景）；\`/taoist-temple-courtyard.html\` 可直连（\`?solo=1\` 单人、\`?lq=1\` 低配、\`?name=法号\` 免填落座）
- 零依赖，Node >= 22 才使用 SQLite 存储
- 包内含 \`.br\`/\`.gz\` 预压缩副本；Nginx 前面请关闭 gzip 并透传 \`Accept-Encoding\`
- 全站体积 ${mb(bytes.n)}（含预压缩副本与两套贴图格式）

生成时间：${new Date().toISOString()}
`, 'utf8');

console.log('=== 上线包 ===');
for (const [k, v] of Object.entries(byDir).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(40)} ${mb(v).padStart(9)}`);
}
console.log(`  ${'合计'.padEnd(38)} ${mb(bytes.n).padStart(9)}`);
console.log(`  文件数 ${log.length}，输出 ${OUT}`);
