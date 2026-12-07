# 部署

## 一、起服

```bash
node server.mjs                 # 默认 8787
PORT=80 node server.mjs         # 换端口
ADMIN_TOKEN='强口令' node server.mjs
```

管理口令优先级：`ADMIN_TOKEN` 环境变量 > 根目录 `admin.token` 文件 > 代码兜底值 `heqi2026`。
**公网部署必须显式设置**，兜底值只用于本地试用。

## 二、打上线包

```bash
node build/pack-deploy.cjs       # 产出 dist/
```

脚本只收主场景真正用到的文件（页面、vendor、人物模型、贴图、音乐），并为文本文件现场生成 `.br` / `.gz` 副本。开发期的试验素材不会进包。

## 三、Nginx 反代

```nginx
server {
    listen 80;
    server_name heqi.example.com;

    # 关键：包内已有 .br/.gz，不要再压一次
    gzip off;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # SSE（同殿广播）必须关缓冲、放长超时
        proxy_set_header Connection '';
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```

服务端按 `Accept-Encoding` 直接发预压缩副本；Nginx 若开了 `gzip` 会对已压缩内容再压一遍，白耗 CPU 还可能出错。

## 四、systemd

```ini
# /etc/systemd/system/heqi.service
[Unit]
Description=Heqi Courtyard 3D Temple
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/heqi-temple-3d
ExecStart=/usr/bin/node server.mjs
Environment=PORT=8787
Environment=ROOM_MAX=50
Environment=ADMIN_TOKEN=请换成你的口令
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now heqi
sudo journalctl -u heqi -f
```

## 五、验收

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/taoist-temple-courtyard.html
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/admin.html

# 后台统计（应返回 200）
curl -s -H "x-admin-token: 你的口令" 'http://127.0.0.1:8787/api/admin/visits?days=14' | head -c 200
```

页面手工过一遍：

- [ ] 首页填法号能进殿，落到蒲团
- [ ] 能走动、上香、捐功德
- [ ] 点灯：灯亮起，3 分钟后渐灭；同殿另一人能看到
- [ ] 许愿箱能开盖投卷，后台「香案许愿簿」可见
- [ ] 签筒摇出当日签，刷新提示「今日已摇过」
- [ ] 后台「访问统计」有数据
