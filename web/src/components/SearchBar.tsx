import { useState, type FormEvent } from "react";
import type { ChainInfo } from "../lib/types";
import { api } from "../lib/api";

export function SearchBar({
  chains,
  chainId,
  onChainChange,
  onNavigate,
  compact = false,
}: {
  chains: ChainInfo[];
  chainId: number;
  onChainChange: (id: number) => void;
  onNavigate: (target: { kind: "contract" | "tx"; chain: string; value: string }) => void;
  compact?: boolean;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mainnets = chains.filter((c) => !c.testnet);
  const testnets = chains.filter((c) => c.testnet);
  const selected = chains.find((c) => c.id === chainId);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const value = q.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.target(value, selected?.name || "ethereum");
      if (res.tx) {
        onNavigate({ kind: "tx", chain: String(res.chain_id), value: res.tx });
      } else if (res.address) {
        onNavigate({ kind: "contract", chain: String(res.chain_id), value: res.address });
      } else {
        setError("未能识别目标");
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={`searchbar ${compact ? "compact" : ""}`} onSubmit={submit} role="search">
      <label className="chain-select">
        <span className="sr-only">链</span>
        <select
          value={chainId}
          onChange={(e) => onChainChange(Number(e.target.value))}
          title="默认链（裸地址使用）"
        >
          <optgroup label="主网">
            {mainnets.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </optgroup>
          {testnets.length > 0 && (
            <optgroup label="测试网">
              {testnets.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      <input
        className="search-input"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="粘贴地址、交易哈希或区块浏览器链接"
        spellCheck={false}
        autoComplete="off"
        aria-label="搜索合约地址、交易哈希或链接"
      />
      <button className="search-submit" type="submit" disabled={busy || !q.trim()}>
        {busy ? "解析中…" : "扫描"}
      </button>
      {error && (
        <div className="search-error" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}
