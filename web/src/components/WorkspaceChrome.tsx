import type { WorkspaceTab } from "../lib/tabs";
import { shortAddress } from "../lib/format";

export function TabBar({
  tabs,
  activeKey,
  onSelect,
  onClose,
  onFiles,
}: {
  tabs: WorkspaceTab[];
  activeKey: string;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
  onFiles?: () => void;
}) {
  return (
    <div className="tabbar" role="tablist">
      {onFiles && (
        <button
          type="button"
          className="tab-files sidebar-toggle"
          title="Files"
          onClick={onFiles}
        >
          Files
        </button>
      )}
      {tabs.map((tab) => {
        const active = tab.key === activeKey;
        const name = tab.file || (tab.kind === "tx" ? `Tx ${shortAddress(tab.value)}` : tab.label || "contract");
        return (
          <div
            key={tab.key}
            className={`tab ${active ? "active" : ""}`}
            role="tab"
            aria-selected={active}
            title={tab.kind === "tx" ? tab.value : `${tab.chain}:${tab.value}`}
            onClick={() => onSelect(tab.key)}
            onAuxClick={(e) => {
              if (e.button === 1) onClose(tab.key);
            }}
          >
            <svg className="ic c-chain small" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
              <circle cx="8" cy="8" r="6.2" />
              <path d="M1.8 8h12.4M8 1.8c-2 2.2-2 10.2 0 12.4M8 1.8c2 2.2 2 10.2 0 12.4" />
            </svg>
            <span className="tab-name">{name}</span>
            <span className="tab-addr">{shortAddress(tab.value)}</span>
            <button
              type="button"
              className="tab-close"
              title="Close"
              aria-label="关闭标签"
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.key);
              }}
            >
              <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
              </svg>
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function StatusBar({
  left,
  leftTitle,
  notice,
  right,
}: {
  left: string;
  leftTitle?: string;
  notice?: boolean;
  right: Array<{ text: string; title?: string }>;
}) {
  return (
    <footer className="statusbar">
      <span id="status-left" className={notice ? "notice" : ""} title={leftTitle || left}>
        <span>{left}</span>
      </span>
      <span className="status-right">
        {right.filter((r) => r.text).map((r, i) => (
          <span key={i} title={r.title}>
            {r.text}
          </span>
        ))}
      </span>
    </footer>
  );
}
