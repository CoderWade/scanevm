import type {
  BundleResponse,
  ChainInfo,
  CodeResponse,
  ContractResponse,
  LookupResponse,
  MeResponse,
  StorageValuesResponse,
  TxTrace,
} from "./types";

export class ApiError extends Error {
  status: number;
  kind?: string;
  constructor(status: number, message: string, kind?: string) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}

let unauthorizedHandler: (() => void) | null = null;

/** 注册全局 401 回调（会话过期/被撤销时统一提示重新登录）。 */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: "include",
      cache: "no-store",
      ...init,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError(0, `网络请求失败：${(e as Error).message}`);
  }
  if (res.status === 401) {
    unauthorizedHandler?.();
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    const body = (await res.json().catch(() => null)) as
      | { error?: { kind?: string; message?: string } }
      | null;
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body?.error?.message || `HTTP ${res.status}`,
        body?.error?.kind
      );
    }
    return body as T;
  }
  if (res.status === 401) {
    // 未登录：后端页面请求会 302，API 会 401
    throw new ApiError(401, "请先登录工作台");
  }
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  return (await res.json()) as T;
}

const sig = (signal?: AbortSignal): RequestInit => (signal ? { signal } : {});

export const api = {
  chains: (signal?: AbortSignal) =>
    request<{ chains: ChainInfo[] }>("/api/v1/chains", sig(signal)),
  me: (signal?: AbortSignal) => request<MeResponse>("/api/auth/me", sig(signal)),
  target: (q: string, chain: string, signal?: AbortSignal) =>
    request<{
      target: string;
      chain_id: number;
      chain: string;
      address?: string | null;
      tx?: string | null;
    }>(
      `/api/v1/target?q=${encodeURIComponent(q)}&chain=${encodeURIComponent(chain)}`,
      sig(signal)
    ),
  contract: (chain: number | string, address: string, refresh = false, signal?: AbortSignal) =>
    request<ContractResponse>(
      `/api/v1/contracts/${encodeURIComponent(String(chain))}/${encodeURIComponent(address)}${refresh ? "?refresh=1" : ""}`,
      sig(signal)
    ),
  bundle: (chain: number | string, address: string, signal?: AbortSignal) =>
    request<BundleResponse>(
      `/api/v1/contracts/${encodeURIComponent(String(chain))}/${encodeURIComponent(address)}/bundle`,
      sig(signal)
    ),
  code: (chain: number | string, address: string, signal?: AbortSignal) =>
    request<CodeResponse>(
      `/api/v1/contracts/${encodeURIComponent(String(chain))}/${encodeURIComponent(address)}/code`,
      sig(signal)
    ),
  /** 4byte 签名查询（走后端代理，避免前端直连外部域名）。 */
  lookup: (kind: "function" | "event", values: string[], signal?: AbortSignal) =>
    request<LookupResponse>("/api/v1/lookup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind, values }),
      ...sig(signal),
    }),
  /** 批量读存储槽默认值（eth_call state override slot reader，失败回退 getStorageAt）。 */
  storageValues: (
    chain: number | string,
    address: string,
    slots: string[],
    signal?: AbortSignal
  ) =>
    request<StorageValuesResponse>(
      `/api/v1/contracts/${encodeURIComponent(String(chain))}/${encodeURIComponent(address)}/storage-values`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slots }),
        ...sig(signal),
      }
    ),
  tx: (chain: number | string, hash: string, signal?: AbortSignal) =>
    request<TxTrace>(
      `/api/v1/tx/${encodeURIComponent(String(chain))}/${encodeURIComponent(hash)}`,
      sig(signal)
    ),
  logout: () =>
    request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }).catch(() => ({ ok: true })),
};
