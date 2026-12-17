import { useState, type FormEvent } from "react";
import type { ChainInfo } from "../lib/types";
import { api } from "../lib/api";
import { ChainSelect } from "./ChainSelect";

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
      <ChainSelect chains={chains} value={chainId} onChange={onChainChange} />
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
