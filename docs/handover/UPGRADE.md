# 升级记录：scanevm

> **本文件是升级施工的落地记录，必须与实际改动同步更新。**
>
> 规则（防止"文档说改了、代码没改"的幻觉）：
> 1. **每个功能点一节**，写清：改前 → 改后 → 为什么 → **怎么验证**
> 2. **只写已落地并通过验证的内容**，不写计划、不写"应该"、不写"建议"
> 3. 每条都关联方案里的改造项编号，方便回溯到设计依据
> 4. 未做的项单独列在「未做」一节，明确写出为什么没做

| 项 | 值 |
|---|---|
| 项目 | scanevm |
| 职责 | 跨链合约源码抓取 CLI + 自托管 Web 合约阅读器（Rust API + Vite 前端） |
| 技术栈 | Rust（axum API + CLI）+ Vite/React 前端 + Node decompile runner + Docker |
| 域名 | `https://scanevm.timeminer.cc` |
| 风险级别 | B（只读工具；已从 C 升级为 managed Web 应用） |
| 本阶段 | 已上线（R39 Web + R41/R42 反编译 + R43 账号菜单 + R48 内部反编译接口） |
| 分支 | `main` |

---

## 0. 当前状态

| 项 | 状态 |
|---|---|
| 代码改动 | R39 自托管 Web + SSO；R41/R42 未验证合约反编译/4byte/存储值/源站风格 UI；R43 账号菜单；R48 `POST /api/internal/decompile` |
| 验证 | `cargo test` 约 106 测试 / 6 ignored；`web` typecheck + build；Docker 镜像构建；线上 `/api/health` 与 `/go/scanevm` 验证通过 |

> 每次完成一项就更新上表，并在下面新增/填充对应小节。

---

## 1. 本项目涉及的改造项

早期改造项编号来自历史规划（已删除）；**已上线状态以本文件 §0 与 `docs/design/FEATURES.md` 为准**，历史复审记录见 `workspace/docs/reviews/`。

| 完成 | 改造项 | 说明 |
|---|---|---|
| [ ] | `SCN-01` | |
| [ ] | `SCN-02` | |
| [ ] | `SCN-03` | |
| [ ] | `SCN-04` | |


---

## 2. 功能点记录

### `SCN-02` 修正分发链路（实测发现的真实问题）

**实测事实**：
```bash
curl -s https://api.github.com/repos/CoderWade/scanevm/releases | jq length
# 0 —— 你自己的仓库没有任何 Release

curl -s https://api.github.com/repos/lxhyl/scanevm/releases | jq length
# 2 —— 上游有 2 个
```

而 `install.sh`、`Cargo.toml`、`README`、`release.yml` **全部指向 `lxhyl/scanevm`**。
所以：**按你自己的 README 安装，装的是别人的二进制。**

**改后**（4 个文件全部修正）：
| 文件 | 改动 |
|---|---|
| `install.sh:3,7` | usage 注释 + `REPO=` 改为 `CoderWade/scanevm` |
| `Cargo.toml:7-8` | `repository` / `homepage` 改为自有仓库 |
| `README.md:257,262` | 下载链接与 curl 命令改为自有仓库 |
| `.github/workflows/release.yml:106,114` | release body 里的安装命令改为自有仓库 |

**验证**：`grep -rn "lxhyl" . --exclude-dir=node_modules --exclude-dir=.git` → 只剩本文件的历史记录

⚠️ 早期写法只查了 4 个路径，**漏掉了 `src/`、`scripts/` 等目录**。
全仓扫描后确认其余目录无残留（src 里没有自更新 URL 或 UA 字符串）。

（历史记录：release tag 由仓库维护者按需发布；当前主线版本见 `Cargo.toml` / `CHANGELOG.md`。）

### `SCN-01` 分发口径：已定

**选择**：保持 **public 仓库 + 公开发布**（选项 a）。

**理由**：
- 这是 MIT 协议的通用工具，公开可提升可信度
- 公开仓库的 Actions 分钟数免费（private 会开始计费）
- 二进制无法做账号级鉴权，强行私有只会让安装变复杂

**不选的方案**：
- (b) 私有仓库 + 网关后托管二进制 → 每台机器要凭证，运维成本高
- (c) 不对外分发 → 丧失了工具本身的价值

## 2.1 功能点记录（后续）

<!-- 每完成一项，复制下面的模板填好。不要留空模板。 -->

### 模板（复制后填写）

```
### `XXX-NN` 标题

**改前**：（现状是什么，最好带文件:行号）

**改后**：（改成了什么，关键代码/配置）

**为什么**：（对应方案哪一节的设计理由；如果有取舍，写清放弃了什么）

**验证**：（可直接执行的命令 + 期望输出）
```

---

## 3. 未做的项（明确记录，防止误以为已完成）

| 项 | 为什么没做 | 何时做 |
|---|---|---|
| 多副本共享 wsid 缓存 | 当前单实例内存缓存（30s） | 多副本时换共享缓存（Redis） |
| `raw_json`/缓存清理任务 | 当前仅按目录/卷增长 | 需要时加清理脚本 |

---

## 4. 本项目特有的注意事项

- **同时是 CLI 与 Web 应用（managed）**：工作台 `applications.scanevm` 为 managed / `https://scanevm.timeminer.cc` / `scanevm.core.view`（R39 起，不再是 download 条目）。
- **启动强制 `WS_SSO_SECRET` 与 `WS_INTERNAL_SECRET` 均 ≥32 且互不相同**；缺失/过短/相同直接拒绝启动。
- **公网 nginx 对 `/api/internal` 返回 404**（无尾斜杠覆盖精确路径）；`POST /api/internal/decompile` 只允许容器内网 + `x-internal-secret`（供 audit worker）。

## 补正（R12 复审后，2026-12-14）

### 1. `cargo install scanevm` 装的是上游包

实测 crates.io：

```bash
curl -s https://crates.io/api/v1/crates/scanevm | jq '.crate | {max_version, repository}'
# { "max_version": "0.3.2", "repository": "https://github.com/lxhyl/scanevm" }

curl -s https://crates.io/api/v1/crates/scanevm/owners | jq
# { "users": [{ "login": "lxhyl", ... }] }   ← 唯一 owner 是上游作者
```

结论：`cargo install scanevm` 装的是 **lxhyl 的二进制**，与"分发链路指向自有仓库"的目标矛盾。
已改为：

```sh
cargo install --git https://github.com/CoderWade/scanevm
```

要真正接管 `cargo install scanevm`，需要上游在 crates.io 加你为 owner，
或发布到不同的 crate 名（如 `scanevm-cli`）。

### 2. 首个 Release 尚未产出 —— 合并前必须先验证

`CoderWade/scanevm` 当前 Releases 为 0。而 `install.sh` / README 都已经
指向 `releases/latest/download/...`。**如果先合并 main，再按 README 安装会 404。**

上线顺序必须是：

1. 在分支上或打预发布 tag 跑一遍 `release.yml`，确认 4 个平台产物都产出
   （需要确认 Actions 有 `contents: write` 权限，且仓库 Actions 已启用）
2. 确认 `https://github.com/CoderWade/scanevm/releases/latest/download/scanevm-<target>.tar.gz` 可下载
3. 再合并 main / 对外公布安装命令

（历史记录）版本号已推进到 `0.4.0`（见 `Cargo.toml` / `CHANGELOG.md`）。

## R39：自托管 Web 合约阅读器（2026-12-17）

- **Rust 库化**：`src/lib.rs` 暴露原有核心模块；新增 `src/bin/scanevm-api.rs` + `src/web/{mod,auth,handlers}.rs`（axum 0.7）。
  - 与工作台 R39 SSO 约定对齐：`_ws` 验签（aud=scanevm）/ jti 一次性 / `scanevm_session` 派生密钥 cookie / `wsid` 30s 回查 / 统一登出票据（typ=logout, wsid 绑定）/ 安全 next 校验。
  - `/api/v1/*`：chains、target（地址/交易/链接解析）、contract 聚合（root+resolution+implementations）、code、bundle、abi、analysis（evmole 0.10.2 服务端分析 + codehash 缓存）、lookup（4byte 代理）、storage-values（slot reader state override）、tx（trace）。
  - 静态 SPA 托管（`SCANEVM_STATIC_DIR`），HTML 门禁 + `/assets/*` 公开长缓存 + CSP 安全头；`SCANEVM_CACHE_DIR` 可覆盖缓存目录。
- **前端**：`web/`（Vite 7 + React 19 + TS + CodeMirror 6）：源站风格 UI、合约文件树/高亮/复制/搜索、代理与 facets 导航、交易调用链、未验证合约反编译（Decompiled.sol / bytecode.asm）、evmole 分析、统一账号菜单（R43：返回工作台/退出登录）、亮暗主题、移动端侧栏抽屉、hash 分享。
- **工作台接入**：`applications.scanevm` 改为 managed/`https://scanevm.timeminer.cc`/`scanevm.core.view`；所有角色默认授予该只读键（`ROLE_APP_ACCESS` 加 scanevm）；迁移 `0013_r39_scanevm_web.sql` 幂等更新存量库；`/go/scanevm` 签发 SSO、`/logout` 链加入 scanevm、注册表/ i18n / dev-all / nginx 模板更新。
- **验证**：Rust 95 测试通过；前端 typecheck/build 通过；容器冒烟通过；workspace 158 测试与 build 通过；上线后按 RUNBOOK §4 做端到端验证。
- **未验证合约反编译**：前端 `decompile-worker.js` + `evmole.wasm`（与 scanevm.dev 同款引擎）生成 `Decompiled.sol` / `bytecode.asm`，4byte 名称与存储默认值由后端代理；R48 另有服务端内部 runner（Rust API + Node `worker_threads`，`POST /api/internal/decompile`，供 audit 优先接入），复用同一套 worker 资产与格式化逻辑。
- **未做**：多副本共享 wsid 缓存（当前单实例内存）。

