import { useRef, useState, type FormEvent } from "react";
import type { ChainInfo } from "../lib/types";
import { api } from "../lib/api";
import { ChainSelect } from "./ChainSelect";

export function SearchBar({
  chains,
  chainId,
  onChainChange,
  onNavigate,
}: {
  chains: ChainInfo[];
  chainId: number;
  onChainChange: (id: number) => void;
  onNavigate: (target: { kind: "contract" | "tx"; chain: string; value: string }) => void;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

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
        setQ("");
      } else if (res.address) {
        onNavigate({ kind: "contract", chain: String(res.chain_id), value: res.address });
        setQ("");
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
    <form className="searchbar" onSubmit={submit} role="search">
      <div className="search">
        <ChainSelect chains={chains} value={chainId} onChange={onChainChange} />
        <span className="search-div" aria-hidden="true" />
        <svg className="search-ic" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <circle cx="6.8" cy="6.8" r="4.6" />
          <path d="M10.2 10.2l4 4" />
        </svg>
        <input
          ref={inputRef}
          id="q"
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Paste an address, transaction hash or explorer link"
          spellCheck={false}
          autoComplete="off"
          aria-label="Paste an address, transaction hash or explorer link"
        />
        {busy && (
          <span className="busy">
            <span className="spin" />
            Scanning…
          </span>
        )}
        {q && !busy && (
          <button
            type="button"
            className="search-clear"
            title="Clear"
            aria-label="清空"
            onClick={() => {
              setQ("");
              setError(null);
              inputRef.current?.focus();
            }}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <circle cx="8" cy="8" r="6.5" fill="currentColor" />
              <path d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6" stroke="var(--control)" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        )}
      </div>
      {error && (
        <div className="search-error" role="alert">
          {error}
        </div>
      )}
    </form>
  );
}
