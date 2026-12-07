# 迁移

把站点从一台机器搬到另一台，或者从托管环境搬回自己的服务器。

## 一、要带走什么

| 内容 | 位置 | 说明 |
|---|---|---|
| 程序 | 仓库本身 | `git clone` 即可 |
| 数据 | `data.db` | Node 22+ 用 SQLite；没有这个文件就是全新站点 |
| 口令 | `admin.token` 或 `ADMIN_TOKEN` | 不进版本库，单独拷 |
| 素材 | `public/assets/` | 已在仓库里 |

`data.db` 是单文件，停服后直接拷走最稳。**运行中不要直接 `cp`**（WAL 模式下可能拷到半截），用下面任一种：

```bash
# 停服再拷
systemctl stop heqi && cp data.db /tmp/data.db

# 或者用 SQLite 的一致性快照
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data.db');d.exec(\"VACUUM INTO '/tmp/data.db'\");d.close()"
```

## 二、到新机器

```bash
git clone https://github.com/arui841015-creator/heqi-temple-3d.git
cd heqi-temple-3d
node tools/verify.mjs            # 环境自检
cp /path/to/data.db ./data.db
echo '新口令' > admin.token
node server.mjs
```

`tools/verify.mjs` 会检查 Node 版本、表结构、静态资源和数据量，缺什么直接报出来。

## 三、数据表

| 表 | 内容 |
|---|---|
| `cultivators` | 来过的法号（没有账号体系，按法号归并） |
| `practice_log` | 入殿与修行日志 |
| `wishes` | 许愿箱愿望，带 UUID |
| `messages` | 作者简介下的留言 |
| `invites` / `invite_uses` | 邀请码与使用明细（机制默认关闭，数据保留） |

服务端启动时会 `CREATE TABLE IF NOT EXISTS`，老库直接可用，不用手工迁移表结构。

## 四、拿不到旧库时

后台接口能导出大部分数据：

```bash
HEQI_BASE=https://旧站域名 \
HEQI_TOKEN=旧站口令 \
HEQI_SHARE=分享码 \
node tools/export-prod.mjs        # 写 data-export/*.json

node tools/sync-from-export.mjs --dry   # 先看会新增多少
node tools/sync-from-export.mjs         # 确认后写入
```

去重键：愿望按 `uuid`，留言按「时间 + 内容 + 署名」，邀请码按 `code`，日志按「人 + 动作 + 时间」，重复跑不会产生重复数据。

已知限制：

1. **日志接口单次最多 500 条**，更早的记录导不出来；要全量只能拿旧库文件。
2. **同名法号会被合并**：日志里没有用户 ID，重建时按名字归并。
3. `cultivators` 没有导出接口，是从日志重建的，`created_at` 取该法号最早一条记录。

## 五、回滚

整个站点是自包含目录，回滚就是换回旧目录：

```bash
systemctl stop heqi
mv /opt/heqi-temple-3d /opt/heqi-temple-3d.new
mv /opt/heqi-temple-3d.bak /opt/heqi-temple-3d
systemctl start heqi
```

## 六、迁完检查

```bash
node tools/verify.mjs
curl -s -H "x-admin-token: 口令" 'http://127.0.0.1:8787/api/admin/wishes?limit=3' | head -c 200
```

- [ ] 老愿望在后台「香案许愿簿」里能看到
- [ ] 访问统计的历史数据还在
- [ ] 进殿、点灯、摇签、许愿都正常
