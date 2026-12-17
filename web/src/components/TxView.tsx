import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import type { ChainInfo, SourceReport, TxTrace } from "../lib/types";
import { pushRecent, shortAddress } from "../lib/format";
import type { RecentEntry } from "../lib/format";
import type { WorkspaceTab } from "../lib/tabs";
import { StatusBar, TabBar } from "./WorkspaceChrome";

interface RowState {
  address: string;
  name?: string;
  status?: SourceReport["status"];
  source?: string;
  error?: string;
}

function reportBadge(r: RowState): string {
  if (r.error) return "查询失败";
  if (!r.status) return "查询中…";
  if (r.status === "not_verified") return "unverified";
  if (r.status === "no_code") return "no code";
  if (r.status === "error") return "error";
  return r.source || r.status;
}

export function TxView({
  chainParam,
  hashParam,
  chains,
  tabs,
  activeTabKey,
  onSelectTab,
  onCloseTab,
  onUpdateTab,
  onOpenContract,
  onAuthLost,
}: {
  chainParam: string;
  hashParam: string;
  chains: ChainInfo[];
  tabs: WorkspaceTab[];
  activeTabKey: string;
  onSelectTab: (key: string) => void;
  onCloseTab: (key: string) => void;
  onUpdateTab: (key: string, patch: Partial<WorkspaceTab>) => void;
  recent: RecentEntry[];
  onOpenRecent: (entry: RecentEntry) => void;
  onOpenContract: (chain: string, address: string) => void;
  onAuthLost: () => void;
}) {
  const [tx, setTx] = useState<TxTrace | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const cancelledRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const chainInfo = chains.find((c) => c.name === chainParam || String(c.id) === chainParam);
  const chainTitle = chainInfo?.title || chainParam;
  const chainName = chainInfo?.name || chainParam;
  const explorer = chainInfo?.explorer
    ? `${chainInfo.explorer.replace(/\/$/, "")}/tx/${hashParam}`
    : null;

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const signal = controller.signal;
    setLoading(true);
    setError(null);
    setTx(null);
    setRows({});
    try {
      const t = await api.tx(chainParam, hashParam, signal);
      setTx(t);
      onUpdateTab(activeTabKey, { label: `Tx ${shortAddress(t.hash)}` });
      pushRecent({
        kind: "tx",
        chain: Number(chainInfo?.id || chainParam),
        value: t.hash,
        at: Date.now(),
      });
      // 逐个补全合约名称/源码状态（限并发 3，避免同时打满上游）
      cancelledRef.current = false;
      const list = t.contracts;
      let idx = 0;
      const worker = async () => {
        while (!cancelledRef.current) {
          const i = idx++;
          if (i >= list.length) return;
          const c = list[i];
          setRows((prev) => ({
            ...prev,
            [c.address]: prev[c.address] || { address: c.address },
          }));
          try {
            const rep = await api.contract(chainName, c.address, false, signal);
            if (cancelledRef.current) return;
            setRows((prev) => ({
              ...prev,
              [c.address]: {
                address: c.address,
                name: rep.root.source?.meta.name || undefined,
                status: rep.root.status,
                source: rep.root.source
                  ? `${rep.root.source.meta.provider} (${rep.root.source.meta.match})`
                  : undefined,
              },
            }));
          } catch (e) {
            if (cancelledRef.current) return;
            setRows((prev) => ({
              ...prev,
              [c.address]: {
                address: c.address,
                error: (e as Error).message,
              },
            }));
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      if (e instanceof ApiError && e.status === 401) {
        onAuthLost();
        setError("登录已失效，请重新从工作台进入。");
      } else {
        setError((e as Error).message);
      }
    } finally {
      if (!signal.aborted) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainParam, hashParam]);

  useEffect(() => {
    void load();
    return () => {
      cancelledRef.current = true;
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainParam, hashParam]);

  if (loading && !tx) {
    return (
      <div className="main">
        <div className="detail empty-state">
          <div className="state-panel">
            <div className="spinner" aria-hidden="true" />
            <p>正在追踪交易 {shortAddress(hashParam, 10, 8)} …</p>
            <p className="small dim">依次尝试 Blockscout raw-trace / 公共 RPC trace / receipt 回退</p>
          </div>
        </div>
      </div>
    );
  }

  if (error || !tx) {
    return (
      <div className="main">
        <div className="detail empty-state">
          <div className="state-panel">
            <h2>无法读取交易</h2>
            <p className="error-text">{error || "未知错误"}</p>
            <div className="state-actions">
              <button type="button" className="btn" onClick={() => void load()}>
                重试
              </button>
              {explorer && (
                <a className="btn ghost" href={explorer} target="_blank" rel="noopener noreferrer">
                  在浏览器打开 ↗
                </a>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const rightStatus = [
    { text: `${chainTitle}:${shortAddress(tx.hash)}`, title: tx.hash },
    { text: `${tx.contracts.length} contracts · ${tx.source}${tx.source_host ? ` @ ${tx.source_host}` : ""}` },
  ];

  return (
    <div className="main side-empty">
      <section className="detail">
        <TabBar tabs={tabs} activeKey={activeTabKey} onSelect={onSelectTab} onClose={onCloseTab} />
        {tx.incomplete && (
          <div className="banner">
            <span>
              无完整 trace，仅列出 receipt 中的合约（被调用合约与事件发出者，以及代理实现）；未发事件的内部调用可能缺失。
            </span>
          </div>
        )}
        <div className="editor-wrap">
          <div className="tx-view">
            <header className="contract-head">
              <div className="contract-title">
                <div className="crumb small dim">
                  <span>{chainTitle}</span>
                  <span>/</span>
                  <span className="mono">{shortAddress(tx.hash, 8, 6)}</span>
                </div>
                <h1>
                  Transaction{" "}
                  <span className={`status-pill ${tx.status === "success" ? "ok" : "bad"}`}>
                    {tx.status || "unknown"}
                  </span>
                </h1>
                <div className="meta-row small dim">
                  {tx.block != null && <span>block {tx.block}</span>}
                  <span>
                    source: {tx.source}
                    {tx.source_host ? ` @ ${tx.source_host}` : ""}
                  </span>
                  {tx.frames != null && <span>{tx.frames} frames</span>}
                  <span>{tx.contracts.length} contracts</span>
                </div>
              </div>
              <div className="contract-actions">
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => {
                    navigator.clipboard?.writeText(tx.hash).catch(() => undefined);
                  }}
                >
                  复制哈希
                </button>
                <button type="button" className="btn ghost small" onClick={() => void load()}>
                  刷新
                </button>
                {explorer && (
                  <a className="btn ghost small" href={explorer} target="_blank" rel="noopener noreferrer">
                    浏览器 ↗
                  </a>
                )}
              </div>
            </header>

            {tx.notes && tx.notes.length > 0 && (
              <details className="notes small dim">
                <summary>追踪过程备注（{tx.notes.length}）</summary>
                <ul>
                  {tx.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              </details>
            )}

            <div className="tx-meta small">
              {tx.from && (
                <span>
                  from <span className="mono">{tx.from}</span>
                </span>
              )}
              {tx.to && (
                <span>
                  to <span className="mono">{tx.to}</span>
                </span>
              )}
            </div>

            <div className="table-wrap">
              <table className="data-table tx-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Depth</th>
                    <th>Address</th>
                    <th>Name</th>
                    <th>Kinds</th>
                    <th>Source</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {tx.contracts.map((c, i) => {
                    const r = rows[c.address] || { address: c.address };
                    return (
                      <tr key={`${c.address}:${i}`}>
                        <td className="mono">{i + 1}</td>
                        <td className="mono">{c.depth}</td>
                        <td className="mono">{shortAddress(c.address, 10, 8)}</td>
                        <td>{r.name || <span className="dim">—</span>}</td>
                        <td className="mono small">{c.kinds.join(", ")}</td>
                        <td>
                          <span className="small">{reportBadge(r)}</span>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn ghost small"
                            onClick={() => onOpenContract(chainName, c.address)}
                          >
                            查看源码
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        <StatusBar
          left={`Transaction ${tx.hash}`}
          leftTitle={tx.hash}
          right={rightStatus}
        />
      </section>
    </div>
  );
}
