# 功能点清单 · scanevm

> 用途：开发/改代码前对照。安装/发布见 [../ops/RUNBOOK.md](../ops/RUNBOOK.md)、仓库根 `README.md`、`CHANGELOG.md`。

## 1. 服务定位

跨链 EVM 合约源码抓取 CLI（Rust）：从 Sourcify / Etherscan v2 / Blockscout / Routescan 拉已验证源码、ABI、字节码；支持代理实现解析、交易涉及合约源码批量导出。独立命令行工具，无需 API Key（Etherscan key 可选，配了更优）。

## 2. 功能地图

| 命令 | 能力 | 说明 |
|---|---|---|
| `scanevm source <ADDRESS> -c <CHAIN>` | 查询合约元数据/源码/ABI/字节码；`--print`、`--save <dir>`、`--flatten`、`--impl`（代理实现一步抓取） | 多文件保留原目录结构并把不安全路径映射为安全路径 |
| `scanevm tx <HASH> -c <CHAIN>` | 按调用顺序抓取交易执行涉及的所有合约源码 | `--save` 导出；traces 来自 Blockscout 或公共 RPC |
| `scanevm chains` | 列出支持的链与各链 provider 顺序 | Sourcify 精确 > Etherscan v2 > Sourcify 部分 > Blockscout > Routescan |
| `--json` | 机器可读输出（各 provider 回答/失败原因） | 便于脚本集成 |
| 代理解析 | 读取 EIP-1967/其他代理槽、loupe 调用，定位 implementation | 结合链上 RPC + Etherscan fallback |

- 链上状态读取走公共 RPC，失败/限流会记录并尝试下一 provider；输出路径防目录穿越。
- 发布：GitHub Releases 二进制（`install.sh` 安装）；`Cargo.toml` 版本与 `CHANGELOG.md` 维护；GitHub Actions `release.yml` 构建发布。

## 3. 登录/权限

CLI 工具，不接入工作台 SSO / 权限体系；工作台应用注册表中的 `scanevm` 条目仅作为下载页入口（kind=download）。

## 4. 构建与测试

- 构建：`cargo build --release`；测试：`cargo test`（本地需安装 Rust 工具链）。
- 安装：`./install.sh` 或从 GitHub Releases 下载对应平台二进制。

## 5. 关键文件

`src/`（命令解析、provider 适配、代理/交易解析、输出）、`Cargo.toml`、`install.sh`、`.github/workflows/release.yml`、`CHANGELOG.md`。

## 6. 已知边界

- 依赖第三方公开接口与公共 RPC 可用性/限流；Etherscan 可选 key 提高覆盖。
- 无状态：不保存本地数据库；`--save` 输出目录由用户指定。
