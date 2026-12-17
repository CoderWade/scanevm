import { useMemo, useState } from "react";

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

export function FileTree({ sections }: { sections: TreeSection[] }) {
  const [filter, setFilter] = useState("");

  return (
    <div className="tree">
      <div className="tree-filter">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="按文件名筛选…"
          aria-label="按文件名筛选"
        />
      </div>
      <div className="tree-scroll">
        {sections.map((section) => (
          <TreeSectionView key={section.key} section={section} filter={filter.trim().toLowerCase()} />
        ))}
      </div>
    </div>
  );
}

function TreeSectionView({ section, filter }: { section: TreeSection; filter: string }) {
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

  // Paths grouped by directory for readability, preserving server order.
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
    <section className="tree-section">
      <header className="tree-section-head">
        <strong>{section.title}</strong>
        {section.subtitle && <span className="mono small dim">{section.subtitle}</span>}
        {section.hint && <span className="small dim">{section.hint}</span>}
      </header>
      {files.length === 0 ? (
        <p className="tree-empty small dim">{section.emptyText || "没有匹配的文件"}</p>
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
                  className={`tree-file ${active ? "active" : ""}`}
                  onClick={() => section.onSelect(f.path)}
                  title={f.path}
                >
                  <span className="tree-name">{name}</span>
                  {f.badge && <span className="tree-badge">{f.badge}</span>}
                </button>
              );
            })}
          </div>
        ))
      )}
    </section>
  );
}
