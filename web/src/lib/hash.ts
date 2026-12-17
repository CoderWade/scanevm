export type Target =
  | { kind: "contract"; chain: string; address: string }
  | { kind: "tx"; chain: string; hash: string }
  | { kind: "home" };

export function parseHash(hash: string): Target {
  const raw = hash.replace(/^#/, "");
  if (!raw) return { kind: "home" };
  const [head, rest] = raw.split("=", 2);
  if (!rest) return { kind: "home" };
  const idx = rest.indexOf(":");
  if (idx <= 0) return { kind: "home" };
  const chain = rest.slice(0, idx).trim();
  const value = rest.slice(idx + 1).trim();
  if (!chain || !value) return { kind: "home" };
  if (head === "a" || head === "address") {
    return { kind: "contract", chain, address: value };
  }
  if (head === "tx") {
    return { kind: "tx", chain, hash: value };
  }
  return { kind: "home" };
}

export function contractHash(chain: string | number, address: string): string {
  return `#a=${chain}:${address}`;
}

export function txHash(chain: string | number, hash: string): string {
  return `#tx=${chain}:${hash}`;
}
