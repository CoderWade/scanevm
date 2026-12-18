# 运维手册（Runbook）· scanevm

> 合约源码抓取 CLI + 自托管 Web 合约阅读器（Rust API + Vite 前端，接工作台 SSO）。
> 交接与改动规则见 [../handover/UPGRADE.md](../handover/UPGRADE.md)。

## 1. 发布信息

| 项 | 值 |
|---|---|
| 产物 1 | GitHub Releases 多平台 CLI 二进制（`.github/workflows/release.yml`） |
| 产物 2 | Docker 镜像 `scanevm-web:local`（`scanevm-api` + `web/dist`）或宿主机构建 `bin/scanevm-api` |
| 域名 | `https://scanevm.timeminer.cc`（Cloudflare + nginx 反代到 `127.0.0.1:8110`；服务器 8100 被 timeminer-tools 占用，宿主端口统一用 8110，容器内仍 8100） |
| 服务器 | eu-advance `37.60.225.166`（SSH 2222，用户 deploy） |
| 反代 | workspace 模板 `scripts/nginx/timeminer.conf.example` 的 `scanevm.timeminer.cc` server 块 |
| 目录 | 容器部署 `/opt/timeminer/scanevm`（compose）；宿主机构建约定 `/opt/timeminer/scanevm/{bin,web/dist,cache}` |
| 缓存 | 容器卷 `scanevm-cache` → `/data/cache`（或 `SCANEVM_CACHE_DIR`） |

## 2. 本地 / CI 构建

```bash
# Rust CLI + API（Rust >= 1.100：evmole 0.10.2 使用 btree_extract_if；Dockerfile 用 rust:1.100-slim-bookworm）
cargo build --release
cargo test

# 前端
cd web && npm ci && npm run build   # 产出 web/dist

# 镜像
docker build -t scanevm-web:local .

# 发布 CLI：打 tag 触发 release workflow，产出 5 平台资产
```

## 3. 服务器部署（Docker compose）

```bash
# 1) 准备目录与配置
mkdir -p /opt/timeminer/scanevm && cd /opt/timeminer/scanevm
# 拷贝/同步仓库后：
cp .env.example .env
# .env 必填：WS_SSO_SECRET（与 workspace 相同）、WS_INTERNAL_SECRET（与 workspace 的内部密钥相同，且必须独立于 WS_SSO_SECRET）
# WS_WORKSPACE_URL=https://workspace.timeminer.cc
# WS_WORKSPACE_INTERNAL_URL=http://gateway-workspace:3300（timeminer_default 网络内）
# COOKIE_SECURE=true；可选 ETHERSCAN_API_KEYS
chmod 600 .env

# 2) 构建并启动
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8110/api/health   # {"ok":true,"service":"scanevm"}

# 3) nginx（首次需证书）：在 /etc/nginx/sites-available/timeminer.conf 加 scanevm 块
#    （见 workspace/scripts/nginx/timeminer.conf.example），
#    certbot --nginx -d scanevm.timeminer.cc（或手动申请证书后配 ssl_certificate）
sudo nginx -t && sudo systemctl reload nginx
```

- 容器必须加入 `timeminer_default` 外部网络，才能解析 `gateway-workspace:3300` 做 wsid 回查。
- 首次未备证书时先把 DNS `scanevm.timeminer.cc` A 记录指向服务器（Cloudflare 代理/仅 DNS 均可），issue 证书后再启用 443 块。

## 3.5 上线顺序与回滚

固定顺序（避免首签证书死锁 / 迁移顺序错位）：

1. DNS：`scanevm.timeminer.cc` A 记录指向 `37.60.225.166`（Cloudflare 代理或仅 DNS 均可）。
2. 确认 Docker 网络存在：`docker network inspect timeminer_default`。
3. **先放行 80 块**（模板里的 80 server 块已包含 `/.well-known/acme-challenge/` 与跳 443）；在启用 443 块前执行
   `sudo certbot certonly --webroot -w /var/www/html -d scanevm.timeminer.cc` 签发证书（目录 `/etc/letsencrypt/live/scanevm.timeminer.cc/` 生成后 443 块才能通过 `nginx -t`）。
4. 迁移 workspace：同步 workspace 代码 → 重建 `gateway-workspace`（entrypoint 自动应用 `0013_r39_scanevm_web.sql` 与 seed）→ 确认 `applications.scanevm.kind='managed'`、`permissions` 有 `scanevm.core.view`。
5. 部署 scanevm：`/opt/timeminer/scanevm` 放 `.env`（`WS_INTERNAL_SECRET` 必须与 workspace 一致且不同于 `WS_SSO_SECRET`）→ `docker compose up -d --build` → `curl http://127.0.0.1:8110/api/health`。
6. nginx：把模板 scanevm 443 块加入 `/etc/nginx/sites-available/timeminer.conf` → `sudo nginx -t && sudo systemctl reload nginx`。
7. 按 §4 验证后，工作台首页应出现 scanevm 卡片；`/go/scanevm` 登录后应落到 `https://scanevm.timeminer.cc/`。

回滚：

- 停止并移除 scanevm 容器（`docker compose down`）与 nginx scanevm 块（`nginx -t && reload`），不影响其它站；
- workspace 可回退：把 `applications.scanevm` 改回旧值（可选）或保留 managed 状态（未部署 scanevm 时点击卡片会 502/无法访问，不影响工作台其它功能）；`scanevm.core.view` 权限键保留无害。
- 若只改了 DNS/证书：改回 DNS 记录即可，证书无副作用。

## 4. 验证（上线后）

```bash
curl -s https://scanevm.timeminer.cc/api/health                       # 200 {"ok":true,"service":"scanevm"}
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://scanevm.timeminer.cc/   # 302 工作台登录页
curl -s -o /dev/null -w '%{http_code}\n' https://scanevm.timeminer.cc/api/v1/chains     # 401
# 4byte/存储接口（需会话）：POST /api/v1/lookup、POST /api/v1/contracts/56/<addr>/storage-values
# 未验证合约反编译在浏览器端执行（/decompile-worker.js + /evmole.wasm，HTML 部署后应匿名可取得 200）
# 服务端内部反编译接口（audit worker 用；带 x-internal-secret，公网 nginx 应 404）：
#   POST /api/internal/decompile {"chain":"bsc","address":"0x...","bytecode":"0x..."}
#   容器内网直连无密钥应 401（公网经 nginx 先被 404 拦截）；需具备 decompile-worker.js / bytecode-worker.js / evmole.wasm 与 server-dist/decompile-runner.mjs
# 已登录浏览器/会话：
#   工作台 → 应用卡片 scanevm → scanevm.timeminer.cc/?_ws=... → 302 去 query → 页面 200
#   /api/auth/me 返回 user/perms/workspaceUrl；退出链接跳 https://workspace.timeminer.cc/logout
#   工作台登出链应依次清理 scanevm_session，回到 /login 后 /api/auth/me user=null
```

## 5. 运维注意

- `WS_SSO_SECRET` / `WS_INTERNAL_SECRET` 必须与 workspace 一致，且两者必须不同（服务启动时会校验，缺失/过短/相同直接拒绝启动）；`WS_SESSION_EPOCH` 改变会让旧会话全部失效。
- 内部反编译 `POST /api/internal/decompile`：仅 `x-internal-secret` 鉴权（与 audit worker 共享 `WS_INTERNAL_SECRET`），容器需加入 `timeminer_default` 网络供 audit worker 走 `scanevm-web:8100` 调用；并发 `SCANEVM_DECOMPILE_CONCURRENCY`（默认 2）、总超时 `SCANEVM_DECOMPILE_TIMEOUT_MS`（默认 90000ms）；runner 路径 `SCANEVM_DECOMPILE_RUNNER` / `SCANEVM_DECOMPILE_BOOTSTRAP`（镜像内已默认指向 `/app/server-dist/decompile-runner.mjs`、`/app/server/decompile-worker-bootstrap.cjs`）；nginx 的 `scanevm.timeminer.cc` 块应保留 `location ^~ /api/internal { return 404; }`（无尾斜杠，覆盖精确 `/api/internal`；audit worker 走容器内网直连，公网不转发内部接口）。
- 镜像运行时基于 `node:24-bookworm-slim`（同时承载 Rust API 主进程与 Node runner）；健康检查使用 `node -e fetch(...)`，不依赖 curl。
- 会话有效期 8h，但每请求按 30s 缓存回查 workspace `session-validate`；工作台不可达时 fail-closed（最多 5s 失败缓存）。
- 抓取依赖 Sourcify / Etherscan / Blockscout / Routescan 与公共 RPC；被限流时返回 429/502 并提示。可配 `ETHERSCAN_API_KEYS` 提高覆盖。
- 分析结果与源码缓存落在 `SCANEVM_CACHE_DIR`（compose 定义卷 `scanevm-cache`，按 compose 项目前缀实际卷名用 `docker volume ls` 确认）；清缓存 `docker compose down -v` 或删目录。
- `web/dist` 是构建产物（`.gitignore` 排除）；发布时由 Dockerfile 多阶段构建生成。
- 工作台应用注册：`applications.scanevm` = managed、`https://scanevm.timeminer.cc`、权限键 `scanevm.core.view`；迁移 `workspace/db/migrations/0013_r39_scanevm_web.sql` 幂等更新存量库。
