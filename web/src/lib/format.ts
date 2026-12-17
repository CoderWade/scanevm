export function shortAddress(address: string, head = 6, tail = 4): string {
  if (!address || address.length <= head + tail + 2) return address || "";
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function formatAgo(iso?: string | null): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const sec = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

export function checksumLabel(address: string): string {
  return address;
}

export interface RecentEntry {
  kind: "contract" | "tx";
  chain: number;
  value: string;
  label?: string;
  at: number;
}

const RECENT_KEY = "scanevm.recent";

export function loadRecent(): RecentEntry[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RecentEntry[]).slice(0, 12) : [];
  } catch {
    return [];
  }
}

export function pushRecent(entry: RecentEntry): RecentEntry[] {
  const list = loadRecent().filter(
    (e) => !(e.kind === entry.kind && e.chain === entry.chain && e.value.toLowerCase() === entry.value.toLowerCase())
  );
  const next = [entry, ...list].slice(0, 12);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}
