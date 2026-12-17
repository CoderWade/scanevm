import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../lib/api";
import type {
  BundleResponse,
  ChainInfo,
  CodeResponse,
  ContractResponse,
  SourceReport,
} from "../lib/types";
import { formatBytes, pushRecent, shortAddress } from "../lib/format";
import { FileTree, SidebarRecent, type TreeSection } from "./FileTree";
import {
  decompileContract,
  getCachedArtifacts,
  type DecompileArtifacts,
} from "../lib/decompile";
import type { CursorPos } from "./CodeMirror";
import { StatusBar, TabBar } from "./WorkspaceChrome";
import type { WorkspaceTab } from "../lib/tabs";
import type { RecentEntry } from "../lib/format";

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

function explorerUrl(chain: ChainInfo | undefined, kind: "address" | "tx", value: string): string | null {
  if (!chain?.explorer) return null;
  const base = chain.explorer.replace(/\/$/, "");
  return `${base}/${kind}/${value}`;
}

const DECOMPILED_FILE = "Decompiled.sol";
const ASM_FILE = "bytecode.asm";

export function ContractView({
  chainParam,
  addressParam,
  chains,
  dark,
  tabs,
  activeTabKey,
  onSelectTab,
  onCloseTab,
  onUpdateTab,
  recent,
  onOpenRecent,
  onOpenContract,
  onAuthLost,
}: {
  chainParam: string;
  addressParam: string;
  chains: ChainInfo[];
  dark: boolean;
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
  const [data, setData] = useState<ContractResponse | null>(null);
  const [rootBundle, setRootBundle] = useState<BundleResponse | null>(null);
  const [implBundle, setImplBundle] = useState<BundleResponse | null>(null);
  const [rootCode, setRootCode] = useState<CodeResponse | null>(null);
  const [artifacts, setArtifacts] = useState<DecompileArtifacts | null>(null);
  const [decompileStage, setDecompileStage] = useState<string | null>(null);
  const [decompileError, setDecompileError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [searchSignal, setSearchSignal] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [cursor, setCursor] = useState<CursorPos>({ line: 1, col: 1 });
  const [sideW, setSideW] = useState(300);
  const abortRef = useRef<AbortController | null>(null);
  const splitDragRef = useRef(false);
  const statusTimerRef = useRef<number | null>(null);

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
      setNotice(null);
      setRootBundle(null);
      setImplBundle(null);
      setRootCode(null);
      setArtifacts(null);
      setDecompileStage(null);
      setDecompileError(null);
      setData(null);
      try {
        const contract = await api.contract(chainNum, addressParam, refresh, signal);
        setData(contract);
        onUpdateTab(activeTabKey, {
          label: contract.root.source?.meta.name || shortAddress(contract.root.address),
        });

        const rootHasSource = !!contract.root.source;
        let contractLabel = contract.root.source?.meta.name || shortAddress(contract.root.address);
        if (rootHasSource) {
          const bundle = await api.bundle(chainNum, contract.root.address, signal);
          setRootBundle(bundle);
          const main = bundle.files.find((f) => f.main) || bundle.files[0];
          if (main) setSelectedKey(`root:${main.path}`);
        } else if (contract.root.code && contract.root.code.size > 0) {
          // 未验证合约：取字节码 → 浏览器端 evmole 分析 + 数据流反编译（同 scan 站点）
          setSelectedKey(DECOMPILED_FILE);
          setDecompileStage("正在读取字节码…");
          const code = await api.code(chainNum, contract.root.address, signal);
          if (signal.aborted) return;
          setRootCode(code);
          setDecompileStage("正在反编译…");
          try {
            const cached = getCachedArtifacts(chainName, contract.root.address, code.codehash || "");
            const result =
              cached && !refresh
                ? cached
                : await decompileContract(
                    chainName,
                    chainTitle,
                    contract.root.address,
                    code.code,
                    {
                      chain: chainTitle,
                      address: code.address,
                      size: code.size,
                      codehash: code.codehash || "",
                    },
                    { signal, onProgress: (s) => setDecompileStage(s) }
                  );
            if (signal.aborted) return;
            setArtifacts(result);
            setDecompileError(null);
          } catch (e) {
            if ((e as Error).name === "AbortError") return;
            setDecompileError((e as Error).message);
          } finally {
            setDecompileStage(null);
          }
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
                contractLabel = impl.source.meta.name;
              }
            } catch (e) {
              setNotice(`实现合约源码加载失败：${(e as Error).message}`);
            }
          }
        }

        pushRecent({
          kind: "contract",
          chain: Number(chainInfo?.id || chainParam),
          value: contract.root.address,
          label: contractLabel,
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chainNum, addressParam, chainInfo, chainName, chainTitle, activeTabKey, onAuthLost]
  );

  const retryDecompile = useCallback(async () => {
    if (!rootCode || !data) return;
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setDecompileError(null);
    setDecompileStage("正在重新反编译…");
    try {
      const result = await decompileContract(
        chainName,
        chainTitle,
        data.root.address,
        rootCode.code,
        {
          chain: chainTitle,
          address: rootCode.address,
          size: rootCode.size,
          codehash: rootCode.codehash || "",
        },
        { signal: controller.signal, onProgress: (s) => setDecompileStage(s), force: true }
      );
      setArtifacts(result);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setDecompileError((e as Error).message);
    } finally {
      setDecompileStage(null);
    }
  }, [chainName, chainTitle, data, rootCode]);

  useEffect(() => {
    void load(false);
    return () => abortRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainParam, addressParam]);

  // 侧栏宽度拖拽
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!splitDragRef.current) return;
      const x = Math.min(560, Math.max(220, e.clientX));
      setSideW(x);
    };
    const onUp = () => {
      if (!splitDragRef.current) return;
      splitDragRef.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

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
    if (selectedKey === DECOMPILED_FILE || selectedKey === ASM_FILE) {
      return { kind: selectedKey } as const;
    }
    const [scope, ...rest] = selectedKey.split(":");
    const path = rest.join(":");
    const file = files.find((f) => f.scope === scope && f.path === path) || null;
    return file ? { kind: "file" as const, file } : null;
  }, [selectedKey, files]);

  // 同步当前标签显示的文件名
  useEffect(() => {
    if (!activeTabKey) return;
    const name =
      selected?.kind === "file"
        ? selected.file.path.split("/").pop() || selected.file.path
        : selected?.kind || "";
    if (name) onUpdateTab(activeTabKey, { file: name });
  }, [activeTabKey, selected, onUpdateTab]);

  const sections = useMemo<TreeSection[]>(() => {
    if (!data) return [];
    const rootReport = data.root;
    const out: TreeSection[] = [];

    if (hasRootSource) {
      out.push({
        key: "root",
        title: rootReport.source?.meta.name || "Contract",
        subtitle: `${rootFiles.length} file${rootFiles.length === 1 ? "" : "s"}`,
        hint: rootReport.source?.meta.compiler?.version || undefined,
        files: rootFiles.map((f) => ({
          path: f.path,
          badge: f.main ? "main" : undefined,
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
        title: rootReport.source?.meta.name || "Unverified",
        subtitle: `unverified contract · ${formatBytes(rootReport.code.size)}`,
        hint: "",
        files: [
          { path: DECOMPILED_FILE, subtitle: "decompiled" },
          { path: ASM_FILE, subtitle: "disassembled" },
        ],
        activePath: selected?.kind === "file" ? null : selected?.kind || null,
        onSelect: (p) => {
          setSelectedKey(p === ASM_FILE ? ASM_FILE : DECOMPILED_FILE);
          setSidebarOpen(false);
        },
      });
    }

    if (implBundle) {
      const resolution = data.resolution;
      out.push({
        key: "impl",
        title: "Implementation",
        subtitle: resolution?.implementation
          ? shortAddress(resolution.implementation)
          : `${implFiles.length} files`,
        hint: resolution?.kind || undefined,
        files: implFiles.map((f) => ({
          path: f.path,
          badge: f.main ? "main" : undefined,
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
          hint: "click to open a facet",
          files: res.facets.map((f) => ({
            path: f.address,
            subtitle: f.selectors?.length ? `${f.selectors.length} selectors` : undefined,
          })),
          activePath: null,
          onSelect: (p) => onOpenContract(chainName, p),
          emptyText: "No facets",
        });
      } else if (res.implementation) {
        out.push({
          key: "impl-link",
          title: "Implementation",
          subtitle: shortAddress(res.implementation),
          hint: res.kind,
          files: [{ path: res.implementation, subtitle: "open implementation" }],
          activePath: null,
          onSelect: (p) => onOpenContract(chainName, p),
        });
      }
    }
    return out;
  }, [data, hasRootSource, rootFiles, implFiles, implBundle, selected, chainName, onOpenContract]);

  // 组件卸载时清理状态栏提示定时器
  useEffect(() => {
    return () => {
      if (statusTimerRef.current != null) window.clearTimeout(statusTimerRef.current);
    };
  }, []);

  const copyText = useCallback((text: string, label: string) => {
    const flash = (msg: string) => {
      setStatusNote(msg);
      if (statusTimerRef.current != null) window.clearTimeout(statusTimerRef.current);
      statusTimerRef.current = window.setTimeout(() => {
        statusTimerRef.current = null;
        setStatusNote((cur) => (cur === msg ? null : cur));
      }, 2000);
    };
    try {
      if (!navigator.clipboard) {
        flash("复制失败（当前环境不支持剪贴板），请手动选择文本复制");
        return;
      }
      navigator.clipboard
        .writeText(text)
        .then(() => flash(`${label} 已复制（${text.length.toLocaleString("en-US")} 字符）`))
        .catch(() => flash("复制失败（浏览器拒绝剪贴板权限），请手动选择文本复制"));
    } catch {
      flash("复制失败，请手动选择文本复制");
    }
  }, []);

  const activeContent = useMemo(() => {
    if (selected?.kind === "file") {
      return {
        kind: "file" as const,
        text: selected.file.content,
        language: selected.file.language,
        path: selected.file.path,
        label: selected.file.path.split("/").pop() || selected.file.path,
      };
    }
    if (selected?.kind === DECOMPILED_FILE && artifacts) {
      return {
        kind: "artifact" as const,
        text: artifacts.solidity,
        language: "solidity",
        path: DECOMPILED_FILE,
        label: DECOMPILED_FILE,
      };
    }
    if (selected?.kind === ASM_FILE && artifacts) {
      return {
        kind: "artifact" as const,
        text: artifacts.asm,
        language: "plain",
        path: ASM_FILE,
        label: ASM_FILE,
      };
    }
    return null;
  }, [selected, artifacts]);

  if (loading) {
    return (
      <div className="main">
        <div className="detail empty-state">
          <div className="state-panel">
            <div className="spinner" aria-hidden="true" />
            <p>正在读取 {shortAddress(addressParam, 10, 8)} …</p>
            <p className="small dim">首次抓取会依次查询 Sourcify / Etherscan / Blockscout / Routescan</p>
          </div>
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="main">
        <div className="detail empty-state">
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
        </div>
      </div>
    );
  }

  const root = data.root;
  const meta = root.source?.meta;
  const res = data.resolution;
  const isProxy = !!res && res.kind !== "none";
  const sidebarVisible = sections.length > 0;

  const rightStatus: Array<{ text: string; title?: string }> = [];
  rightStatus.push({ text: `${chainTitle}:${shortAddress(root.address)}`, title: root.address });
  if (hasRootSource) {
    rightStatus.push({
      text: `${meta?.provider || ""} ${meta?.match || ""} · ${meta?.language || ""} ${
        (meta?.compiler?.version || "").split("+")[0]
      }`.trim(),
    });
  } else if (selected?.kind === ASM_FILE) {
    rightStatus.push({
      text: `unverified · disassembled${artifacts?.compiler ? ` · ${artifacts.compiler}` : ""}`,
    });
  } else {
    rightStatus.push({
      text: `unverified · decompiled${artifacts?.compiler ? ` · ${artifacts.compiler}` : ""}`,
    });
  }
  rightStatus.push({ text: `Ln ${cursor.line}, Col ${cursor.col}` });

  const leftStatus = statusNote || activeContent?.path || "";
  const needsArtifact = selected?.kind === DECOMPILED_FILE || selected?.kind === ASM_FILE;

  return (
    <div className={`main ${sidebarVisible ? "" : "side-empty"} ${sidebarOpen ? "side-open" : ""}`}>
      {sidebarVisible && (
        <>
          <aside className="sidebar sidebar-desk" style={{ width: sideW }}>
            <FileTree sections={sections} />
            <SidebarRecent recent={recent} onOpenRecent={onOpenRecent} />
          </aside>
          <div
            className="split"
            title="Drag to resize"
            onMouseDown={() => {
              splitDragRef.current = true;
              document.body.style.cursor = "col-resize";
              document.body.style.userSelect = "none";
            }}
          />
        </>
      )}
      {sidebarOpen && <div className="scrim" onClick={() => setSidebarOpen(false)} />}

      <section className="detail">
        <TabBar
          tabs={tabs}
          activeKey={activeTabKey}
          onSelect={onSelectTab}
          onClose={onCloseTab}
          onFiles={sidebarVisible ? () => setSidebarOpen(true) : undefined}
        />
        {(notice || root.error || root.status === "no_code" || isProxy) && (
          <div className="banner">
            {notice && <span>{notice}</span>}
            {!notice && root.error && root.status !== "not_verified" && (
              <span>
                {root.error.kind}: {root.error.message}
              </span>
            )}
            {!notice && root.status === "no_code" && (
              <span>
                该地址在 {chainTitle} 上没有合约代码（EOA 或尚未部署）。
                {root.code?.delegation && (
                  <button
                    type="button"
                    className="btn small"
                    style={{ marginLeft: 8 }}
                    onClick={() => onOpenContract(chainName, root.code!.delegation!)}
                  >
                    打开 EIP-7702 委托地址 {shortAddress(root.code.delegation)}
                  </button>
                )}
              </span>
            )}
            {!notice && root.status !== "no_code" && isProxy && (
              <span>
                {res!.kind}
                {res!.variant ? ` (${res!.variant})` : ""}
                {res!.facets?.length ? ` · ${res!.facets.length} facets` : ""}
              </span>
            )}
          </div>
        )}

        <div className="editor-wrap">
          {needsArtifact && !artifacts ? (
            <div className="state-panel">
              {decompileError ? (
                <>
                  <p className="error-text">{decompileError}</p>
                  <div className="state-actions">
                    <button type="button" className="btn small" onClick={() => void retryDecompile()}>
                      重试反编译
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="spinner" aria-hidden="true" />
                  <p className="dim">{decompileStage || "正在反编译…"}</p>
                </>
              )}
            </div>
          ) : activeContent ? (
            <>
              <div className="code-actions">
                <button
                  type="button"
                  className="btn small"
                  title="复制当前文件全部内容（也可点击代码区后按 ⌘A / Ctrl+A 全选、⌘C / Ctrl+C 复制）"
                  onClick={() => copyText(activeContent.text, activeContent.label)}
                >
                  复制全部
                </button>
                <button
                  type="button"
                  className="btn small"
                  title="搜索（⌘F / Ctrl+F）"
                  onClick={() => setSearchSignal((n) => n + 1)}
                >
                  搜索
                </button>
              </div>
              <Suspense fallback={<div className="state-panel compact">加载代码查看器…</div>}>
                <CodeViewer
                  value={activeContent.text}
                  language={activeContent.language}
                  dark={dark}
                  searchSignal={searchSignal}
                  onCursor={setCursor}
                />
              </Suspense>
            </>
          ) : (
            <div className="state-panel compact">
              <p className="dim">从左侧选择一个文件查看代码。</p>
            </div>
          )}
        </div>

        <StatusBar left={leftStatus} leftTitle={leftStatus} notice={!!statusNote} right={rightStatus} />
      </section>
    </div>
  );
}
