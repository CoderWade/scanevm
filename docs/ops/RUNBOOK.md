# 运维手册（Runbook）· scanevm

> 合约静态扫描 CLI（Rust），**无长期运行的服务端/域名**，不需要 VPS 部署。
> 交接与改动规则见 [../handover/UPGRADE.md](../handover/UPGRADE.md)。

## 1. 发布信息

| 项 | 值 |
|---|---|
| 产物 | GitHub Releases 多平台二进制（见 `.github/workflows/release.yml`） |
| 域名 / 服务器 | 无（CLI 工具） |
| 分发方式 | 待决策：`SCN-01`（public 直发 / 私有网关后下载 / 仅内部源码构建） |
| 构建缓存 | 无 |

## 2. 本地/CI 构建

```bash
cargo build --release
cargo test
cargo audit
# 发布：打 tag 触发 release workflow，产出 5 平台资产 + sha256sums.txt
```

## 3. 运维注意

- 仓库无服务器凭据；GitHub Actions 依赖应 pin 到 SHA（`SCN-03`）。
- `install.sh` / README 的下载地址需指向自有仓库 release（当前历史问题见 `docs/handover/UPGRADE.md` / 方案 `SCN-02`）。
- 若将来提供 Web/服务模式：不要在控制面把 CLI 包成"传参即执行"接口（`SCN-04`），应做固定参数模板的作业队列。
