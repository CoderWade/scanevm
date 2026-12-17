import { useMemo, useState } from "react";
import type { RecentEntry } from "../lib/format";
import { shortAddress } from "../lib/format";

export interface TreeFile {
  path: string;
  badge?: string;
  subtitle?: string;
}

export interface TreeSection {
  key: string;
  title: string;
  subtitle?: string;
  hint?: string;
  files: TreeFile[];
  activePath?: string | null;
  onSelect: (path: string) => void;
  emptyText?: string;
}

function ChevronIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

function ContractIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 4.8L8 2l5.5 2.8v6.4L8 14l-5.5-2.8z" />
      <path d="M2.5 4.8L8 7.6l5.5-2.8M8 7.6V14" />
    </svg>
  );
}

function FileIcon({ star }: { star?: boolean }) {
  if (star) {
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 1.3l1.9 4 4.4.6-3.2 3 .8 4.3L8 11.1l-3.9 2.1.8-4.3-3.2-3 4.4-.6z" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 1.8h6l3 3v9.4h-9z" />
      <path d="M9.5 1.8v3h3" />
    </svg>
  );
}

export function FileTree({
  sections,
  filterable = true,
}: {
  sections: TreeSection[];
  filterable?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  return (
    <div className="tree">
      {filterable && sections.some((s) => s.files.length > 3) && (
        <div className="tree-filter">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter files…"
            aria-label="按文件名筛选"
          />
        </div>
      )}
      <div className="tree-scroll">
        {sections.map((section) => (
          <TreeSectionView
            key={section.key}
            section={section}
            filter={filter.trim().toLowerCase()}
            collapsed={!!collapsed[section.key]}
            onToggle={() => setCollapsed((c) => ({ ...c, [section.key]: !c[section.key] }))}
          />
        ))}
      </div>
    </div>
  );
}

function TreeSectionView({
  section,
  filter,
  collapsed,
  onToggle,
}: {
  section: TreeSection;
  filter: string;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const files = useMemo(
    () =>
      section.files.filter(
        (f) =>
          !filter ||
          f.path.toLowerCase().includes(filter) ||
          (f.subtitle || "").toLowerCase().includes(filter)
      ),
    [section.files, filter]
  );

  const groups = useMemo(() => {
    const map = new Map<string, TreeFile[]>();
    for (const f of files) {
      const idx = f.path.lastIndexOf("/");
      const dir = idx >= 0 ? f.path.slice(0, idx) : "";
      const list = map.get(dir) || [];
      list.push(f);
      map.set(dir, list);
    }
    return [...map.entries()];
  }, [files]);

  return (
    <div className="tree-section">
      <div className="row group" onClick={onToggle} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(); } }}>
        <span className="disc" style={{ transform: collapsed ? "rotate(-90deg)" : undefined }}>
          <ChevronIcon />
        </span>
        <span className="ic c-chain">
          <ContractIcon />
        </span>
        <span className="title">{section.title}</span>
        <span className="subtitle">
          {[section.subtitle, section.hint].filter(Boolean).join(" · ")}
        </span>
      </div>
      {!collapsed &&
        (files.length === 0 ? (
          <div className="tree-empty small dim">{section.emptyText || "没有匹配的文件"}</div>
        ) : (
          groups.map(([dir, list]) => (
            <div key={dir || "__root"} className="tree-group">
              {dir && <div className="tree-dir">{dir}/</div>}
              {list.map((f) => {
                const name = f.path.split("/").pop() || f.path;
                const active = section.activePath === f.path;
                return (
                  <button
                    key={f.path}
                    type="button"
                    className={`row file ${active ? "sel" : ""}`}
                    onClick={() => section.onSelect(f.path)}
                    title={f.subtitle ? `${name}\n${f.subtitle}` : f.path}
                  >
                    <span className="disc" />
                    <span className={`ic ${name === "Decompiled.sol" ? "c-star" : "c-dim"}`}>
                      <FileIcon star={name === "Decompiled.sol"} />
                    </span>
                    <span className="title">{name}</span>
                    {f.subtitle && <span className="subtitle">{f.subtitle}</span>}
                  </button>
                );
              })}
            </div>
          ))
        ))}
    </div>
  );
}

export function SidebarRecent({
  recent,
  onOpenRecent,
}: {
  recent: RecentEntry[];
  onOpenRecent: (entry: RecentEntry) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className={`history ${open ? "open" : ""}`}>
      <button
        className="history-head"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronIcon />
        Recent
        <span className="history-count">{recent.length}</span>
      </button>
      {open && (
        <div className="history-list">
          {recent.length === 0 && <div className="tree-empty small dim">暂无最近记录</div>}
          {recent.map((r) => (
            <button
              key={`${r.kind}:${r.chain}:${r.value}`}
              type="button"
              className="h-item"
              onClick={() => onOpenRecent(r)}
              title={r.label || r.value}
            >
              <span className="h-names">{r.label || shortAddress(r.value, 8, 6)}</span>
              <span className="h-time">{r.kind === "tx" ? "tx" : "contract"}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
