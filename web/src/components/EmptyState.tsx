import type { RecentEntry } from "../lib/format";
import { shortAddress } from "../lib/format";

export function EmptyState({
  chains,
  recent,
  onOpenRecent,
  onExample,
}: {
  chains: Array<{ id: number; name: string; title: string }>;
  recent: RecentEntry[];
  onOpenRecent: (entry: RecentEntry) => void;
  onExample: (kind: "contract" | "tx", chain: string, value: string) => void;
}) {
  const chainTitle = (id: number) => chains.find((c) => c.id === id)?.title || String(id);
  return (
    <div className="empty">
      <div className="empty-hero">
        <img src="/favicon.svg" alt="" width="48" height="48" />
        <h1>读取任意合约的代码</h1>
        <p className="dim">
          已验证源码来自 Sourcify / Etherscan / Blockscout / Routescan；代理自动跟进实现、交易按调用顺序展开、
          未验证合约做字节码分析。
        </p>
      </div>

      <div className="examples">
        <span className="small dim">示例</span>
        <button
          type="button"
          className="example-chip"
          onClick={() => onExample("contract", "1", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")}
        >
          USDC 代理
        </button>
        <button
          type="button"
          className="example-chip"
          onClick={() =>
            onExample(
              "tx",
              "1",
              "0xe1752a5182adbf36bb14d21d3952f649b56ee98fbfa0fd38093700da385947bd"
            )
          }
        >
          Uniswap 兑换交易
        </button>
        <button
          type="button"
          className="example-chip"
          onClick={() => onExample("contract", "8453", "0x0bc5ee987573fe335687310f896bb32de25db8ea")}
        >
          Base 未验证合约
        </button>
      </div>

      {recent.length > 0 && (
        <section className="recent">
          <h2>最近</h2>
          <ul>
            {recent.map((r) => (
              <li key={`${r.kind}:${r.chain}:${r.value}:${r.at}`}>
                <button type="button" className="recent-row" onClick={() => onOpenRecent(r)}>
                  <span className="recent-kind">{r.kind === "tx" ? "TX" : "合约"}</span>
                  <span className="recent-label mono">
                    {r.label || shortAddress(r.value, 10, 8)}
                  </span>
                  <span className="recent-chain small dim">{chainTitle(r.chain)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="features">
        <h2>能做什么</h2>
        <ul className="feature-grid">
          <li>
            <strong>多链源码查询</strong>
            <span className="dim">23 条主网 + 8 条测试网，无需 API Key（Etherscan key 可选增强）</span>
          </li>
          <li>
            <strong>代理自动解析</strong>
            <span className="dim">EIP-7702 / 1167 / 1967 / 1822 / Beacon / Safe / Diamond / Selector Router</span>
          </li>
          <li>
            <strong>交易调用链</strong>
            <span className="dim">按 call 顺序列出交易涉及的所有合约与源码</span>
          </li>
          <li>
            <strong>未验证合约分析</strong>
            <span className="dim">evmole 提取函数选择器、参数类型、状态可变性、存储槽与代理线索</span>
          </li>
          <li>
            <strong>全文搜索</strong>
            <span className="dim">在打开的文件中按正则/大小写/全词搜索并跳转</span>
          </li>
          <li>
            <strong>可分享链接</strong>
            <span className="dim">地址栏 hash 保存当前开链、合约与选中文件</span>
          </li>
        </ul>
      </section>
    </div>
  );
}
