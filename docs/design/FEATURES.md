# 功能点清单 · scanevm

> 用途：开发/改代码前对照本文件快速定位模块与边界。安装/发布/部署见 [../ops/RUNBOOK.md](../ops/RUNBOOK.md)、仓库根 `README.md`、`CHANGELOG.md`。

## 1. 服务定位

跨链 EVM 合约源码抓取与分析工具，同一套 Rust 核心库提供两个产物：

1. **CLI `scanevm`**：从 Sourcify / Etherscan v2 / Blockscout / Routescan 拉已验证源码、ABI、字节码；代理实现解析、交易涉及合约源码批量导出。
2. **自托管 Web `scanevm-api` + `web/`（R39）**：受工作台 SSO 保护的合约代码阅读器；HTTP API 兼容 `/api/v1/*` 形态，内置 evmole 字节码分析与前端静态产物托管。

## 2. 功能地图

### 2.1 CLI（`src/` 核心库，`src/main.rs` 入口）

| 命令 / 能力 | 说明 |
|---|---|
| `scanevm source <ADDRESS> -c <CHAIN>` | 查询合约元数据/源码/ABI/字节码；`--print`、`--save <dir>`、`--flatten`、`--impl`（代理实现一步抓取） |
| `scanevm abi <ADDRESS> -c <CHAIN>` | 获取 ABI（`--json` 紧凑输出，`--impl` 取实现合约） |
| `scanevm bytecode <ADDRESS> -c <CHAIN>` | 读取部署字节码与 codehash/delegation |
| `scanevm impl <ADDRESS> -c <CHAIN>` | 解析代理实现（EIP-7702 / 1167 / 1967 / beacon / 1822 / zeppelinos / Safe / diamond / selector-router / implementation() / provider hint） |
| `scanevm facets <DIAMOND> -c <CHAIN>` | 列出/下载 diamond 或 selector-router 的 facets，`--abi` 合并 ABI |
| `scanevm tx <HASH> -c <CHAIN>` | 按 call 顺序列出交易涉及的所有合约与源码；`--save`、`--flatten`、`--rpc` |
| `scanevm chains` | 列出支持的链与各链 provider 顺序（Sourcify 精确 > Etherscan v2 > Sourcify 部分 > Blockscout > Routescan） |
| `scanevm config ...` | 配置可选 Etherscan API key 池（`ETHERSCAN_API_KEYS` 可覆盖） |
| `--json` | 机器可读输出（与 scan service 的 `/api/v1/*` 形状一致） |

### 2.2 Web API（`scanevm-api`，`src/web/`）

| 路由 | 能力 | 鉴权 |
|---|---|---|
| `GET /api/health` | 健康检查 `{ok, service}` | 公开 |
| `GET /api/auth/sso?_ws=` | 工作台 90s 一次性票据换 `scanevm_session` cookie（8h，派生密钥签名，含 perms/pv/wsid） | `_ws` 验签 + jti 一次性 |
| `GET /api/auth/me` | 当前用户/权限/workspaceUrl（含 wsid 回查） | 会话（或返回 user:null） |
| `POST /api/auth/logout` | 登出：失效本地 wsid 缓存并清 cookie | 免鉴权 |
| `GET /api/auth/logout?lt=` | 统一登出链条：验 `typ=logout` 票据（aud=scanevm、next、wsid），仅本地 wsid 匹配时清 cookie，302 回工作台下一步 | 票据验签 |
| `GET /api/v1/chains` | 23 主网 + 8 测试网及 provider 顺序 | 会话 + `scanevm.core.view` |
| `GET /api/v1/target?q=&chain=` | 解析地址 / 交易哈希 / `chain:value` / explorer 链接（etherscan/bscscan 等） | 同上 |
| `GET /api/v1/contracts/:chain/:address` | 合约聚合：root 源码报告 + 代理 resolution + implementations（单实现或 facets 源码报告） | 同上 |
| `GET /api/v1/contracts/:chain/:address/code` | 字节码、codehash、size、delegation | 同上 |
| `GET /api/v1/contracts/:chain/:address/bundle` | 已验证源码多文件与 metadata（未验证返回错误） | 同上 |
| `GET /api/v1/contracts/:chain/:address/abi` | 合约 ABI | 同上 |
| `GET /api/v1/contracts/:chain/:address/analysis` | evmole 0.10.2 服务端字节码分析（函数选择器/参数/可变性/存储槽/metadata/proxy）；结果按 codehash 缓存 | 同上 |
| `POST /api/v1/lookup` | 4byte 签名查询代理：`{kind:"function"|"event", values:[selector|topic]}` → `{names:{hex:[sig...]}}`；后端校验（4B/32B hex、≤50 个）、白名单过滤签名、结果缓存 6h | 同上 |
| `POST /api/v1/contracts/:chain/:address/storage-values` | 批量读存储槽值：`{slots:[0x...]}` → 一次 `eth_call` state override（slot-reader 合约）返回 `block + words`，失败回退批量 `eth_getStorageAt`（≤256 槽） | 同上 |
| `GET /api/v1/tx/:chain/:hash` | 交易调用序合约列表（trace → Blockscout / 公共 RPC → receipt 回退，`incomplete` 标记） | 同上 |
| `POST /api/internal/decompile` | 服务端内部反编译（R48；供 audit worker）：`x-internal-secret` 鉴权，仅容器内网；公网 nginx `/api/internal` 返回 404 | `x-internal-secret`（未配置 fail-closed） |
| `GET /`、静态资源 | Vite 构建的 SPA（`web/dist`）；HTML 受会话门禁，`/assets/*` 公开长缓存 | 页面会话 |
| 门禁 | `/api/health` 与 `/api/auth/*` 放行；`/api/internal`、`/api/internal/*` 仅校验 `x-internal-secret`（未匹配路径 404，不落 SPA fallback）；其余 `/api/*` 必须有效会话 + `scanevm.core.view`；页面未登录 302 工作台 `/login?return_to=...`；`?_ws=` 落地换票并 302 去 query；静态资源公开列表含 `/decompile-worker.js`、`/bytecode-worker.js`、`/evmole.wasm` | `resolve_session`（30s wsid 回查、fail-closed） |

- 并发限制：scan 信号量 8；evmole 分析/抓取不阻塞单线程 runtime 的其它请求（tokio 多线程）。
- 缓存目录：`SCANEVM_CACHE_DIR`（默认 `~/.scanevm/cache`，容器 `/data/cache`）；已验证源码永久缓存、代理始终新鲜、分析结果按 codehash 缓存。
- 安全：`next` 仅允许站内绝对路径且 origin 二次断言；`_ws`/会话/登出票据域分离（typ）；登出票据绑定 `wsid`；wsid 校验失败 fail-closed；启动强制 `WS_SSO_SECRET` 与 `WS_INTERNAL_SECRET` 均 ≥32 且互不相同。

### 2.3 Web 前端（`web/`，Vite + React 19 + TypeScript + CodeMirror 6）

| 模块 | 能力 |
|---|---|
| 搜索栏 | 胶囊搜索框（自建链下拉 主网/测试网 + 搜索 + 清除 + busy）、地址/交易哈希/浏览器链接解析；解析失败错误提示 |
| 首页 | 源站风格欢迎页：标题、示例入口（USDC 代理 / Uniswap 交易 / Base 未验证合约）、Recent、What scan does |
| 合约视图 | 源站风格 macOS shell（52px 工具栏、可拖拽侧栏 + Recent、多标签栏、22px 状态栏）、源码文件树（按目录分组 + 筛选）、CodeMirror 语法高亮（GitHub Primer 配色，Solidity/Vyper/JSON）、代码区常驻「复制全部」/「搜索」+ 可聚焦只读选区（⌘A/⌘C）、代理实现与 facets 导航、未验证合约 `Decompiled.sol`（两轮 4byte、存储默认值）+ `bytecode.asm` |
| 链选择器 | 自建下拉（分组主网/测试网、搜索链名/别名/chain id、键盘 ↑↓/Home/End/Enter/Escape、Portal 定位与上下翻转、选中态） |
| 交易视图 | 交易概览（block/status/source/frames）、调用序合约表（名称/源码状态按需补全，限并发 3）、跳转合约、incomplete/notes 提示 |
| 统一账号菜单 | 右上角头像/姓名/邮箱下拉（R43）：返回工作台、退出登录（跳 `${workspaceUrl}/logout`，workspaceUrl 来自 `/api/auth/me`）；无独立徽标/退出按钮 |
| 体验 | 亮/暗主题切换持久化、hash 路由分享（`#a=chain:addr`、`#tx=chain:hash`）、CodeMirror 按需 chunk（首包约 80KB gzip）、移动端侧栏抽屉 |

## 3. 登录/权限

- Web 接入工作台统一 SSO：`https://workspace.timeminer.cc/go/scanevm` → `/go` 签发 `_ws`（90s、aud=scanevm、含 `scanevm.core.view`、`wsid`、`pv`）→ land 到 `scanevm.timeminer.cc`。
- 会话 `scanevm_session`（8h）以 `HMAC(WS_SSO_SECRET, "scanevm-session-key-v1")` 签名；每请求按 30s 缓存回查工作台 `GET /api/auth/session-validate?sid=<wsid>`（`x-internal-secret`），工作台不可达/会话撤销/`pv` 变化一律失效。
- 权限键：`scanevm.core.view`（工作台角色默认授予 superadmin/admin/auditor/auditor_senior/analyst/viewer，可在管理后台按用户/角色调整）。
- 统一登出：工作台 `/logout` 链访问 `scanevm.timeminer.cc/api/auth/logout?lt=`，仅匹配本地 `wsid` 时清 cookie 并 302 回工作台继续链。

## 4. 构建与测试

- Rust：`cargo build --release`（CLI + API，Rust >= 1.100 因 evmole 0.10.2）；`cargo test`（约 106 个测试 / 6 ignored，含 web auth/handlers/rpc 单元测试与 slot-reader 网络测试；以实际输出为准）。
- 前端：`cd web && npm ci && npm run build`（产出 `web/dist`，CodeMirror 独立懒加载 chunk）。
- 镜像：`docker build -t scanevm-web:local .`（多阶段：node 构建前端与 runner → rust 构建 API → node:24-bookworm-slim runtime，非 root 用户；healthcheck 用 node `fetch` 探测 `/api/health`）。
- 文档：`README.md`、`docs/ops/RUNBOOK.md`、`docs/handover/UPGRADE.md`。

## 5. 关键文件

- Rust 核心：`src/{chains,fetch,sources,proxy,diamond,rpc,trace,tx,cache,util,client,config,error}.rs`、`src/lib.rs`
- Rust Web：`src/web/{mod,auth,handlers}.rs`、`src/bin/scanevm-api.rs`
- 反编译资源：`web/public/{decompile-worker.js,bytecode-worker.js,evmole.wasm}`；前端管线 `web/src/lib/{decompile,decompile-format}.ts`
- 服务端内部反编译（R48）：`POST /api/internal/decompile`（`x-internal-secret`，nginx 仅本机/内网可达）；Node runner `web/server-src/decompile-runner.mjs`（构建产物 `web/server-dist/decompile-runner.mjs`）复用同一套 worker 资产与 `decompile-format.ts`，由 `web/server/decompile-worker-bootstrap.cjs` 在 `worker_threads` 中加载；Rust 侧负责 evmole 分析、4byte 名称查询（`lookup_names`，带缓存）、存储初值读取（`storage_values`）与超时/并发控制（`SCANEVM_DECOMPILE_CONCURRENCY` / `SCANEVM_DECOMPILE_TIMEOUT_MS`）
- 前端：`web/src/{App.tsx,components/*,lib/*}`、`web/vite.config.ts`
- 部署：`Dockerfile`、`docker-compose.yml`、`.env.example`、`scripts/systemd/scanevm.service`、workspace `scripts/nginx/timeminer.conf.example` 的 `scanevm.timeminer.cc` 块

## 6. 已知边界

- 依赖第三方公开接口与公共 RPC 可用性/限流；Etherscan key 可选，配了提高覆盖与日志回溯能力。
- 未验证合约在浏览器端用 evmole.wasm + 数据流反编译 worker 输出 `Decompiled.sol` 与 `bytecode.asm`（含存储默认值/读写关系/函数事件错误名，仅供阅读参考）；仍保留服务端 `/analysis` 接口。
- 服务端内部反编译接口 `POST /api/internal/decompile`（供 audit worker 调用）复用同一套 worker/格式化逻辑；输入 `{chain,address,bytecode?}`，输出 `{ok,sourceCode,metadata}`；`metadata` 含 `lookup`（函数/事件解析数、degraded）、`storage`（读取槽数、block/host）、`worker`（stats/unnamed/reason）。鉴权仅 `x-internal-secret`（SHA-256 定长比较，未配置即 fail-closed）；`gate` 对 `/api/internal/*` 统一校验密钥并强制未匹配路径 404（不落入 SPA fallback）；公网 nginx `location ^~ /api/internal { return 404; }` 直接返回 404（无尾斜杠，覆盖精确 `/api/internal`）。仅 `/api/internal/decompile` 路由放宽 body limit 至 1MB（全局仍 256KB）；整请求共享 `SCANEVM_DECOMPILE_TIMEOUT_MS` deadline，runner 输出有界读取（stdout ≤16MB / stderr ≤64KB），服务端不生成 `bytecode.asm`。
- wsid 回查缓存是单进程内存；若未来多副本部署需换共享缓存（Redis）。
- 未验证合约反编译在前端执行：`web/public/{decompile-worker.js,bytecode-worker.js,evmole.wasm}`（取自公开站点 scanevm.dev，用户选定方案 A 复用；公开 GitHub 仓库 MIT 但不含 Web 资产），4byte 名称经后端 `/api/v1/lookup` 代理，存储默认值经 `/storage-values`；旧的服务端 `/decompile` 接口已移除。
  - 资产 SHA-256：`decompile-worker.js 92cb74ee91627975eb073e435c4c86ceeb6c9cbea8624a7ae0eb1ecb7754d93e`、`bytecode-worker.js 571b4e89de0eaa61dedb4e9d3fcd7debac284a6533df5229707fa0a4d4ab82dc`、`evmole.wasm ac75b5ca1e54cd8fc2c3dca0e5e246b45809cb17bdb5ad715ad5856d6c6181c1`；静态审计：两脚本仅各有 1 处 `fetch`（加载同源 `evmole.wasm`），无 `XMLHttpRequest`/`WebSocket`/`importScripts`/`eval`/`new Function`。
  - Worker 脚本响应单独下发严格 CSP：`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'`；HTML 页面 CSP 为 `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; ...`。
  - `lookup` 按单条 `kind|selector` 内存缓存（上限 4096、6h TTL、只缓存命中）+ 并发信号量 4 + 上游禁重定向 + 响应体上限 2MB；`storage-values` 上限 256 槽（与前端 `storageSlotsToRead` 一致），回退 `eth_getStorageAt` 按 50 条分批且逐项校验 id/error。
- 前端 `web/dist` 需要预先构建；未构建时容器/服务会返回提示页。
