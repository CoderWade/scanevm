// 未验证合约反编译结果的文本格式化（与 scan 站点同款输出）：
//   - Decompiled.sol：头部注释、storage 区（类型/读写函数/链上默认值）、函数声明或反编译成员
//   - bytecode.asm：反汇编（偏移 + 操作码 + 立即数），函数入口标记与 CBOR metadata
// 这些函数是纯函数，不依赖 DOM/Worker，方便单测和 Node 对照验证。

export interface EvmoleFunction {
  selector: string;
  bytecodeOffset: number;
  dispatch?: string;
  arguments?: string;
  stateMutability?: string;
}

export interface EvmoleStorageRecord {
  slot: string;
  offset: number;
  type: string;
  reads: string[];
  writes: string[];
}

export interface EvmoleMetadataEntry {
  key: string;
  value: { type: string; value: string | number | boolean };
}

export interface EvmoleMetadata {
  bytecodeOffset: number;
  cborLength?: number;
  entries: EvmoleMetadataEntry[];
}

export interface EvmoleProxySource {
  type: string;
  data?: unknown;
}

export interface EvmoleInfo {
  functions?: EvmoleFunction[];
  storage?: EvmoleStorageRecord[];
  transientStorage?: EvmoleStorageRecord[];
  metadata?: EvmoleMetadata | null;
  proxy?: EvmoleProxySource[];
}

export type SelectorNames = Record<string, string[]>;

export interface WorkerParts {
  members: string[];
  named?: Array<[string, string]>;
}

export interface DecompileWorkerResult {
  text?: string;
  stats?: Record<string, unknown>;
  unnamed?: string[];
  parts?: WorkerParts;
  reason?: string;
  error?: string;
  own?: boolean;
}

export interface DecompileAbout {
  chain: string;
  address: string;
  size: number;
  codehash: string;
}

export interface StorageValuesMap {
  block: number;
  host: string;
  of?: string | null;
  words: Map<string, string>;
}

export interface InfoBundle {
  info: EvmoleInfo;
  names: SelectorNames;
}

export interface DecompileContext {
  about: DecompileAbout;
  bundle: InfoBundle;
  namesError?: string | null;
  storage?: StorageValuesMap | null;
  worker?: DecompileWorkerResult | null;
}

// ---------------------------------------------------------------- helpers

export function selectorArgs(sig: string): string {
  return sig.slice(sig.indexOf("(") + 1, -1);
}

export function selectorName(sig: string): string {
  return sig.slice(0, sig.indexOf("("));
}

export function pickSignature(
  fn: EvmoleFunction,
  names: SelectorNames
): { sig: string | null; others: string[] } {
  const candidates = names[fn.selector] || [];
  const want = fn.arguments ?? "";
  const exact = candidates.filter((s) => selectorArgs(s) === want);
  const list = exact.length ? exact : candidates;
  return { sig: list[0] || null, others: list.slice(1) };
}

export function shortSlotNum(slot: string): string {
  const v = BigInt(`0x${slot.replace(/^0x/, "")}`);
  return v < 0x10000n ? String(v) : `0x${slot.replace(/^0x/, "")}`;
}

export function storageVarName(rec: EvmoleStorageRecord): string {
  const v = BigInt(`0x${rec.slot.replace(/^0x/, "")}`);
  const base = v < 0x10000n ? `slot_${v}` : `slot_${rec.slot.slice(0, 8)}`;
  return rec.offset ? `${base}_${rec.offset}` : base;
}

export function wrapCommentLines(prefix: string, label: string, items: string[]): string[] {
  const out: string[] = [];
  const cont = `${prefix}//     `;
  let line = `${prefix}// ${label}`;
  for (const item of items) {
    if (line.length + item.length > 100 && line.length > cont.length) {
      out.push(line.replace(/ $/, ""));
      line = cont;
    }
    line += `${item} `;
  }
  out.push(line.replace(/ $/, ""));
  return out;
}

const KNOWN_SLOTS: Record<string, string> = {
  "360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc": "EIP-1967 implementation",
  a3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50: "EIP-1967 beacon",
  b53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103: "EIP-1967 admin",
  c5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7: "EIP-1822 implementation",
  "7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3":
    "OpenZeppelin (old) implementation",
};

export const MUTABILITY_LABEL: Record<string, string> = {
  view: " view",
  pure: " pure",
  payable: " payable",
  nonpayable: "",
};

export function typeByteSize(t: string): number {
  if (t === "address") return 20;
  if (t === "bool") return 1;
  const m = /^(u?int|bytes)(\d*)$/.exec(t);
  if (!m) return 0;
  if (m[1] === "bytes") return m[2] ? Number(m[2]) : 0;
  return m[2] ? Number(m[2]) / 8 : 32;
}

/** 可安全在未指定 block 上读取初始值的简单类型槽位。 */
export function readableStorageRecord(rec: EvmoleStorageRecord): boolean {
  return (
    !rec.type.startsWith("mapping(") &&
    (typeByteSize(rec.type) > 0 ||
      rec.type === "string" ||
      rec.type === "bytes" ||
      rec.type.endsWith("[]"))
  );
}

/** 规范槽位键：0x + 64 位小写 hex（与后端 `/storage-values` 返回的 words 键一致）。 */
export function normalizeSlotKey(slot: string): string {
  return `0x${slot.replace(/^0x/i, "").toLowerCase().padStart(64, "0")}`;
}

/** 要批量读取的槽位（0x 前缀 64 位 hex，保持顺序、去重、上限与后端 STORAGE_VALUES_MAX 一致为 256）。 */
export function storageSlotsToRead(info: EvmoleInfo | null | undefined): string[] {
  const seen = new Set<string>();
  for (const rec of info?.storage || []) {
    if (!readableStorageRecord(rec)) continue;
    seen.add(normalizeSlotKey(rec.slot));
    if (seen.size >= 256) break;
  }
  return [...seen];
}

/** 把 32 字节 word 渲染成 `// = ...` 形式的存储初值注释（word 为不带 0x 的 64 位 hex）。 */
export function formatStorageValue(rec: EvmoleStorageRecord, word: string): string {
  const e = word.replace(/^0x/, "").toLowerCase();
  if (rec.type.endsWith("[]")) return `length ${BigInt(`0x${e}`)}`;
  if (rec.type === "string" || rec.type === "bytes") {
    const last = parseInt(e.slice(62), 16);
    if (last % 2) return `length ${(BigInt(`0x${e}`) - 1n) / 2n}`;
    const l = last / 2;
    if (l > 31) return `0x${e}`;
    const a = e.slice(0, l * 2);
    if (rec.type === "string") {
      try {
        const bytes = Uint8Array.from(a.match(/../g) || [], (h) => parseInt(h, 16));
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (!/[\u0000-\u001f\u007f]/.test(text)) return `= ${JSON.stringify(text)}`;
      } catch {
        /* fall through to hex */
      }
      return `= 0x${a}`;
    }
    return `= 0x${a}`;
  }
  const t = typeByteSize(rec.type);
  const n = 64 - 2 * (rec.offset || 0);
  if (!t || n - 2 * t < 0) return `= 0x${e}`;
  const r = e.slice(n - 2 * t, n);
  const s = BigInt(`0x${r}`);
  if (rec.type === "address") return r === "0".repeat(40) ? "= address(0)" : `= 0x${r}`;
  if (rec.type === "bool") return s === 0n ? "= false" : s === 1n ? "= true" : `= 0x${r}`;
  if (rec.type.startsWith("bytes")) return `= 0x${r}`;
  if (rec.type.startsWith("int")) {
    const bits = BigInt(t * 8);
    return `= ${s >= 1n << (bits - 1n) ? s - (1n << bits) : s}`;
  }
  return s >= 1n << 96n ? `= ${s} (0x${r.replace(/^0+/, "")})` : `= ${s}`;
}

// ---------------------------------------------------------------- metadata

export function parseSolcVersion(metadata: EvmoleMetadata | null | undefined): string | null {
  for (const entry of metadata?.entries || []) {
    const v = entry.value;
    if (entry.key === "solc" && v?.type === "bytes" && /^[0-9a-f]{6}$/.test(String(v.value))) {
      const raw = String(v.value);
      return `solc ${[0, 2, 4].map((n) => parseInt(raw.slice(n, n + 2), 16)).join(".")}`;
    }
    if (entry.key === "solc" && v?.type === "string") return `solc ${v.value}`;
    if (
      entry.key === "vyper" &&
      v?.type === "undecoded" &&
      /^83[01][0-9a-f][01][0-9a-f][01][0-9a-f]$/.test(String(v.value))
    ) {
      const raw = String(v.value);
      return `vyper ${[2, 4, 6].map((n) => parseInt(raw.slice(n, n + 2), 16)).join(".")}`;
    }
  }
  return null;
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(hex: string): string {
  let n = BigInt(`0x${hex}`);
  let out = "";
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (let i = 0; i < hex.length && hex.slice(i, i + 2) === "00"; i += 2) out = `1${out}`;
  return out;
}

export function metadataUri(metadata: EvmoleMetadata | null | undefined): string | null {
  for (const entry of metadata?.entries || []) {
    if (entry.value?.type !== "bytes") continue;
    const hex = String(entry.value.value);
    if (entry.key === "ipfs") return `ipfs://${base58(hex)}`;
    if (entry.key === "bzzr0" || entry.key === "bzzr1") return `bzz-raw://${hex}`;
  }
  return null;
}

export function proxyDescriptions(proxy: EvmoleProxySource[] | null | undefined): string[] {
  const out: string[] = [];
  for (const p of proxy || []) {
    if (p.type === "Address") out.push(`delegates calls to 0x${String(p.data)}`);
    else if (p.type === "Storage") {
      const d = p.data as { slot?: string } | undefined;
      const slot = String(d?.slot ?? "").replace(/^0x/, "");
      const label = KNOWN_SLOTS[slot];
      out.push(
        `delegates calls to the address in slot ${shortSlotNum(slot)}${label ? ` (${label})` : ""}`
      );
    } else if (p.type === "Call") {
      const d = p.data as { selector?: string } | undefined;
      out.push(
        `delegates calls to the address another contract returns${
          d?.selector ? ` (0x${d.selector})` : ""
        } (a beacon or registry)`
      );
    } else if (p.type === "PerSelector") {
      out.push("delegates each function to a contract chosen by its selector (a diamond or router)");
    } else if (p.type === "Eip7702") {
      out.push(`is an EIP-7702 account delegating to 0x${String(p.data)}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- Decompiled.sol

export function buildDecompiled(ctx: DecompileContext): string {
  const { about, bundle, namesError, storage, worker } = ctx;
  const { info, names } = bundle;
  const lines: string[] = [];
  const tookOver = (e?: string | null) => (/took over/.test(e || "") ? " (took too long)" : "");

  lines.push(
    `// ${about.chain} ${about.address}: decompiled from its bytecode. Not guaranteed to be 100% accurate; for learning and reference only.`
  );
  const metaParts = [`${about.size.toLocaleString("en-US")} bytes`, `codehash ${about.codehash}`];
  const solc = parseSolcVersion(info.metadata);
  if (solc) metaParts.push(`${solc} (from the code's metadata)`);
  lines.push(`// ${metaParts.join(" · ")}`);
  const uri = metadataUri(info.metadata);
  if (uri) lines.push(`// metadata ${uri}`);
  for (const d of proxyDescriptions(info.proxy)) lines.push(`// The contract ${d}.`);
  if (namesError) lines.push("//", "// No names: the lookup failed.");
  lines.push("");

  const parts = worker?.parts || null;
  const named = new Map<string, string>(parts?.named || []);
  const fns = (info.functions || []).map((f) => ({ f, ...pickSignature(f, names) }));
  const fnNames = new Map(fns.map(({ f, sig }) => [f.selector, sig ? selectorName(sig) : `0x${f.selector}`]));
  const nameList = (selectors: string[]) => [...new Set(selectors.map((s) => fnNames.get(s) || `0x${s}`))];

  fns.sort((a, b) => {
    const na = a.sig ? 0 : 1;
    const nb = b.sig ? 0 : 1;
    if (na !== nb) return na - nb;
    if (a.sig && b.sig) return a.sig.localeCompare(b.sig);
    return a.f.selector.localeCompare(b.f.selector);
  });

  lines.push(parts ? "contract Decompiled {" : "abstract contract Decompiled {");

  const storageSection = (
    title: string,
    records: EvmoleStorageRecord[] | undefined,
    modifier: string,
    read: StorageValuesMap | null | undefined
  ) => {
    if (!records?.length) return;
    const sorted = [...records].sort((a, b) => {
      const x = BigInt(`0x${a.slot}`);
      const y = BigInt(`0x${b.slot}`);
      if (x < y) return -1;
      if (x > y) return 1;
      return a.offset - b.offset;
    });
    const valuesNote = read?.words
      ? ` · values at block ${read.block.toLocaleString("en-US")}${read.of ? ` of ${read.of}` : ""} · ${read.host}`
      : "";
    lines.push(
      `    // ---------------------------------------------------------------- ${title}: ${sorted.length}${valuesNote}`,
      ""
    );
    for (const rec of sorted) {
      const slotKey = normalizeSlotKey(rec.slot);
      const known = KNOWN_SLOTS[slotKey];
      const slotLine = `slot ${shortSlotNum(rec.slot)}${rec.offset ? `, byte ${rec.offset}` : ""}${
        known ? ` (${known})` : ""
      }`;
      lines.push(`    // ${slotLine}`);
      if (rec.reads?.length) {
        lines.push(...wrapCommentLines("    ", "read by ", nameList(rec.reads).map((s, i, a) => (i < a.length - 1 ? `${s},` : s))));
      }
      if (rec.writes?.length) {
        lines.push(...wrapCommentLines("    ", "written by ", nameList(rec.writes).map((s, i, a) => (i < a.length - 1 ? `${s},` : s))));
      }
      const word = read?.words?.get(slotKey);
      const valueComment = word ? ` // ${formatStorageValue(rec, word)}` : "";
      lines.push(`    ${rec.type} ${modifier} ${named.get(storageVarName(rec)) || storageVarName(rec)};${valueComment}`, "");
    }
  };

  storageSection("storage", info.storage, "internal", storage);
  storageSection("transient storage", info.transientStorage, "internal transient", null);

  lines.push(`    // ---------------------------------------------------------------- functions: ${fns.length}`, "");

  if (parts) {
    lines.push(...parts.members, "}");
    return `${lines.join("\n")}\n`;
  }

  if (worker?.reason) {
    lines.push(`    // Not decompiled (${worker.reason}): functions declared only.`, "");
  } else if (worker?.error) {
    lines.push(`    // Not decompiled${tookOver(worker.error)}: functions declared only.`, "");
  }
  for (const { f, sig, others } of fns) {
    lines.push(`    // 0x${f.selector}${f.dispatch === "fallback" ? " · reached through the fallback" : ""}`);
    if (others.length) {
      lines.push(...wrapCommentLines("    ", "or ", others.map((s, i, a) => (i < a.length - 1 ? `${s},` : s))));
    }
    const args = sig ? selectorArgs(sig) : f.arguments ?? "";
    const name = sig ? selectorName(sig) : `fn_${f.selector}`;
    lines.push(
      `    function ${name}(${args.split(",").filter(Boolean).join(", ")}) external${
        MUTABILITY_LABEL[f.stateMutability || ""] ?? ""
      };`,
      ""
    );
  }
  if (!fns.length) lines.push("    // No functions found.", "");
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- bytecode.asm

const OPCODES: Record<number, string> = (() => {
  const t: Record<number, string> = {};
  const add = (base: number, names: string) =>
    names.split(" ").forEach((n, i) => {
      t[base + i] = n;
    });
  add(0, "STOP ADD MUL SUB DIV SDIV MOD SMOD ADDMOD MULMOD EXP SIGNEXTEND");
  add(
    16,
    "LT GT SLT SGT EQ ISZERO AND OR XOR NOT BYTE SHL SHR SAR CLZ"
  );
  t[32] = "KECCAK256";
  add(
    48,
    "ADDRESS BALANCE ORIGIN CALLER CALLVALUE CALLDATALOAD CALLDATASIZE CALLDATACOPY CODESIZE CODECOPY GASPRICE EXTCODESIZE EXTCODECOPY RETURNDATASIZE RETURNDATACOPY EXTCODEHASH"
  );
  add(
    64,
    "BLOCKHASH COINBASE TIMESTAMP NUMBER PREVRANDAO GASLIMIT CHAINID SELFBALANCE BASEFEE BLOBHASH BLOBBASEFEE"
  );
  add(80, "POP MLOAD MSTORE MSTORE8 SLOAD SSTORE JUMP JUMPI PC MSIZE GAS JUMPDEST TLOAD TSTORE MCOPY PUSH0");
  for (let i = 1; i <= 32; i++) t[95 + i] = `PUSH${i}`;
  for (let i = 1; i <= 16; i++) {
    t[127 + i] = `DUP${i}`;
    t[143 + i] = `SWAP${i}`;
  }
  for (let i = 0; i <= 4; i++) t[160 + i] = `LOG${i}`;
  Object.assign(t, {
    240: "CREATE",
    241: "CALL",
    242: "CALLCODE",
    243: "RETURN",
    244: "DELEGATECALL",
    245: "CREATE2",
    250: "STATICCALL",
    253: "REVERT",
    254: "INVALID",
    255: "SELFDESTRUCT",
  });
  return t;
})();

export function buildBytecodeAsm(
  about: DecompileAbout,
  code: string,
  bundle: InfoBundle | null
): string {
  const hex = code.startsWith("0x") ? code.slice(2) : code;
  const len = hex.length / 2;
  const byteAt = (d: number) => parseInt(hex.slice(d * 2, d * 2 + 2), 16);
  const names = bundle?.names || {};
  const markers = new Map<number, string[]>();
  for (const f of bundle?.info?.functions || []) {
    const { sig } = pickSignature(f, names);
    const line = `; ---- 0x${f.selector} ${sig || "(no name known)"}${
      f.stateMutability && f.stateMutability !== "nonpayable" ? ` · ${f.stateMutability}` : ""
    }`;
    markers.set(f.bytecodeOffset, [...(markers.get(f.bytecodeOffset) || []), line]);
  }
  const meta = bundle?.info?.metadata;
  const codeEnd = meta ? meta.bytecodeOffset : len;
  const width = Math.max(4, (len - 1).toString(16).length);
  const off = (d: number) => d.toString(16).padStart(width, "0");
  const lines: string[] = [
    `; ${about.chain} ${about.address}: the runtime bytecode, ${len.toLocaleString("en-US")} bytes.`,
    `; Offsets are hex. "; ----" marks where a function's body starts (Decompiled.sol lists them).`,
  ];
  if (meta) {
    lines.push(
      `; The last ${len - codeEnd} bytes are the compiler's metadata (CBOR), shown as data.`
    );
  }
  lines.push("");
  let u = 0;
  while (u < codeEnd) {
    for (const marker of markers.get(u) || []) lines.push("", marker);
    const op = byteAt(u);
    const name = OPCODES[op];
    if (op >= 96 && op <= 127) {
      const n = op - 95;
      const data = hex.slice((u + 1) * 2, Math.min(u + 1 + n, codeEnd) * 2);
      const cut = data.length < n * 2 ? ` (cut short: the ${codeEnd < len ? "metadata follows" : "code ends"})` : "";
      lines.push(`${off(u)}  ${name} 0x${data}${cut}`);
      u += 1 + n;
    } else {
      lines.push(`${off(u)}  ${name || `0x${hex.slice(u * 2, u * 2 + 2)} (not an opcode)`}`);
      u++;
    }
  }
  if (meta) {
    lines.push("", "; metadata");
    for (let d = codeEnd; d < len; d += 32) {
      lines.push(`${off(d)}  ${hex.slice(d * 2, Math.min(len, d + 32) * 2)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
