import type { AnalysisResponse } from "../lib/types";

export function AnalysisPanel({ analysis }: { analysis: AnalysisResponse }) {
  const info = analysis.reading?.info;
  const functions = info?.functions || [];
  const storage = info?.storage || [];
  const transient = info?.transientStorage || [];

  return (
    <div className="analysis-panel">
      <div className="analysis-head">
        <div>
          <h2>字节码分析</h2>
          <p className="small dim">
            evmole {analysis.reading?.evmole || ""} · codehash{" "}
            <span className="mono">{analysis.codehash || "—"}</span>
          </p>
        </div>
      </div>

      {functions.length === 0 && storage.length === 0 ? (
        <p className="dim">没有解析出函数或存储布局（可能是极简代理 / 数据合约 / 非标准字节码）。</p>
      ) : (
        <>
          {functions.length > 0 && (
            <section>
              <h3>函数（{functions.length}）</h3>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Selector</th>
                      <th>参数</th>
                      <th>可变性</th>
                      <th>分发</th>
                      <th>偏移</th>
                    </tr>
                  </thead>
                  <tbody>
                    {functions.map((f) => (
                      <tr key={`${f.selector}:${f.bytecodeOffset}`}>
                        <td className="mono">0x{f.selector}</td>
                        <td className="mono">{f.arguments || "—"}</td>
                        <td>{f.stateMutability || "—"}</td>
                        <td>{f.dispatch}</td>
                        <td className="mono">{f.bytecodeOffset}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {storage.length > 0 && (
            <section>
              <h3>存储槽（{storage.length}）</h3>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Slot</th>
                      <th>Offset</th>
                      <th>类型</th>
                      <th>读取</th>
                      <th>写入</th>
                    </tr>
                  </thead>
                  <tbody>
                    {storage.map((s) => (
                      <tr key={`${s.slot}:${s.offset}`}>
                        <td className="mono" title={s.slot}>
                          0x{String(s.slot).slice(0, 18)}…
                        </td>
                        <td className="mono">{s.offset}</td>
                        <td className="mono">{s.type}</td>
                        <td className="mono">{(s.reads || []).length}</td>
                        <td className="mono">{(s.writes || []).length}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {transient.length > 0 && (
            <section>
              <h3>瞬态存储（{transient.length}）</h3>
              <p className="small dim">EIP-1153 transient storage 访问记录（略）。</p>
            </section>
          )}
        </>
      )}
    </div>
  );
}
