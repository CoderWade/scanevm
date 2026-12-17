import type { RecentEntry } from "../lib/format";
import { shortAddress } from "../lib/format";

function GlobeIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" />
      <path d="M1.8 8h12.4M8 1.8c-2 2.2-2 10.2 0 12.4M8 1.8c2 2.2 2 10.2 0 12.4" />
    </svg>
  );
}
function ProxyIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 14V9.5c0-2 1.2-3 3-3h0c1.8 0 3-1 3-3V2M5 2v12" />
      <path d="M9 3.8L11 1.8l2 2" />
    </svg>
  );
}
function TxIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 5.5h11M10.5 2.5l3 3-3 3M13.5 10.5h-11M5.5 7.5l-3 3 3 3" />
    </svg>
  );
}
function CubeIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 4.8L8 2l5.5 2.8v6.4L8 14l-5.5-2.8z" />
      <path d="M2.5 4.8L8 7.6l5.5-2.8M8 7.6V14" />
    </svg>
  );
}
function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
      <circle cx="6.8" cy="6.8" r="4.6" />
      <path d="M10.2 10.2l4 4" />
    </svg>
  );
}
function LinkIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.6 9.4a3 3 0 0 0 4.2 0l2.4-2.4a3 3 0 0 0-4.2-4.2L8 3.8" />
      <path d="M9.4 6.6a3 3 0 0 0-4.2 0L2.8 9a3 3 0 0 0 4.2 4.2L8 12.2" />
    </svg>
  );
}

export function EmptyState({
  recent,
  onOpenRecent,
  onExample,
}: {
  chains: Array<{ id: number; name: string; title: string }>;
  recent: RecentEntry[];
  onOpenRecent: (entry: RecentEntry) => void;
  onExample: (kind: "contract" | "tx", chain: string, value: string) => void;
}) {
  return (
    <div className="empty">
      <div className="welcome">
        <img className="w-mark" src="/favicon.svg" alt="" width={60} height={60} />
        <h1 className="w-title">Read the code of any contract</h1>

        <nav className="w-examples" aria-label="Examples">
          <span className="w-head">Try</span>
          <button
            type="button"
            className="w-item"
            title="A proxy, opened with its implementation"
            onClick={() => onExample("contract", "1", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")}
          >
            <ProxyIcon />
            USDC <span className="w-what">proxy</span>
          </button>
          <button
            type="button"
            className="w-item"
            title="A transaction, its contracts in call order"
            onClick={() =>
              onExample(
                "tx",
                "1",
                "0xe1752a5182adbf36bb14d21d3952f649b56ee98fbfa0fd38093700da385947bd"
              )
            }
          >
            <TxIcon />
            A Uniswap swap <span className="w-what">transaction</span>
          </button>
          <button
            type="button"
            className="w-item"
            title="Unverified, decompiled from its bytecode"
            onClick={() => onExample("contract", "8453", "0x0bc5ee987573fe335687310f896bb32de25db8ea")}
          >
            <CubeIcon />
            An MEV bot <span className="w-what">unverified</span>
          </button>
        </nav>

        {recent.length > 0 && (
          <section className="recent">
            <div className="recent-head">Recent</div>
            {recent.slice(0, 5).map((r) => (
              <button
                key={`${r.kind}:${r.chain}:${r.value}:${r.at}`}
                type="button"
                className="recent-item"
                onClick={() => onOpenRecent(r)}
                title={r.label || r.value}
              >
                <GlobeIcon />
                <span className="recent-title">
                  <span className="recent-names">{r.label || shortAddress(r.value, 10, 8)}</span>
                </span>
                <span className="recent-sub">{r.kind === "tx" ? "transaction" : `chain ${r.chain}`}</span>
              </button>
            ))}
          </section>
        )}

        <section className="w-feats" aria-labelledby="w-feats-head">
          <h2 id="w-feats-head" className="w-feats-head">
            What scan does
          </h2>
          <ul className="w-feat-list">
            <li className="w-feat">
              <GlobeIcon />
              <div>
                <b className="w-feat-name">23 chains</b>
                <span className="w-feat-what">
                  Verified source from Sourcify, Etherscan, Blockscout or Routescan.
                </span>
              </div>
            </li>
            <li className="w-feat">
              <ProxyIcon />
              <div>
                <b className="w-feat-name">Proxies followed</b>
                <span className="w-feat-what">A proxy opens with the implementation it points to.</span>
              </div>
            </li>
            <li className="w-feat">
              <TxIcon />
              <div>
                <b className="w-feat-name">Transactions</b>
                <span className="w-feat-what">A transaction opens every contract it ran, in call order.</span>
              </div>
            </li>
            <li className="w-feat">
              <CubeIcon />
              <div>
                <b className="w-feat-name">Unverified contracts</b>
                <span className="w-feat-what">Decompiled.sol shows the storage and every function.</span>
              </div>
            </li>
            <li className="w-feat">
              <SearchIcon />
              <div>
                <b className="w-feat-name">Search every file</b>
                <span className="w-feat-what">Across all open contracts, by case, whole word or regex.</span>
              </div>
            </li>
            <li className="w-feat">
              <LinkIcon />
              <div>
                <b className="w-feat-name">Links that keep everything</b>
                <span className="w-feat-what">
                  The address bar holds every open contract and the lines you selected.
                </span>
              </div>
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}
