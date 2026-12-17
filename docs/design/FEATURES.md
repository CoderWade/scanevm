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
| `GET /api/v1/contracts/:chain/:address/decompile` | 未验证合约服务端反编译（evmole CFG + 栈式符号执行 + 4byte 函数名解析），输出 Solidity 伪代码 `solidity`、函数/块计数；按 codehash 缓存、60s 刷新冷却 | 同上 |
| `GET /api/v1/tx/:chain/:hash` | 交易调用序合约列表（trace → Blockscout / 公共 RPC → receipt 回退，`incomplete` 标记） | 同上 |
| `GET /`、静态资源 | Vite 构建的 SPA（`web/dist`）；HTML 受会话门禁，`/assets/*` 公开长缓存 | 页面会话 |
| 门禁 | `/api/*` 必须有效会话 + `scanevm.core.view`；页面未登录 302 工作台 `/login?return_to=...`；`?_ws=` 落地换票并 302 去 query | `resolve_session`（30s wsid 回查、fail-closed） |

- 并发限制：scan 信号量 8；evmole 分析/抓取不阻塞单线程 runtime 的其它请求（tokio 多线程）。
- 缓存目录：`SCANEVM_CACHE_DIR`（默认 `~/.scanevm/cache`，容器 `/data/cache`）；已验证源码永久缓存、代理始终新鲜、分析结果按 codehash 缓存。
- 安全：`next` 仅允许站内绝对路径且 origin 二次断言；`_ws`/会话/登出票据域分离（typ）；登出票据绑定 `wsid`；wsid 校验失败 fail-closed。

### 2.3 Web 前端（`web/`，Vite + React 19 + TypeScript + CodeMirror 6）

| 模块 | 能力 |
|---|---|
| 搜索栏 | 链选择（主网/测试网）、地址/交易哈希/浏览器链接解析；解析失败错误提示 |
| 首页 | 介绍、示例入口（USDC 代理 / Uniswap 交易 / Base 未验证合约）、最近记录（localStorage） |
| 合约视图 | 元信息（名称/编译器/许可证/大小/代理类型/状态）、源码文件树（按目录分组 + 筛选）、CodeMirror 语法高亮（Solidity/Vyper/JSON）、复制/搜索、代理实现与 facets 导航、未验证合约 Decompiled.sol 反编译视图 + 字节码 + evmole 分析表 |
| 链选择器 | 自建下拉（分组主网/测试网、搜索链名/别名/chain id、键盘 ↑↓/Home/End/Enter/Escape、Portal 定位与上下翻转、选中态） |
| 交易视图 | 交易概览（block/status/source/frames）、调用序合约表（名称/源码状态按需补全，限并发 3）、跳转合约、incomplete/notes 提示 |
| 统一退出/徽标 | 右上角工作台身份（workspaceUrl 来自 `/api/auth/me`）与「退出」链接跳工作台 `/logout`；登录失效提示 |
| 体验 | 亮/暗主题切换持久化、hash 路由分享（`#a=chain:addr`、`#tx=chain:hash`）、CodeMirror 按需 chunk（首包约 80KB gzip）、移动端侧栏抽屉 |

## 3. 登录/权限

- Web 接入工作台统一 SSO：`https://workspace.timeminer.cc/go/scanevm` → `/go` 签发 `_ws`（90s、aud=scanevm、含 `scanevm.core.view`、`wsid`、`pv`）→ land 到 `scanevm.timeminer.cc`。
- 会话 `scanevm_session`（8h）以 `HMAC(WS_SSO_SECRET, "scanevm-session-key-v1")` 签名；每请求按 30s 缓存回查工作台 `GET /api/auth/session-validate?sid=<wsid>`（`x-internal-secret`），工作台不可达/会话撤销/`pv` 变化一律失效。
- 权限键：`scanevm.core.view`（工作台角色默认授予 superadmin/admin/auditor/auditor_senior/analyst/viewer，可在管理后台按用户/角色调整）。
- 统一登出：工作台 `/logout` 链访问 `scanevm.timeminer.cc/api/auth/logout?lt=`，仅匹配本地 `wsid` 时清 cookie 并 302 回工作台继续链。

## 4. 构建与测试

- Rust：`cargo build --release`（CLI + API，Rust >= 1.90 因 evmole 0.10.2）；`cargo test`（100 通过 / 6 ignored，含 web auth/handlers/decompile 单元测试）。
- 前端：`cd web && npm ci && npm run build`（产出 `web/dist`，CodeMirror 独立懒加载 chunk）。
- 镜像：`docker build -t scanevm-web:local .`（多阶段：node 构建前端 → rust 构建 API → debian runtime，非 root 用户，健康检查 `/api/health`）。
- 文档：`README.md`、`docs/ops/RUNBOOK.md`、`docs/handover/UPGRADE.md`。

## 5. 关键文件

- Rust 核心：`src/{chains,fetch,sources,proxy,diamond,rpc,trace,tx,cache,util,client,config,error}.rs`、`src/lib.rs`
- Rust Web：`src/web/{mod,auth,handlers,decompile}.rs`、`src/bin/scanevm-api.rs`
- 前端：`web/src/{App.tsx,components/*,lib/*}`、`web/vite.config.ts`
- 部署：`Dockerfile`、`docker-compose.yml`、`.env.example`、`scripts/systemd/scanevm.service`、workspace `scripts/nginx/timeminer.conf.example` 的 `scanevm.timeminer.cc` 块

## 6. 已知边界

- 依赖第三方公开接口与公共 RPC 可用性/限流；Etherscan key 可选，配了提高覆盖与日志回溯能力。
- 未验证合约提供服务端反编译（evmole CFG + 符号执行启发式输出 Solidity 伪代码，仅供阅读参考，不保证完全准确）与 evmole 分析；未做浏览器端 WASM 反编译。
- wsid 回查缓存是单进程内存；若未来多副本部署需换共享缓存（Redis）。
- 前端 `web/dist` 需要预先构建；未构建时容器/服务会返回提示页。
