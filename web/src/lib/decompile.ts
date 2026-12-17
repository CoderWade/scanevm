// 未验证合约的浏览器端反编译管线（与 scan 站点一致）：
//   1. bytecode-worker.js（evmole.wasm）给出函数表、存储布局、CFG、metadata、proxy；
//   2. 从字节码提取 4-byte 选择器 / 32-byte topic，经后端 /api/v1/lookup 查名称；
//   3. decompile-worker.js 做数据流反编译；对未命中的 selector/topic 再查一轮并重跑；
//   4. 后端 /storage-values 一次 eth_call（state override slot reader）读存储初值；
//   5. 前端按源站 gx()/Qx() 逻辑组装 Decompiled.sol 与 bytecode.asm。

import { api } from "./api";
import {
  buildBytecodeAsm,
  buildDecompiled,
  parseSolcVersion,
  storageSlotsToRead,
  type DecompileAbout,
  type DecompileWorkerResult,
  type EvmoleInfo,
  type InfoBundle,
  type SelectorNames,
  type StorageValuesMap,
} from "./decompile-format";

const WORKER_TIMEOUT = 20_000;

export type WorkerEndpoint = "/decompile-worker.js" | "/bytecode-worker.js";

interface Pending {
  resolve: (msg: unknown) => void;
  reject: (err: Error) => void;
  timer: number;
  cleanup?: () => void;
}

class WorkerClient {
  private worker: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private readonly url: string;
  private readonly label: string;

  constructor(url: WorkerEndpoint, label: string) {
    this.url = url;
    this.label = label;
  }

  private failAll(message: string) {
    for (const p of this.pending.values()) {
      window.clearTimeout(p.timer);
      p.cleanup?.();
      p.reject(new Error(message));
    }
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
  }

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(this.url);
    w.onmessage = (ev: MessageEvent) => {
      const data = ev.data as { id?: number; error?: string } | null;
      if (!data || typeof data.id !== "number") return;
      const p = this.pending.get(data.id);
      if (!p) return;
      this.pending.delete(data.id);
      window.clearTimeout(p.timer);
      p.cleanup?.();
      if (data.error) p.reject(new Error(data.error));
      else p.resolve(data);
    };
    w.onerror = (ev: ErrorEvent) => {
      ev.preventDefault();
      this.failAll(`${this.label} failed: ${ev.message || "no reason given"}`);
    };
    this.worker = w;
    return w;
  }

  /** 终止 worker 并拒绝所有在途请求（dispose 使用）。 */
  terminateAll() {
    this.failAll("worker disposed");
  }

  /** 取消单个在途请求：清 timer、监听；若没有其它在途请求则终止 worker（旧任务不再阻塞后续调用）。 */
  cancel(id: number, reason: string) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    window.clearTimeout(p.timer);
    p.cleanup?.();
    p.reject(new DOMException(reason, "AbortError"));
    if (this.pending.size === 0) {
      this.worker?.terminate();
      this.worker = null;
    }
  }

  call<T>(payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    const w = this.ensure();
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.failAll(`${this.label} took over ${WORKER_TIMEOUT / 1000}s`);
      }, WORKER_TIMEOUT);
      const onAbort = () => this.cancel(id, "Aborted");
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (m) => resolve(m as T),
        reject,
        timer,
        cleanup,
      });
      w.postMessage({ id, ...payload });
    });
  }
}

let bytecodeWorker: WorkerClient | null = null;
let decompileWorker: WorkerClient | null = null;

function getBytecodeWorker(): WorkerClient {
  bytecodeWorker ??= new WorkerClient("/bytecode-worker.js", "reading the code");
  return bytecodeWorker;
}

function getDecompileWorker(): WorkerClient {
  decompileWorker ??= new WorkerClient("/decompile-worker.js", "decompiling");
  return decompileWorker;
}

/** Terminate workers (call on unmount / hard reset). */
export function disposeWorkers(): void {
  bytecodeWorker?.terminateAll();
  decompileWorker?.terminateAll();
  bytecodeWorker = null;
  decompileWorker = null;
}

function runBytecodeWorker(code: string, signal?: AbortSignal): Promise<{ info: EvmoleInfo }> {
  return getBytecodeWorker().call<{ info: EvmoleInfo }>({ code }, signal);
}

/** 反编译 worker；`own: true` 表示超时后改用内置/简化 CFG 再试（与源站 own-graph 回退一致）。 */
function runDecompileWorker(
  payload: {
    code: string;
    names: { functions: SelectorNames; events: SelectorNames; errors: SelectorNames };
    title: string;
    own?: boolean;
  },
  signal?: AbortSignal
): Promise<DecompileWorkerResult> {
  return getDecompileWorker().call<DecompileWorkerResult>(payload, signal);
}

// ---------------------------------------------------------------- 4byte lookup

const LOOKUP_CHUNK = 50;

function extractSelectorsAndTopics(code: string): { fours: string[]; words: string[] } {
  const hex = code.replace(/^0x/i, "").toLowerCase();
  const words = new Set<string>();
  const fours = new Set<string>();
  for (let r = 0; r < hex.length / 2; r++) {
    const op = parseInt(hex.slice(2 * r, 2 * r + 2), 16);
    if (op < 96 || op > 127) continue;
    const n = op - 95;
    const data = hex.slice(2 * (r + 1), 2 * (r + 1 + n));
    if (n === 32) words.add(data);
    if (n === 4) fours.add(data);
    if (n > 4 && data.length === 2 * n && /^0*$/.test(data.slice(8))) {
      fours.add(data.slice(0, 8));
    }
    r += n;
  }
  return { fours: [...fours], words: [...words] };
}

interface LookupResult {
  names: SelectorNames;
  /** 是否有批次失败（用于判断结果是否降级、避免写入会话缓存）。 */
  failed: boolean;
}

async function lookupMany(
  kind: "function" | "event",
  values: string[],
  signal?: AbortSignal
): Promise<LookupResult> {
  const out: SelectorNames = {};
  const unique = [...new Set(values.map((v) => v.replace(/^0x/i, "").toLowerCase()))];
  if (unique.length === 0) return { names: out, failed: false };
  // 单次请求最多 50 个；并行分批，单批失败不影响其它批。
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += LOOKUP_CHUNK) {
    batches.push(unique.slice(i, i + LOOKUP_CHUNK));
  }
  const settled = await Promise.allSettled(
    batches.map((b) => api.lookup(kind, b, signal))
  );
  let failed = false;
  for (const res of settled) {
    if (res.status !== "fulfilled") {
      if ((res.reason as Error)?.name === "AbortError") throw res.reason;
      failed = true;
      continue;
    }
    for (const [k, list] of Object.entries(res.value.names)) {
      const key = k.replace(/^0x/i, "").toLowerCase();
      out[key] = list;
    }
  }
  return { names: out, failed };
}

// ---------------------------------------------------------------- pipeline

export interface DecompileArtifacts {
  about: DecompileAbout;
  code: string;
  info: EvmoleInfo;
  worker: DecompileWorkerResult;
  names: { functions: SelectorNames; events: SelectorNames; errors: SelectorNames };
  storage: StorageValuesMap | null;
  compiler: string | null;
  solidity: string;
  asm: string;
  /** 函数数量（供界面状态栏使用）。 */
  functionCount: number;
}

// 同一合约（chain:address:codehash）的反编译结果在会话内缓存，切标签/返回时不重算。
const artifactCache = new Map<string, DecompileArtifacts>();

function artifactKey(chain: string, address: string, codehash: string): string {
  return `${chain}:${address.toLowerCase()}:${codehash.toLowerCase()}`;
}

export function getCachedArtifacts(
  chain: string,
  address: string,
  codehash: string
): DecompileArtifacts | null {
  return artifactCache.get(artifactKey(chain, address, codehash)) || null;
}

export async function decompileContract(
  chainName: string,
  chainTitle: string,
  address: string,
  code: string,
  about: DecompileAbout,
  options: {
    signal?: AbortSignal;
    /** 已缓存/拿到过的 evmole info（避免重复跑 bytecode-worker）。 */
    preloadedInfo?: EvmoleInfo | null;
    onProgress?: (stage: string) => void;
    /** 忽略会话缓存，强制重新反编译（刷新按钮）。 */
    force?: boolean;
  } = {}
): Promise<DecompileArtifacts> {
  const { signal, preloadedInfo, onProgress, force } = options;
  const cacheKey = artifactKey(chainName, address, about.codehash);
  if (!force) {
    const hit = artifactCache.get(cacheKey);
    if (hit) return hit;
  }
  const throwIfAborted = () => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  };

  let degraded = false;

  // 1) evmole info（bytecode-worker，支持 abort 取消）
  let info: EvmoleInfo;
  if (preloadedInfo) {
    info = preloadedInfo;
  } else {
    onProgress?.("读取函数与存储布局…");
    info = (await runBytecodeWorker(code, signal)).info;
  }
  throwIfAborted();

  // 2) 第一轮 4byte：字节码里出现的 selector/topic，补查 evmole 没给出的
  onProgress?.("查询函数与事件名称…");
  const { fours, words } = extractSelectorsAndTopics(code);
  const [fnLookup1, evLookup1] = await Promise.all([
    lookupMany("function", fours, signal),
    lookupMany("event", words, signal),
  ]);
  if (fnLookup1.failed || evLookup1.failed) degraded = true;
  const fns1 = fnLookup1.names;
  const evs1 = evLookup1.names;
  throwIfAborted();
  const names: { functions: SelectorNames; events: SelectorNames; errors: SelectorNames } = {
    functions: fns1,
    events: evs1,
    errors: {},
  };

  const title = `${chainTitle} ${address}`;

  // 3) 反编译（带超时自身重试：own: true 走简化 CFG）
  onProgress?.("反编译中…");
  let worker: DecompileWorkerResult;
  let own = false;
  try {
    worker = await runDecompileWorker({ code, names, title }, signal);
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    if (!/took over/.test((err as Error).message)) throw err;
    own = true;
    worker = await runDecompileWorker({ code, names, title, own: true }, signal);
  }
  throwIfAborted();

  // 4) 第二轮 4byte：worker 标出的、不在字节码 PUSH 扫描结果里的未命名 selector / topic
  const fourSet = new Set(fours);
  const wordSet = new Set(words);
  const unnamed = worker.unnamed || [];
  const extraFns = unnamed.filter((s) => s.length === 8 && !fourSet.has(s) && !fns1[s]);
  const extraTopics = unnamed.filter((s) => s.length === 64 && !wordSet.has(s) && !evs1[s]);
  if (extraFns.length || extraTopics.length) {
    onProgress?.("补充未命名函数与事件…");
    const [fnLookup2, evLookup2] = await Promise.all([
      extraFns.length
        ? lookupMany("function", extraFns, signal)
        : Promise.resolve<LookupResult>({ names: {}, failed: false }),
      extraTopics.length
        ? lookupMany("event", extraTopics, signal)
        : Promise.resolve<LookupResult>({ names: {}, failed: false }),
    ]);
    if (fnLookup2.failed || evLookup2.failed) degraded = true;
    const fns2 = fnLookup2.names;
    const evs2 = evLookup2.names;
    const merged = {
      functions: { ...fns1, ...fns2 },
      events: { ...evs1, ...evs2 },
      errors: { ...names.errors },
    };
    if (Object.keys(fns2).length || Object.keys(evs2).length) {
      names.functions = merged.functions;
      names.events = merged.events;
      try {
        worker = await runDecompileWorker({ code, names, title, own }, signal);
        throwIfAborted();
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        // 第二轮重跑失败时沿用第一轮结果（属于降级，不写缓存）
        degraded = true;
      }
    }
  }

  // 5) 存储默认值（slot reader）；失败不阻塞渲染，但标记降级
  let storage: StorageValuesMap | null = null;
  const slots = storageSlotsToRead(info);
  if (slots.length > 0) {
    onProgress?.("读取存储默认值…");
    try {
      const res = await api.storageValues(chainName, address, slots, signal);
      storage = {
        block: res.block,
        host: res.host,
        words: new Map(Object.entries(res.words)),
      };
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      degraded = true;
    }
  }
  throwIfAborted();

  const bundle: InfoBundle = { info, names: names.functions };
  const ctx = { about, bundle, storage, worker };
  const solidity = buildDecompiled(ctx);
  const asm = buildBytecodeAsm(about, code, bundle);

  const artifacts: DecompileArtifacts = {
    about,
    code,
    info,
    worker,
    names,
    storage,
    compiler: parseSolcVersion(info.metadata),
    solidity,
    asm,
    functionCount: (info.functions || []).length,
  };
  // 只有完整结果才写入会话缓存；lookup/存储读取部分失败会重算，避免残缺结果固化
  if (!degraded) {
    artifactCache.set(cacheKey, artifacts);
    if (artifactCache.size > 24) {
      const first = artifactCache.keys().next().value;
      if (first) artifactCache.delete(first);
    }
  }
  return artifacts;
}

