import { useCallback, useEffect, useMemo, useState } from "react";
import { api, setUnauthorizedHandler } from "./lib/api";
import type { ChainInfo } from "./lib/types";
import { contractHash, parseHash, txHash } from "./lib/hash";
import { loadRecent, type RecentEntry } from "./lib/format";
import { SearchBar } from "./components/SearchBar";
import { WorkspaceBadge } from "./components/WorkspaceBadge";
import { EmptyState } from "./components/EmptyState";
import { ContractView } from "./components/ContractView";
import { TxView } from "./components/TxView";

const CHAIN_KEY = "scanevm.chain";
const THEME_KEY = "scanevm.theme";

type ThemePref = "light" | "dark";

function initialTheme(): ThemePref {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    /* ignore */
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export default function App() {
  const [chains, setChains] = useState<ChainInfo[]>([]);
  const [chainId, setChainId] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(CHAIN_KEY));
      if (Number.isFinite(saved) && saved > 0) return saved;
    } catch {
      /* ignore */
    }
    return 1;
  });
  const [theme, setTheme] = useState<ThemePref>(initialTheme);
  const [target, setTarget] = useState(() => parseHash(window.location.hash));
  const [recent, setRecent] = useState<RecentEntry[]>(() => loadRecent());
  const [chainsError, setChainsError] = useState<string | null>(null);
  const [authLost, setAuthLost] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  useEffect(() => {
    setUnauthorizedHandler(() => setAuthLost(true));
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    const onHash = () => {
      setTarget(parseHash(window.location.hash));
      setRecent(loadRecent());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    api
      .chains(controller.signal)
      .then((data) => {
        if (!alive) return;
        setChains(data.chains);
        setChainsError(null);
        // 默认链不在列表里时回落到 ethereum 或第一条主网
        if (data.chains.length > 0 && !data.chains.some((c) => c.id === chainId)) {
          const fallback = data.chains.find((c) => c.name === "ethereum") || data.chains.find((c) => !c.testnet) || data.chains[0];
          setChainId(fallback.id);
        }
      })
      .catch((e) => {
        if (!alive || (e as Error).name === "AbortError") return;
        setChainsError((e as Error).message);
      });
    return () => {
      alive = false;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeChain = useCallback((id: number) => {
    setChainId(id);
    try {
      localStorage.setItem(CHAIN_KEY, String(id));
    } catch {
      /* ignore */
    }
  }, []);

  const navigate = useCallback(
    (t: { kind: "contract" | "tx"; chain: string; value: string }) => {
      const next = t.kind === "tx" ? txHash(t.chain, t.value) : contractHash(t.chain, t.value);
      if (window.location.hash === next) {
        setTarget(parseHash(next));
      } else {
        window.location.hash = next;
      }
    },
    []
  );

  const openRecent = useCallback((r: RecentEntry) => {
    window.location.hash = r.kind === "tx" ? txHash(r.chain, r.value) : contractHash(r.chain, r.value);
  }, []);

  const workspaceUrl = useMemo(() => {
    if (typeof window === "undefined") return "https://workspace.timeminer.cc";
    const h = window.location.hostname;
    if (h === "localhost" || h === "127.0.0.1" || h.endsWith(".localhost")) {
      return "http://localhost:3300";
    }
    return "https://workspace.timeminer.cc";
  }, []);

  const loginHref = `${workspaceUrl}/login?return_to=${encodeURIComponent(`${workspaceUrl}/go/scanevm`)}`;

  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#" onClick={(e) => { e.preventDefault(); window.location.hash = ""; }}>
          <img src="/favicon.svg" alt="" width="22" height="22" />
          <span>scanevm</span>
        </a>
        <SearchBar
          chains={chains}
          chainId={chainId}
          onChainChange={changeChain}
          onNavigate={navigate}
          compact={target.kind !== "home"}
        />
        <div className="top-actions">
          <button
            type="button"
            className="icon-btn"
            title={theme === "dark" ? "切换到亮色" : "切换到暗色"}
            aria-label="切换主题"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "☀" : "☾"}
          </button>
          <WorkspaceBadge onAuthLost={() => setAuthLost(true)} />
        </div>
      </header>

      {chainsError && <div className="notice warn">链列表加载失败：{chainsError}</div>}
      {authLost && (
        <div className="notice warn">
          登录已失效。<a href={loginHref}>重新从工作台进入 →</a>
        </div>
      )}

      <main className="main">
        {target.kind === "home" && (
          <EmptyState
            chains={chains}
            recent={recent}
            onOpenRecent={openRecent}
            onExample={(kind, chain, value) => navigate({ kind, chain, value })}
          />
        )}
        {target.kind === "contract" && (
          <ContractView
            chainParam={target.chain}
            addressParam={target.address}
            chains={chains}
            dark={theme === "dark"}
            onOpenContract={(chain, address) => navigate({ kind: "contract", chain, value: address })}
            onOpenTx={(chain, hash) => navigate({ kind: "tx", chain, value: hash })}
            onAuthLost={() => setAuthLost(true)}
          />
        )}
        {target.kind === "tx" && (
          <TxView
            chainParam={target.chain}
            hashParam={target.hash}
            chains={chains}
            onOpenContract={(chain, address) => navigate({ kind: "contract", chain, value: address })}
            onAuthLost={() => setAuthLost(true)}
          />
        )}
      </main>
      <footer className="footer small dim">
        <span>scanevm · 自托管合约代码阅读器</span>
        <span>·</span>
        <span>源码来自 Sourcify / Etherscan / Blockscout / Routescan，链上读取走公共 RPC</span>
      </footer>
    </div>
  );
}
