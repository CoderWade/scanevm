// 服务端反编译 runner：供 Rust API 的 /api/internal/decompile 调用。
//
// 输入（stdin JSON）：{ code, info, names, storage, about }
// 输出（stdout JSON）：{ ok: true, sourceCode, bytecodeAsm, metadata } 或 { ok: false, error }
//
// 复用与浏览器端相同的 decompile-worker.js / evmole.wasm 与 decompile-format.ts 格式化逻辑，
// 通过 worker_threads 运行（bootstrap 见 web/server/decompile-worker-bootstrap.cjs）。
// 4byte 名称查询与存储初值读取已由 Rust API 完成（带缓存），这里只负责 worker 反编译 + 格式化。
//
// 注意：本文件由 esbuild 打包为 web/server-dist/decompile-runner.mjs（见 web/package.json build:runner）。

import { Worker } from "node:worker_threads";
import { buildDecompiled, buildBytecodeAsm } from "../src/lib/decompile-format.ts";

const WORKER_TIMEOUT_MS = Number(process.env.SCANEVM_DECOMPILE_WORKER_TIMEOUT_MS || "30000");
const SKIP_ASM = process.env.SCANEVM_DECOMPILE_SKIP_ASM === "1";

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function runWorker(bootstrapPath, workerScript, wasmPath, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(bootstrapPath, {
      workerData: { workerScript, wasmPath },
    });
    let settled = false;
    let terminating = false;
    const finish = async (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 等待旧线程真正退出，避免超时重试时两个线程同时抢占 CPU/内存
      if (!terminating) {
        terminating = true;
        await worker.terminate().catch(() => {});
      }
      fn(value);
    };
    const timer = setTimeout(() => {
      void finish(reject, new Error("decompile worker took over " + timeoutMs + "ms"));
    }, timeoutMs);
    worker.on("message", (message) => {
      if (!message || typeof message !== "object") return;
      if (message.error) {
        void finish(reject, new Error(String(message.error)));
        return;
      }
      void finish(resolve, message);
    });
    worker.on("error", (err) => void finish(reject, err instanceof Error ? err : new Error(String(err))));
    worker.on("exit", (code) => {
      if (!settled && code !== 0) {
        void finish(reject, new Error(`decompile worker exited with code ${code}`));
      }
    });
    worker.postMessage({ id: 1, ...payload });
  });
}

function toStorageMap(raw) {
  if (!raw || typeof raw !== "object") return null;
  const words = raw.words && typeof raw.words === "object" ? raw.words : {};
  return {
    block: typeof raw.block === "number" ? raw.block : 0,
    host: typeof raw.host === "string" ? raw.host : "",
    of: typeof raw.of === "string" ? raw.of : null,
    words: new Map(Object.entries(words)),
  };
}

// Rust 版 evmole 的 CborValue::Bytes / Undecoded 走 serde 默认会序列化成数字数组，
// 而浏览器 wasm 版是 hex 字符串（前端 decompile-format.ts 按字符串处理）。
// 这里统一规范成 hex 字符串，保证服务端与浏览器输出一致。
function normalizeBytesValue(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const value = entry.value;
  if (value && typeof value === "object" && Array.isArray(value.value)) {
    if (value.type === "bytes" || value.type === "undecoded") {
      const hex = value.value.map((b) => Number(b).toString(16).padStart(2, "0")).join("");
      entry.value = { ...value, value: hex };
    }
  }
  return entry;
}

function normalizeInfo(info) {
  if (!info || typeof info !== "object") return info;
  const metadata = info.metadata;
  if (metadata && Array.isArray(metadata.entries)) {
    metadata.entries = metadata.entries.map(normalizeBytesValue);
  }
  return info;
}

async function main() {
  const args = process.argv.slice(2);
  const [bootstrapPath, decompileWorkerPath, bytecodeWorkerPath, wasmPath] = args;
  if (!bootstrapPath || !decompileWorkerPath || !bytecodeWorkerPath || !wasmPath) {
    throw new Error("usage: decompile-runner <bootstrap> <decompile-worker> <bytecode-worker> <evmole.wasm>");
  }
  const rawInput = await readStdin();
  const input = JSON.parse(rawInput || "{}");
  const code = typeof input.code === "string" ? input.code : "";
  if (!/^0x[0-9a-fA-F]+$/.test(code)) {
    throw new Error("invalid bytecode");
  }
  const about = input.about || {};
  const info = normalizeInfo(input.info || {});
  const names = input.names || { functions: {}, events: {}, errors: {} };
  const storage = toStorageMap(input.storage);

  let worker;
  let own = false;
  try {
    worker = await runWorker(
      bootstrapPath,
      decompileWorkerPath,
      wasmPath,
      { code, names, title: `${about.chain || "evm"} ${about.address || ""}` },
      WORKER_TIMEOUT_MS
    );
  } catch (err) {
    if (own || !/took over/.test(String(err && err.message))) throw err;
    own = true;
    worker = await runWorker(
      bootstrapPath,
      decompileWorkerPath,
      wasmPath,
      { code, names, title: `${about.chain || "evm"} ${about.address || ""}`, own: true },
      WORKER_TIMEOUT_MS
    );
  }

  const bundle = { info, names: names.functions || {} };
  const sourceCode = buildDecompiled({ about, bundle, storage, worker });
  // 服务端内部接口不需要 bytecode.asm（体积大且审计不用），默认跳过输出
  const bytecodeAsm = SKIP_ASM ? "" : buildBytecodeAsm(about, code, bundle);
  const metadata = {
    unnamed: Array.isArray(worker.unnamed) ? worker.unnamed : [],
    stats: worker.stats || null,
    reason: worker.reason || null,
    error: worker.error || null,
    own: Boolean(own || worker.own),
  };
  process.stdout.write(JSON.stringify({ ok: true, sourceCode, bytecodeAsm, metadata }));
}

main().catch((err) => {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  );
  process.exitCode = 1;
});
