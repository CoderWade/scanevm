import { useCallback, useEffect, useMemo, useState } from "react";
import { api, setUnauthorizedHandler } from "./lib/api";
import type { ChainInfo } from "./lib/types";
import { contractHash, parseHash, txHash, type Target } from "./lib/hash";
import { loadRecent, type RecentEntry } from "./lib/format";
import { loadTabs, saveTabs, tabKey, type WorkspaceTab } from "./lib/tabs";
import { SearchBar } from "./components/SearchBar";
import { WorkspaceAccountMenu } from "./components/WorkspaceAccountMenu";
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

function hashForTab(t: WorkspaceTab): string {
  return t.kind === "tx" ? txHash(t.chain, t.value) : contractHash(t.chain, t.value);
}

function tabForTarget(target: Target): WorkspaceTab | null {
  if (target.kind === "home") return null;
  const value = target.kind === "tx" ? target.hash : target.address;
  return {
    key: tabKey(target.kind, target.chain, value),
    kind: target.kind,
    chain: target.chain,
    value,
  };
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
  const [tabs, setTabs] = useState<WorkspaceTab[]>(() => loadTabs());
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
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // 当前目标变化时确保标签存在，并持久化
  useEffect(() => {
    const tab = tabForTarget(target);
    if (!tab) return;
    setTabs((prev) => {
      if (prev.some((t) => t.key === tab.key)) return prev;
      return [...prev, tab].slice(-12);
    });
  }, [target]);

  useEffect(() => {
    saveTabs(tabs);
  }, [tabs]);

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    api
      .chains(controller.signal)
      .then((data) => {
        if (!alive) return;
        setChains(data.chains);
        setChainsError(null);
        if (data.chains.length > 0 && !data.chains.some((c) => c.id === chainId)) {
          const fallback =
            data.chains.find((c) => c.name === "ethereum") ||
            data.chains.find((c) => !c.testnet) ||
            data.chains[0];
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

  const openTab = useCallback((key: string) => {
    const tab = tabs.find((t) => t.key === key);
    if (!tab) return;
    window.location.hash = hashForTab(tab);
  }, [tabs]);

  const closeTab = useCallback(
    (key: string) => {
      const idx = tabs.findIndex((t) => t.key === key);
      if (idx < 0) return;
      const next = tabs.filter((t) => t.key !== key);
      setTabs(next);
      if (tabForTarget(target)?.key === key) {
        const fallback = next[Math.min(idx, next.length - 1)];
        window.location.hash = fallback ? hashForTab(fallback) : "";
      }
    },
    [tabs, target]
  );

  const updateTab = useCallback((key: string, patch: Partial<WorkspaceTab>) => {
    setTabs((prev) => prev.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  }, []);

  const activeTab = useMemo(() => tabForTarget(target), [target]);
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
      <header className="toolbar">
        <div className="tb-side">
          <a
            className="brand"
            href="#"
            onClick={(e) => {
              e.preventDefault();
              window.location.hash = "";
              setTarget({ kind: "home" });
            }}
            title="Contracts"
            aria-label="Contracts"
          >
            <img className="brand-ic" src="/favicon.svg" width={20} height={20} alt="" />
            scan
          </a>
        </div>
        <div className="tb-center">
          <SearchBar
            chains={chains}
            chainId={chainId}
            onChainChange={changeChain}
            onNavigate={navigate}
          />
        </div>
        <div className="tb-side tb-end">
          <button
            type="button"
            className="icon-btn"
            title={theme === "dark" ? "Switch to light" : "Switch to dark"}
            aria-label="切换主题"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "☀" : "☾"}
          </button>
          <a
            className="gh"
            href="https://github.com/CoderWade/scanevm"
            target="_blank"
            rel="noopener noreferrer"
            title="scanevm on GitHub"
            aria-label="scanevm on GitHub"
          >
            <svg viewBox="0 0 16 16" width="17" height="17" fill="currentColor" aria-hidden="true">
              <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
            </svg>
          </a>
          <WorkspaceAccountMenu onAuthLost={() => setAuthLost(true)} />
        </div>
      </header>

      {chainsError && <div className="banner">链列表加载失败：{chainsError}</div>}
      {authLost && (
        <div className="banner">
          登录已失效。<a href={loginHref}>重新从工作台进入 →</a>
        </div>
      )}

      {target.kind === "home" && (
        <div className="main home">
          <EmptyState
            chains={chains}
            recent={recent}
            onOpenRecent={openRecent}
            onExample={(kind, chain, value) => navigate({ kind, chain, value })}
          />
        </div>
      )}
      {target.kind === "contract" && (
        <ContractView
          chainParam={target.chain}
          addressParam={target.address}
          chains={chains}
          dark={theme === "dark"}
          tabs={tabs}
          activeTabKey={activeTab?.key || ""}
          onSelectTab={openTab}
          onCloseTab={closeTab}
          onUpdateTab={updateTab}
          recent={recent}
          onOpenRecent={openRecent}
          onOpenContract={(chain, address) => navigate({ kind: "contract", chain, value: address })}
          onAuthLost={() => setAuthLost(true)}
        />
      )}
      {target.kind === "tx" && (
        <TxView
          chainParam={target.chain}
          hashParam={target.hash}
          chains={chains}
          tabs={tabs}
          activeTabKey={activeTab?.key || ""}
          onSelectTab={openTab}
          onCloseTab={closeTab}
          onUpdateTab={updateTab}
          recent={recent}
          onOpenRecent={openRecent}
          onOpenContract={(chain, address) => navigate({ kind: "contract", chain, value: address })}
          onAuthLost={() => setAuthLost(true)}
        />
      )}
    </div>
  );
}
