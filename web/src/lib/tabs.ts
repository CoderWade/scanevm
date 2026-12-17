export interface WorkspaceTab {
  key: string;
  kind: "contract" | "tx";
  chain: string;
  value: string;
  /** 当前打开的文件名（如 Decompiled.sol / 主源文件） */
  file?: string;
  /** 合约名或地址缩写 */
  label?: string;
}

export function tabKey(kind: "contract" | "tx", chain: string | number, value: string): string {
  return `${kind}:${chain}:${value.toLowerCase()}`;
}

const TABS_KEY = "scanevm.tabs";

export function loadTabs(): WorkspaceTab[] {
  try {
    const raw = localStorage.getItem(TABS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as Array<Partial<WorkspaceTab> | null>)
      .filter(
        (t): t is WorkspaceTab =>
          !!t &&
          (t.kind === "contract" || t.kind === "tx") &&
          typeof t.chain === "string" &&
          t.chain.length > 0 &&
          typeof t.value === "string" &&
          t.value.length > 0 &&
          typeof t.key === "string"
      )
      .map((t) => ({
        key: t.key,
        kind: t.kind,
        chain: t.chain,
        value: t.value,
        file: typeof t.file === "string" ? t.file : undefined,
        label: typeof t.label === "string" ? t.label : undefined,
      }))
      .slice(0, 12);
  } catch {
    return [];
  }
}

export function saveTabs(tabs: WorkspaceTab[]): void {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(tabs.slice(0, 12)));
  } catch {
    /* ignore */
  }
}
