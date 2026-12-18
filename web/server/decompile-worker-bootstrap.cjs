"use strict";

/**
 * Node worker_threads 引导脚本：把浏览器 Worker 版 decompile-worker.js / bytecode-worker.js
 * 放进 Node 线程里运行。
 *
 * 这两个脚本是浏览器 IIFE，依赖：
 *   - `self` 全局（onmessage / postMessage / location.href）
 *   - `fetch()` 读取同目录的 evmole.wasm（相对 self.location.href 解析）
 *
 * 这里只做最小适配：把 self 映射到 worker_threads 的 parentPort，并让 fetch 仅允许读取
 * 同目录的 evmole.wasm（不放开任意文件/网络访问）。
 */

const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

const workerScript = workerData && workerData.workerScript;
const wasmPath = workerData && workerData.wasmPath;
if (!workerScript || !wasmPath) {
  throw new Error("bootstrap: missing workerData.workerScript / wasmPath");
}

globalThis.self = {
  location: { href: "file://" + workerScript },
  onmessage: null,
  postMessage: (message) => parentPort.postMessage(message),
};

globalThis.fetch = async (input, init) => {
  let resolved = input;
  if (input instanceof URL) {
    resolved = fileURLToPath(input);
  } else if (typeof input === "string" && input.startsWith("file://")) {
    resolved = fileURLToPath(input);
  } else if (typeof input === "string") {
    resolved = path.resolve(path.dirname(workerScript), input);
  }
  if (path.resolve(resolved) !== path.resolve(wasmPath)) {
    throw new Error(`bootstrap: fetch blocked for ${String(input)}`);
  }
  const bytes = fs.readFileSync(wasmPath);
  return new Response(bytes, {
    status: 200,
    headers: { "content-type": "application/wasm" },
  });
};

require(workerScript);

parentPort.on("message", (data) => {
  if (typeof globalThis.self.onmessage === "function") {
    globalThis.self.onmessage({ data });
  }
});
