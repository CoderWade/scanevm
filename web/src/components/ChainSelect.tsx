import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChainInfo } from "../lib/types";

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface Position {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

export function ChainSelect({
  chains,
  value,
  onChange,
  disabled = false,
}: {
  chains: ChainInfo[];
  value: number;
  onChange: (id: number) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<Position | null>(null);
  const id = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const selected = chains.find((c) => c.id === value) || null;
  const mainnets = useMemo(() => chains.filter((c) => !c.testnet), [chains]);
  const testnets = useMemo(() => chains.filter((c) => c.testnet), [chains]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (c: ChainInfo) =>
      !q ||
      c.title.toLowerCase().includes(q) ||
      c.name.toLowerCase().includes(q) ||
      String(c.id) === q ||
      c.aliases.some((a) => a.toLowerCase().includes(q));
    return {
      mainnets: mainnets.filter(match),
      testnets: testnets.filter(match),
    };
  }, [mainnets, testnets, query]);

  const flat = useMemo(() => [...filtered.mainnets, ...filtered.testnets], [filtered]);

  function updatePos() {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const openUp = spaceBelow < 280 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(180, Math.min(420, (openUp ? spaceAbove : spaceBelow) - 12));
    const width = Math.max(rect.width, 220);
    const left = Math.min(rect.left, window.innerWidth - width - 8);
    setPos(
      openUp
        ? { left: Math.max(8, left), width, bottom: window.innerHeight - rect.top + 6, maxHeight }
        : { left: Math.max(8, left), width, top: rect.bottom + 6, maxHeight }
    );
  }

  useIsoLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePos();
    const onResize = () => updatePos();
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || listRef.current?.contains(t)) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const idx = flat.findIndex((c) => c.id === value);
    setActive(idx >= 0 ? idx : 0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (active >= flat.length) setActive(flat.length > 0 ? flat.length - 1 : 0);
  }, [flat, active]);

  function select(id: number) {
    onChange(id);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function onTriggerKeyDown(e: React.KeyboardEvent) {
    if (disabled) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setOpen(true);
    }
  }

  function onListKeyDown(e: React.KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    const inInput = target?.tagName === "INPUT";
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (flat.length === 0 ? 0 : (i + 1) % flat.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (flat.length === 0 ? 0 : (i - 1 + flat.length) % flat.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = flat[active];
      if (item) select(item.id);
    } else if (e.key === "Home") {
      // 搜索框有内容时保留输入框光标移动语义
      if (inInput && (target as HTMLInputElement).value.length > 0) return;
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      if (inInput && (target as HTMLInputElement).value.length > 0) return;
      e.preventDefault();
      setActive(Math.max(0, flat.length - 1));
    }
  }

  const groups: Array<{ label: string; items: ChainInfo[] }> = [
    { label: "主网", items: filtered.mainnets },
    { label: "测试网", items: filtered.testnets },
  ];
  let runningIndex = -1;

  return (
    <div className="chain-dd" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`chain-dd-trigger ${open ? "is-open" : ""}`}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={onTriggerKeyDown}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={open && flat[active] ? `${id}-opt-${flat[active].id}` : undefined}
        aria-label={`默认链：${selected?.title || "选择链"}`}
        title="默认链（裸地址使用）"
        disabled={disabled}
      >
        <span className="chain-dd-dot" aria-hidden="true" />
        <span className="chain-dd-label">{selected?.title || "选择链"}</span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={open ? "is-open" : ""}>
          <path d="M1 3.5 5 7.5 9 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={listRef}
            id={`${id}-list`}
            className="chain-dd-pop"
            role="listbox"
            aria-label="选择链"
            tabIndex={-1}
            style={{
              left: pos.left,
              width: pos.width,
              maxHeight: pos.maxHeight,
              top: pos.top,
              bottom: pos.bottom,
            }}
            onKeyDown={onListKeyDown}
          >
            <div className="chain-dd-search">
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActive(0);
                }}
                placeholder="搜索链名 / chain id / 别名…"
                aria-label="搜索链"
                spellCheck={false}
                autoComplete="off"
              />
            </div>
            <div className="chain-dd-scroll">
              {flat.length === 0 && <div className="chain-dd-empty">没有匹配的链</div>}
              {groups.map((g) =>
                g.items.length === 0 ? null : (
                  <div key={g.label} className="chain-dd-group" role="group" aria-label={g.label}>
                    <div className="chain-dd-group-title">{g.label}</div>
                    {g.items.map((c) => {
                      runningIndex += 1;
                      const idx = runningIndex;
                      return (
                        <button
                          key={c.id}
                          type="button"
                          id={`${id}-opt-${c.id}`}
                          role="option"
                          aria-selected={c.id === value}
                          className={`chain-dd-item ${idx === active ? "is-active" : ""} ${c.id === value ? "is-sel" : ""}`}
                          onMouseEnter={() => setActive(idx)}
                          onClick={() => select(c.id)}
                        >
                          <span className="chain-dd-item-main">
                            <span>{c.title}</span>
                            <small>
                              {c.name} · {c.id}
                            </small>
                          </span>
                          {c.id === value && (
                            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                              <path d="M2 6.5 4.8 9.3 10 3.6" fill="none" stroke="currentColor" strokeWidth="1.8" />
                            </svg>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
