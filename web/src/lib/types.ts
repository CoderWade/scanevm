export interface ChainInfo {
  id: number;
  name: string;
  title: string;
  aliases: string[];
  testnet: boolean;
  explorer: string;
  sources: string[];
}

export interface SourceFileMeta {
  path: string;
  file: string;
  bytes: number;
  main?: boolean;
}

export interface SourceMeta {
  schema: number;
  chain_id: number;
  address: string;
  codehash?: string;
  name: string;
  language: string;
  compiler: { version?: string; optimizer?: { enabled?: boolean; runs?: number }; evm_version?: string; via_ir?: boolean };
  compilation_target?: { path: string; name: string };
  provider: string;
  match: string;
  source_url?: string;
  fetched_at?: string;
  constructor_args?: string;
  proxy_hint?: { is_proxy?: boolean; kind?: string; implementations?: string[] };
  deployment?: { tx_hash?: string; block?: number; deployer?: string };
  license?: string;
  input_origin?: string;
  files: SourceFileMeta[];
}

export interface CodeRecord {
  chain_id: number;
  address: string;
  codehash: string | null;
  size: number;
  delegation?: string;
  checked_at?: string;
}

export interface SourceReport {
  target: string;
  chain_id: number;
  address: string;
  status: "cached" | "fetched" | "not_verified" | "no_code" | "error";
  code?: CodeRecord;
  source?: { meta: SourceMeta };
  attempts?: Array<{ provider: string; outcome: string; match?: string; message?: string; ms?: number }>;
  error?: { kind: string; message: string };
}

export interface ResolveReport {
  target: string;
  chain_id: number;
  address: string;
  kind: string;
  variant?: string;
  confidence: "high" | "low";
  implementation?: string;
  beacon?: string;
  admin?: string;
  facets?: { address: string; selectors?: string[] }[];
  provider?: string;
  checked_at?: string;
}

export interface ContractResponse {
  root: SourceReport;
  resolution: ResolveReport | null;
  implementations: SourceReport[];
}

export interface BundleResponse {
  status: string;
  code?: CodeRecord;
  meta: SourceMeta;
  files: Array<{ path: string; file: string; main: boolean; content: string }>;
}

export interface CodeResponse {
  chain_id: number;
  address: string;
  codehash: string | null;
  size: number;
  delegation?: string;
  code: string;
}

export interface EvmoleFunction {
  selector: string;
  bytecodeOffset: number;
  dispatch: string;
  arguments?: string;
  stateMutability?: string;
}

export interface EvmoleStorage {
  slot: string;
  offset: number;
  type: string;
  reads?: string[];
  writes?: string[];
}

export interface AnalysisResponse {
  chain_id: number;
  address: string;
  codehash?: string;
  reading?: {
    evmole?: string;
    info?: {
      functions?: EvmoleFunction[];
      storage?: EvmoleStorage[];
      transientStorage?: EvmoleStorage[];
      proxy?: unknown[];
      metadata?: unknown;
    };
  };
  kept_at?: string;
}

export interface TxTrace {
  hash: string;
  block?: number | null;
  from?: string | null;
  to?: string | null;
  status?: string | null;
  source: string;
  source_host?: string;
  incomplete?: boolean;
  frames?: number;
  contracts: Array<{ address: string; depth: number; kinds: string[] }>;
  notes?: string[];
}

export interface MeResponse {
  user: { id: string; email: string; displayName: string } | null;
  perms: string[];
  appCode: string;
  workspaceUrl?: string;
}

export interface DecompileResponse {
  chain_id: number;
  address: string;
  codehash?: string;
  solidity: string;
  functions: number;
  blocks: number;
  notes?: string[];
  kept_at?: string;
}
