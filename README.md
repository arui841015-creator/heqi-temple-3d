# 和气小院 · 3D 线上道场

一个可以直接在浏览器里逛的三维道观：走进去、上香、点灯、许愿、摇一支当日的签，同殿的人能互相看见。

零依赖：一个 `server.mjs` + 一堆静态文件，`node server.mjs` 就能跑。3D 场景用 three.js 在运行时搭出来，没有外部构建步骤。

![财神殿与院门](docs/screenshots/exterior.png)

## 有什么

**场景**
- 山门、钟鼓楼、东西偏殿（财神殿 / 护法殿）、三清殿，殿内三尊神像、30 席蒲团
- 全域可行走，碰撞按建筑轮廓判定，能绕到香案后面
- 烟雾、烛火、灯光都是运行时生成，不依赖贴图

**互动**
- **参拜**：走近神像拱手，道童 NPC 可搭话
- **上香**：三座供台 + 财神殿门前小香炉，点香后烟起、香身随时间长变短
- **功德箱**：投铜钱
- **点灯**：蒲团两侧各 10 盏，共 20 盏；点亮后同殿所有人都能看到，3 分钟后逐渐熄灭
- **许愿箱**：香案上的木箱，写愿望 + 署名，投入后开盖、纸卷落入、合盖，入库带 UUID
- **签筒**：二十四签，五等签位（上上/上吉/中吉/中平/下下），七言四句 + 解曰；一天一签，隔日再摇
- **听曲**：默认开启，可手动关闭

**多人**
- 同一间殿里的人实时可见（SSE 广播），蒲团按席位占用
- 离开或关页面后形象保留 20 分钟，刷新可原地复活
- 邀请码准入默认关闭，留个法号就能进

**后台**（`/admin.html`）
- 访问统计（入殿次数、独立法号、按天、按小时）
- 香案许愿簿（列表、统计、导出 CSV、删除）
- 访客留言汇总、邀请码管理

## 快速开始

需要 **Node.js >= 22**（22 以下会自动降级成 JSON 文件存储，`node:sqlite` 不可用）。

```bash
git clone https://github.com/arui841015-creator/heqi-temple-3d.git
cd heqi-temple-3d

# 起服，默认 http://localhost:8787
node server.mjs

# 换端口 / 换管理口令
PORT=8080 ADMIN_TOKEN='你自己的口令' node server.mjs
```

打开 `http://localhost:8080/`，首页填个法号进殿。
后台在 `/admin.html`，口令取自环境变量 `ADMIN_TOKEN`，或项目根目录的 `admin.token` 文件。

> ⚠️ 没有设置口令时会用代码里的兜底口令 `heqi2026`，**部署到公网前务必改掉**。

## 目录

```
.
├── server.mjs                后端 + 静态服务（单文件，零依赖）
├── public/
│   ├── index.html            首页（进入道场）
│   ├── taoist-temple-courtyard.html   3D 殿内主场景
│   ├── admin.html            管理后台
│   ├── scene.html            早期场景试验页
│   ├── vendor/               three.js 与 addons
│   └── assets/               人物模型、贴图、音乐
├── tools/
│   ├── verify.mjs            自检（Node 版本、表结构、资源、数据量）
│   ├── export-prod.mjs       从运行中的站点导出数据
│   └── sync-from-export.mjs  把导出合并进本地库（幂等）
├── build/pack-deploy.cjs     打上线包（自动生成 .br/.gz 预压缩副本）
└── docs/
    ├── DEPLOY.md             部署说明（Nginx、systemd）
    └── MIGRATE.md            迁移手册（换机器、搬数据）
```

## 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 8787 | 监听端口 |
| `HOST` | 0.0.0.0 | 监听地址 |
| `DB_PATH` | ./data.db | 数据文件路径 |
| `ADMIN_TOKEN` | 读 `admin.token`，否则 `heqi2026` | 后台口令 |
| `ROOM_MAX` | 30 | 同殿人数上限 |
| `INVITE_REQUIRED` | 0 | 设 `1` 恢复邀请码准入 |
| `ROOM_LOG` | — | 设 `1` 打印房间进出日志 |

## 部署

```bash
node build/pack-deploy.cjs      # 产出 dist/，含预压缩副本
node dist/server.mjs            # 直接跑
```

Nginx、systemd、HTTPS 与验收清单见 [`docs/DEPLOY.md`](docs/DEPLOY.md)；换机器与搬数据见 [`docs/MIGRATE.md`](docs/MIGRATE.md)。

要点：包内已有 `.br`/`.gz`，Nginx 前面要**关掉 gzip** 并透传 `Accept-Encoding`；SSE 需要 `proxy_buffering off`。

## 实现要点

- **场景**：three.js 在运行时用 `box / cyl / sph / roof / plaque / makeStatue` 等图元拼装，所有几何体都是代码生成，便于按参数调比例
- **多人**：SSE 长连接广播房间事件（入殿、落座、点灯、离开），房间状态在内存，落库只存人与日志
- **存储**：`node:sqlite` 的 `DatabaseSync`（WAL、`synchronous=NORMAL`），失败自动降级为 JSON 文件
- **行走**：矩形/圆形碰撞体 + 互动锚点（靠近才出现按钮），不做物理引擎
- **性能**：页面自己产出 brotli/gzip 副本，服务端按 mtime 判断新旧；3D 素材提供 jpg/webp 双份，按浏览器能力选

## 数据与隐私

仓库**不含**任何真实访客数据：`data.db`、`admin.token`、导出的留言/愿望都不在版本库里（见 `.gitignore`）。
自己部署后产生的数据只落在本机 `data.db`。

## License

MIT，见 [LICENSE](LICENSE)。
