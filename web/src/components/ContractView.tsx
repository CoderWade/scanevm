import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import type {
  AnalysisResponse,
  BundleResponse,
  ChainInfo,
  CodeResponse,
  ContractResponse,
  DecompileResponse,
  SourceReport,
} from "../lib/types";
import { formatAgo, formatBytes, pushRecent, shortAddress } from "../lib/format";
import { FileTree, type TreeSection } from "./FileTree";
import { AnalysisPanel } from "./AnalysisPanel";
import { contractHash } from "../lib/hash";

const CodeViewer = lazy(() => import("./CodeMirror"));

interface FileEntry {
  path: string;
  content: string;
  main?: boolean;
  language?: string;
  scope: "root" | "impl";
}

function languageForPath(path: string, fallback?: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".sol")) return "solidity";
  if (lower.endsWith(".vy")) return "vyper";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".yul")) return "yul";
  return fallback || "plain";
}

function chunkBytecode(code: string): string {
  if (!code) return "";
  const body = code.replace(/^0x/, "");
  const lines: string[] = [];
  for (let i = 0; i < body.length; i += 64) {
    lines.push(body.slice(i, i + 64));
  }
  return lines.join("\n");
}

function explorerUrl(chain: ChainInfo | undefined, kind: "address" | "tx", value: string): string | null {
  if (!chain?.explorer) return null;
  const base = chain.explorer.replace(/\/$/, "");
  return `${base}/${kind}/${value}`;
}

function providerLabel(r: SourceReport): string {
  if (r.source) {
    return `${r.source.meta.provider} (${r.source.meta.match})`;
  }
  if (r.status === "not_verified") return "未验证";
  if (r.status === "no_code") return "无合约代码";
  if (r.status === "error") return `错误：${r.error?.kind || "未知"}`;
  return r.status;
}

export function ContractView({
  chainParam,
  addressParam,
  chains,
  dark,
  onOpenContract,
  onOpenTx,
  onAuthLost,
}: {
  chainParam: string;
  addressParam: string;
  chains: ChainInfo[];
  dark: boolean;
  onOpenContract: (chain: string, address: string) => void;
  onOpenTx: (chain: string, hash: string) => void;
  onAuthLost: () => void;
}) {
  const [data, setData] = useState<ContractResponse | null>(null);
  const [rootBundle, setRootBundle] = useState<BundleResponse | null>(null);
  const [implBundle, setImplBundle] = useState<BundleResponse | null>(null);
  const [rootCode, setRootCode] = useState<CodeResponse | null>(null);
  const [analysis, setAnalysis] = useState<AnalysisResponse | null>(null);
  const [decompile, setDecompile] = useState<DecompileResponse | null>(null);
  const [decompileError, setDecompileError] = useState<string | null>(null);
  const [decompileLoading, setDecompileLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detailNote, setDetailNote] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [searchSignal, setSearchSignal] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const chainNum = chainParam;
  const chainInfo = chains.find((c) => c.name === chainParam || String(c.id) === chainParam);
  const chainTitle = chainInfo?.title || chainParam;
  const chainName = chainInfo?.name || chainParam;
  const explorer = explorerUrl(chainInfo, "address", addressParam);

  const load = useCallback(
    async (refresh = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const signal = controller.signal;
      setLoading(true);
      setError(null);
      setDetailNote(null);
      setRootBundle(null);
      setImplBundle(null);
      setRootCode(null);
      setAnalysis(null);
      setDecompile(null);
      setDecompileError(null);
      setDecompileLoading(false);
      setData(null);
      try {
        const contract = await api.contract(chainNum, addressParam, refresh, signal);
        setData(contract);

        const rootHasSource = !!contract.root.source;
        if (rootHasSource) {
          const bundle = await api.bundle(chainNum, contract.root.address, signal);
          setRootBundle(bundle);
          const main = bundle.files.find((f) => f.main) || bundle.files[0];
          if (main) setSelectedKey(`root:${main.path}`);
        } else if (contract.root.code && contract.root.code.size > 0) {
          // 未验证合约：取字节码、evmole 分析与服务端反编译
          setSelectedKey("decompiled");
          setDecompileLoading(true);
          const [code, ana, dec] = await Promise.allSettled([
            api.code(chainNum, contract.root.address, signal),
            api.analysis(chainNum, contract.root.address, false, signal),
            api.decompile(chainNum, contract.root.address, false, signal),
          ]);
          if (code.status === "fulfilled") setRootCode(code.value);
          if (ana.status === "fulfilled") {
            setAnalysis(ana.value);
          } else if (ana.status === "rejected" && (ana.reason as Error).name !== "AbortError") {
            setDetailNote(`字节码分析失败：${(ana.reason as Error).message}`);
          }
          if (dec.status === "fulfilled") {
            setDecompile(dec.value);
            setDecompileError(null);
          } else if (dec.status === "rejected" && (dec.reason as Error).name !== "AbortError") {
            setDecompileError((dec.reason as Error).message);
          }
          setDecompileLoading(false);
        }

        // 单实现代理：同时取实现的源码 bundle
        if (
          contract.resolution &&
          contract.resolution.kind !== "none" &&
          !contract.resolution.facets?.length &&
          contract.resolution.implementation
        ) {
          const impl =
            contract.implementations.find((r) =>
              r.address.toLowerCase() === contract.resolution!.implementation!.toLowerCase()
            ) || contract.implementations[0];
          if (impl?.source) {
            try {
              const bundle = await api.bundle(chainNum, impl.address, signal);
              setImplBundle(bundle);
              if (!rootHasSource) {
                const main = bundle.files.find((f) => f.main) || bundle.files[0];
                if (main) setSelectedKey(`impl:${main.path}`);
              }
            } catch (e) {
              setDetailNote(`实现合约源码加载失败：${(e as Error).message}`);
            }
          }
        }

        pushRecent({
          kind: "contract",
          chain: Number(chainInfo?.id || chainParam),
          value: contract.root.address,
          label: contract.root.source?.meta.name || undefined,
          at: Date.now(),
        });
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
    },
    [chainNum, addressParam, chainInfo, onAuthLost]
  );

  const retryDecompile = useCallback(async () => {
    if (!data) return;
    const signal = abortRef.current?.signal;
    setDecompileLoading(true);
    setDecompileError(null);
    try {
      const dec = await api.decompile(chainNum, data.root.address, false, signal);
      setDecompile(dec);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setDecompileError((e as Error).message);
    } finally {
      setDecompileLoading(false);
    }
  }, [chainNum, data]);

  useEffect(() => {
    void load(false);
    return () => abortRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainParam, addressParam]);

  const files = useMemo<FileEntry[]>(() => {
    const out: FileEntry[] = [];
    if (rootBundle) {
      for (const f of rootBundle.files) {
        out.push({
          path: f.path,
          content: f.content,
          main: f.main,
          language: languageForPath(f.path, rootBundle.meta.language),
          scope: "root",
        });
      }
    }
    if (implBundle) {
      for (const f of implBundle.files) {
        out.push({
          path: f.path,
          content: f.content,
          main: f.main,
          language: languageForPath(f.path, implBundle.meta.language),
          scope: "impl",
        });
      }
    }
    return out;
  }, [rootBundle, implBundle]);

  const rootFiles = files.filter((f) => f.scope === "root");
  const implFiles = files.filter((f) => f.scope === "impl");
  const hasRootSource = rootFiles.length > 0;
  const selected = useMemo(() => {
    if (selectedKey === "bytecode" || selectedKey === "analysis" || selectedKey === "decompiled") {
      return { kind: selectedKey as "bytecode" | "analysis" | "decompiled" };
    }
    const [scope, ...rest] = selectedKey.split(":");
    const path = rest.join(":");
    const file = files.find((f) => f.scope === scope && f.path === path) || null;
    return file ? { kind: "file" as const, file } : null;
  }, [selectedKey, files]);

  const sections = useMemo<TreeSection[]>(() => {
    if (!data) return [];
    const rootReport = data.root;
    const out: TreeSection[] = [];

    if (hasRootSource) {
      out.push({
        key: "root",
        title: rootReport.source?.meta.name || "合约",
        subtitle: `${rootFiles.length} 文件`,
        hint: rootReport.source?.meta.compiler?.version || undefined,
        files: rootFiles.map((f) => ({
          path: f.path,
          badge: f.main ? "主" : undefined,
        })),
        activePath: selected?.kind === "file" && selected.file.scope === "root" ? selected.file.path : null,
        onSelect: (p) => {
          setSelectedKey(`root:${p}`);
          setSidebarOpen(false);
        },
      });
    } else if (rootReport.code && rootReport.code.size > 0) {
      out.push({
        key: "unverified",
        title: rootReport.source?.meta.name || "未验证合约",
        subtitle: formatBytes(rootReport.code.size),
        hint: "反编译 + 字节码 + evmole 分析",
        files: [
          { path: "decompiled", subtitle: "Decompiled.sol" },
          { path: "bytecode", subtitle: "bytecode" },
          ...(analysis ? [{ path: "analysis", subtitle: "evmole 分析" }] : []),
        ],
        activePath:
          selected?.kind === "decompiled"
            ? "decompiled"
            : selected?.kind === "bytecode"
              ? "bytecode"
              : selected?.kind === "analysis"
                ? "analysis"
                : null,
        onSelect: (p) => {
          setSelectedKey(p === "analysis" ? "analysis" : p === "decompiled" ? "decompiled" : "bytecode");
          setSidebarOpen(false);
        },
      });
    }

    if (implBundle) {
      const resolution = data.resolution;
      out.push({
        key: "impl",
        title: "实现合约",
        subtitle: resolution?.implementation ? shortAddress(resolution.implementation) : undefined,
        hint: resolution?.kind || undefined,
        files: implFiles.map((f) => ({
          path: f.path,
          badge: f.main ? "主" : undefined,
        })),
        activePath: selected?.kind === "file" && selected.file.scope === "impl" ? selected.file.path : null,
        onSelect: (p) => {
          setSelectedKey(`impl:${p}`);
          setSidebarOpen(false);
        },
      });
    } else if (data.resolution && data.resolution.kind !== "none") {
      const res = data.resolution;
      if (res.facets && res.facets.length > 0) {
        out.push({
          key: "facets",
          title: `Facets (${res.facets.length})`,
          subtitle: res.kind,
          hint: "点击打开 facet 合约",
          files: res.facets.map((f) => ({
            path: f.address,
            subtitle: f.selectors?.length ? `${f.selectors.length} selectors` : undefined,
          })),
          activePath: null,
          onSelect: (p) => onOpenContract(chainName, p),
          emptyText: "没有 facets",
        });
      } else if (res.implementation) {
        out.push({
          key: "impl-link",
          title: "实现合约",
          subtitle: shortAddress(res.implementation),
          hint: res.kind,
          files: [{ path: res.implementation, subtitle: "打开实现合约" }],
          activePath: null,
          onSelect: (p) => onOpenContract(chainName, p),
        });
      }
    }
    return out;
  }, [data, hasRootSource, rootFiles, implFiles, implBundle, analysis, selected, chainName, onOpenContract]);

  if (loading) {
    return (
      <div className="state-panel">
        <div className="spinner" aria-hidden="true" />
        <p>正在读取 {shortAddress(addressParam, 10, 8)} …</p>
        <p className="small dim">首次抓取会依次查询 Sourcify / Etherscan / Blockscout / Routescan</p>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="state-panel">
        <h2>无法读取合约</h2>
        <p className="error-text">{error || "未知错误"}</p>
        <div className="state-actions">
          <button type="button" className="btn" onClick={() => void load(true)}>
            重试
          </button>
          {explorer && (
            <a className="btn ghost" href={explorer} target="_blank" rel="noopener noreferrer">
              在浏览器打开 ↗
            </a>
          )}
        </div>
      </div>
    );
  }

  const root = data.root;
  const meta = root.source?.meta;
  const res = data.resolution;
  const isProxy = !!res && res.kind !== "none";
  const codeContent = rootCode?.code || "";
  const displayBytecode = chunkBytecode(codeContent);

  return (
    <div className="contract-view">
      <header className="contract-head">
        <div className="contract-title">
          <div className="crumb small dim">
            <span>{chainTitle}</span>
            <span>/</span>
            <span className="mono">{shortAddress(root.address, 8, 6)}</span>
          </div>
          <h1>
            {meta?.name || (root.status === "not_verified" ? "未验证合约" : "合约")}{" "}
            <span className={`status-pill status-${root.status}`}>{providerLabel(root)}</span>
          </h1>
          <div className="meta-row small dim">
            {meta?.compiler?.version && <span>solc {meta.compiler.version}</span>}
            {meta?.license && <span>{meta.license}</span>}
            {root.code && <span>{root.code.size} bytes</span>}
            {isProxy && (
              <span className="proxy-pill">
                {res!.kind}
                {res!.variant ? ` (${res!.variant})` : ""}
              </span>
            )}
            {meta?.fetched_at && <span>{formatAgo(meta.fetched_at)}</span>}
          </div>
        </div>
        <div className="contract-actions">
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              navigator.clipboard?.writeText(root.address).then(() => setDetailNote("地址已复制")).catch(() => setDetailNote("复制失败，请手动选择地址复制"));
            }}
          >
            复制地址
          </button>
          <button type="button" className="btn ghost" onClick={() => void load(true)}>
            刷新
          </button>
          {explorer && (
            <a className="btn ghost" href={explorer} target="_blank" rel="noopener noreferrer">
              浏览器 ↗
            </a>
          )}
        </div>
      </header>

      {detailNote && <div className="notice">{detailNote}</div>}
      {root.error && root.status !== "not_verified" && (
        <div className="notice warn">
          {root.error.kind}: {root.error.message}
        </div>
      )}
      {root.status === "no_code" && (
        <div className="state-panel compact">
          <p>该地址在 {chainTitle} 上没有合约代码（EOA 或尚未部署）。</p>
          {root.code?.delegation && (
            <button type="button" className="btn" onClick={() => onOpenContract(chainName, root.code!.delegation!)}>
              打开 EIP-7702 委托地址 {shortAddress(root.code.delegation)}
            </button>
          )}
        </div>
      )}
      {isProxy && res?.facets && res.facets.length > 0 && (
        <div className="notice">
          这是一个 {res.kind}（{res.facets.length} 个 facets）。左侧已列出 facets，点击可逐个查看源码。
        </div>
      )}

      <div className={`workbench ${sidebarOpen ? "sidebar-open" : ""}`}>
        <aside className="sidebar">
          <FileTree sections={sections} />
        </aside>
        {sidebarOpen && <div className="scrim" onClick={() => setSidebarOpen(false)} />}
        <section className="viewer">
          <div className="viewer-bar">
            <button
              type="button"
              className="btn ghost sidebar-toggle"
              onClick={() => setSidebarOpen(true)}
            >
              文件
            </button>
            <span className="mono viewer-path">
              {selected?.kind === "file"
                ? `${selected.file.scope === "impl" ? "impl · " : ""}${selected.file.path}`
                : selected?.kind === "decompiled"
                  ? "Decompiled.sol"
                  : selected?.kind === "analysis"
                    ? "evmole 分析"
                    : selected?.kind === "bytecode"
                      ? "bytecode"
                      : "未选择文件"}
            </span>
            <div className="viewer-actions">
              {selected?.kind === "file" && (
                <>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => {
                      navigator.clipboard?.writeText(selected.file.content).then(() => setDetailNote("源码已复制")).catch(() => setDetailNote("复制失败，请手动选择源码复制"));
                    }}
                  >
                    复制
                  </button>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => setSearchSignal((n) => n + 1)}
                  >
                    搜索
                  </button>
                </>
              )}
              {selected?.kind === "decompiled" &&
              (decompile ? (
                <Suspense fallback={<div className="state-panel compact">加载代码查看器…</div>}>
                  <CodeViewer
                    value={decompile.solidity}
                    language="solidity"
                    dark={dark}
                    searchSignal={searchSignal}
                  />
                </Suspense>
              ) : decompileLoading ? (
                <div className="state-panel compact">
                  <div className="spinner" aria-hidden="true" />
                  <p className="dim">正在反编译（服务端 evmole 分析）…</p>
                </div>
              ) : (
                <div className="state-panel compact">
                  <p className="error-text">{decompileError || "反编译结果不可用"}</p>
                  <div className="state-actions">
                    <button type="button" className="btn small" onClick={() => void retryDecompile()}>
                      重试反编译
                    </button>
                  </div>
                </div>
              ))}
            {selected?.kind === "bytecode" && (
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => {
                    navigator.clipboard?.writeText(codeContent).then(() => setDetailNote("字节码已复制")).catch(() => setDetailNote("复制失败，请手动选择字节码复制"));
                  }}
                >
                  复制
                </button>
              )}
              {selected?.kind === "decompiled" && decompile && (
                <>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => {
                      navigator.clipboard?.writeText(decompile.solidity).then(() => setDetailNote("反编译代码已复制")).catch(() => setDetailNote("复制失败，请手动选择代码复制"));
                    }}
                  >
                    复制
                  </button>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => setSearchSignal((n) => n + 1)}
                  >
                    搜索
                  </button>
                </>
              )}
            </div>
          </div>
          <div className="viewer-body">
            {selected?.kind === "file" && (
              <Suspense fallback={<div className="state-panel compact">加载代码查看器…</div>}>
                <CodeViewer
                  value={selected.file.content}
                  language={selected.file.language}
                  dark={dark}
                  searchSignal={searchSignal}
                />
              </Suspense>
            )}
            {selected?.kind === "bytecode" &&
              (displayBytecode ? (
                <Suspense fallback={<div className="state-panel compact">加载代码查看器…</div>}>
                  <CodeViewer value={displayBytecode} language="plain" dark={dark} />
                </Suspense>
              ) : (
                <div className="state-panel compact">
                  <p className="dim">字节码加载中或不可用。</p>
                </div>
              ))}
            {selected?.kind === "analysis" &&
              (analysis ? (
                <AnalysisPanel analysis={analysis} />
              ) : (
                <div className="state-panel compact">
                  <p className="dim">分析结果不可用。</p>
                </div>
              ))}
            {!selected && (
              <div className="state-panel compact">
                <p className="dim">从左侧选择一个文件查看代码。</p>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
