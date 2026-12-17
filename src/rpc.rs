//! Reading chain state: code, storage slots, calls and event logs.
//!
//! Public JSON-RPC endpoints from the chain table come first: they need no key,
//! don't spend the Etherscan rate limit, and cover chains Etherscan no longer
//! serves. When every endpoint fails (or the chain has none listed) and an
//! Etherscan key is configured, the read goes through Etherscan's proxy module.
//!
//! Event logs are the other way round: Etherscan's logs API pages through the
//! whole history, while most public RPCs cap `eth_getLogs` ranges, so it goes
//! first when there is a key, and a single full-range `eth_getLogs` is the
//! fallback.

use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::cache::Cache;
use crate::chains::{ChainInfo, Provider};
use crate::client::EtherscanClient;
use crate::error::{Result, ScanevmError};

/// Storage slots can change (upgrades), so they're cached only briefly.
const SLOT_TTL: Duration = Duration::from_secs(60);
/// Etherscan `getLogs` returns at most this many records per page.
const GETLOGS_PAGE: usize = 1000;
/// Bound on Etherscan log pages, so a pathological contract can't loop forever.
const GETLOGS_MAX_PAGES: u32 = 20;

/// One event log (the same fields from Etherscan's logs API and `eth_getLogs`).
#[derive(Debug, Clone, Deserialize, Default)]
pub struct Log {
    #[serde(default)]
    pub data: String,
    #[serde(default)]
    pub topics: Vec<String>,
    #[serde(rename = "blockNumber", default)]
    pub block_number: String,
    #[serde(rename = "logIndex", default)]
    pub log_index: String,
}

/// Logs for one (address, topic0), and whether the list may be cut short.
pub struct Logs {
    pub logs: Vec<Log>,
    pub truncated: bool,
}

/// Storage words read in one go, with the block and endpoint that answered.
pub struct StorageRead {
    pub block: u64,
    pub host: String,
    /// `eth_call` (state override slot reader) or `eth_getStorageAt batch`.
    pub how: &'static str,
    /// One `0x`-prefixed 32-byte word per requested slot, same order.
    pub words: Vec<String>,
}

/// Tiny runtime code injected as a state override: reads every 32-byte word of
/// calldata as a storage slot and returns `block.number` followed by the words.
pub const SLOT_READER: &str =
    "0x4360005260005b80361115601c5780355481602001526020016006565b602036016000f3";

pub struct Reader<'a> {
    http: reqwest::Client,
    chain: ChainInfo,
    /// The user's own RPC (`tx --rpc`) when given, then the chain's public RPCs.
    endpoints: Vec<String>,
    etherscan: Option<&'a EtherscanClient>,
    cache: Cache,
}

/// A JSON-RPC answer that is final (e.g. a reverted call), as opposed to an
/// endpoint that couldn't answer.
enum Answer {
    Result(Value),
    RpcError(String),
}

/// What one endpoint made of a request.
enum Reply {
    Result(Value),
    RpcError {
        status: u16,
        message: String,
    },
    /// It couldn't answer (transport trouble, not JSON-RPC); the message names
    /// the host only.
    Failed(String),
}

impl<'a> Reader<'a> {
    /// `etherscan` is the user's Etherscan client when a key is configured.
    pub fn new(chain: ChainInfo, etherscan: Option<&'a EtherscanClient>, no_cache: bool) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(20))
            .user_agent(concat!("scanevm/", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http,
            chain,
            endpoints: chain.rpc.iter().map(|u| u.to_string()).collect(),
            etherscan: etherscan.filter(|_| etherscan_serves(&chain)),
            cache: Cache::new(no_cache),
        }
    }

    /// Ask `url` (the user's own RPC) before the chain's public RPCs.
    pub fn with_rpc(mut self, url: Option<&str>) -> Self {
        if let Some(u) = url {
            self.endpoints.retain(|e| e != u);
            self.endpoints.insert(0, u.to_string());
        }
        self
    }

    /// The latest block number.
    pub async fn block_number(&self) -> Result<u64> {
        let v = self.read("eth_blockNumber", json!([]), "").await?;
        v.as_str()
            .map(hex_to_u64)
            .ok_or_else(|| bad_answer("eth_blockNumber"))
    }

    /// The receipt of transaction `hash`. `Ok(None)` when the endpoints that
    /// answered don't know it (another chain, not mined yet, or pruned); a node
    /// that doesn't know it says nothing about the next, so all are asked.
    pub async fn receipt(&self, hash: &str) -> Result<Option<Value>> {
        let body = rpc_body("eth_getTransactionReceipt", json!([hash]));
        let mut answered = false;
        let mut last = format!("no public RPC listed for {}", self.chain.label());
        for url in &self.endpoints {
            match self.post(url, &body, None).await {
                Reply::Result(v) if v.is_object() => return Ok(Some(v)),
                Reply::Result(_) => answered = true,
                Reply::RpcError { message, .. } => last = format!("{}: {message}", host(url)),
                Reply::Failed(m) => last = m,
            }
        }
        if let Some(es) = self.etherscan {
            let params = format!(r#"{{"txhash":"{hash}"}}"#);
            match es
                .proxy::<Value>("eth_getTransactionReceipt", &params)
                .await
            {
                Ok(v) if v.is_object() => return Ok(Some(v)),
                Ok(_) => answered = true,
                Err(e) => last = format!("etherscan: {}", bare(&e)),
            }
        }
        if answered {
            Ok(None)
        } else {
            Err(ScanevmError::Network(last))
        }
    }

    /// One JSON-RPC call to `url` alone, for methods only some nodes serve
    /// (traces) and the user's own RPC. A JSON-RPC error is an `ApiError`;
    /// trouble reaching the node is a `Network` error. Messages name the host,
    /// never the URL (it may carry a key).
    pub async fn call_at(
        &self,
        url: &str,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value> {
        match self
            .post(url, &rpc_body(method, params), Some(timeout))
            .await
        {
            Reply::Result(v) => Ok(v),
            Reply::RpcError { message, .. } => Err(ScanevmError::ApiError(format!(
                "{}: {method}: {message}",
                host(url)
            ))),
            Reply::Failed(m) => Err(ScanevmError::Network(m)),
        }
    }

    /// Runtime code at `address` (empty for an EOA). Code never changes once
    /// deployed, so non-empty code is cached for good.
    pub async fn code(&self, address: &str) -> Result<Vec<u8>> {
        let key = format!("rpc|{}|code|{address}", self.chain.chain_id);
        if let Some(hex) = self.cache.get(&key) {
            if let Some(b) = from_hex(&hex) {
                return Ok(b);
            }
        }
        let v = self
            .read(
                "eth_getCode",
                json!([address, "latest"]),
                &format!(r#"{{"address":"{address}","tag":"latest"}}"#),
            )
            .await?;
        let hex = v.as_str().unwrap_or("0x").to_string();
        let bytes = from_hex(&hex).ok_or_else(|| bad_answer("eth_getCode"))?;
        if !bytes.is_empty() {
            self.cache.put(&key, &hex, None);
        }
        Ok(bytes)
    }

    /// The 32-byte storage word at `slot`, as `0x`-hex.
    pub async fn storage(&self, address: &str, slot: &str) -> Result<String> {
        let key = format!("rpc|{}|slot|{address}|{slot}", self.chain.chain_id);
        if let Some(w) = self.cache.get(&key) {
            return Ok(w);
        }
        let v = self
            .read(
                "eth_getStorageAt",
                json!([address, slot, "latest"]),
                &format!(r#"{{"address":"{address}","position":"{slot}","tag":"latest"}}"#),
            )
            .await?;
        let w = v
            .as_str()
            .ok_or_else(|| bad_answer("eth_getStorageAt"))?
            .to_string();
        self.cache.put(&key, &w, Some(SLOT_TTL));
        Ok(w)
    }

    /// `eth_call` at the latest block; a revert is an error.
    pub async fn call(&self, to: &str, data: &str) -> Result<Vec<u8>> {
        let v = self
            .read(
                "eth_call",
                json!([{ "to": to, "data": data }, "latest"]),
                &format!(r#"{{"to":"{to}","data":"{data}","tag":"latest"}}"#),
            )
            .await?;
        v.as_str()
            .and_then(from_hex)
            .ok_or_else(|| bad_answer("eth_call"))
    }

    /// Read many storage slots at the latest block. Prefers one `eth_call`
    /// with a state override that swaps the code for a slot-reading loop
    /// (returns `block.number` + one word per slot), falling back to a batched
    /// `eth_getStorageAt` on endpoints that refuse state overrides.
    pub async fn storage_values(&self, address: &str, slots: &[String]) -> Result<StorageRead> {
        if slots.is_empty() {
            return Ok(StorageRead {
                block: 0,
                host: String::new(),
                how: "eth_call",
                words: Vec::new(),
            });
        }
        let mut last = format!("no public RPC listed for {}", self.chain.label());

        // 1) eth_call with state override slot reader.
        // 统一把槽位补成 64 位 hex，避免短槽位/大小写导致 calldata 错位。
        let mut normalized: Vec<String> = Vec::with_capacity(slots.len());
        for slot in slots {
            let h = slot.trim().trim_start_matches("0x").to_ascii_lowercase();
            if h.is_empty() || h.len() > 64 || !h.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(ScanevmError::ApiError(format!("invalid storage slot '{slot}'")));
            }
            normalized.push(format!("{h:0>64}"));
        }
        let mut data = String::with_capacity(normalized.len() * 64);
        for slot in &normalized {
            data.push_str(slot);
        }
        let body = rpc_body(
            "eth_call",
            json!([
                { "to": address, "data": format!("0x{data}") },
                "latest",
                { address: { "code": SLOT_READER } }
            ]),
        );
        for url in &self.endpoints {
            match self.post_json(url, &body, Some(Duration::from_secs(10))).await {
                Ok(v) => match v.get("result").and_then(|r| r.as_str()) {
                    Some(hex) => match decode_slot_reader_result(hex, slots.len()) {
                        Some((block, words)) => {
                            return Ok(StorageRead {
                                block,
                                host: host(url).to_string(),
                                how: "eth_call",
                                words: words.into_iter().map(|w| format!("0x{w}")).collect(),
                            });
                        }
                        None => {
                            last = format!("{}: eth_call: unexpected slot reader answer", host(url))
                        }
                    },
                    None => {
                        let msg = v["error"]["message"].as_str().unwrap_or("unknown error");
                        last = format!("{}: eth_call: {msg}", host(url));
                    }
                },
                Err(m) => last = m,
            }
        }

        // 2) Fallback: one eth_blockNumber, then eth_getStorageAt in batches of 50
        // (many public nodes cap batch size). Any per-item error/missing id/oversize
        // answer fails this endpoint and moves on to the next one.
        const STORAGE_BATCH: usize = 50;
        for url in &self.endpoints {
            let block_resp = match self
                .post_json(
                    url,
                    &rpc_body("eth_blockNumber", json!([])),
                    Some(Duration::from_secs(10)),
                )
                .await
            {
                Ok(v) => v,
                Err(m) => {
                    last = m;
                    continue;
                }
            };
            let block = block_resp
                .get("result")
                .and_then(|r| r.as_str())
                .and_then(|h| h.strip_prefix("0x"))
                .and_then(|h| u64::from_str_radix(h, 16).ok());
            let Some(block) = block else {
                last = format!("{}: eth_blockNumber: unexpected answer", host(url));
                continue;
            };

            let mut words: Vec<String> = Vec::with_capacity(normalized.len());
            let mut ok = true;
            for chunk in normalized.chunks(STORAGE_BATCH) {
                let mut batch: Vec<Value> = Vec::with_capacity(chunk.len());
                for (i, slot) in chunk.iter().enumerate() {
                    let mut item = rpc_body("eth_getStorageAt", json!([address, slot, "latest"]));
                    item["id"] = json!(i + 1);
                    batch.push(item);
                }
                match self
                    .post_json(url, &Value::Array(batch), Some(Duration::from_secs(15)))
                    .await
                {
                    Ok(Value::Array(items)) => {
                        let mut chunk_words: Vec<Option<String>> = vec![None; chunk.len()];
                        let mut has_error = false;
                        for item in &items {
                            if item.get("error").is_some() {
                                has_error = true;
                                break;
                            }
                            let Some(id) = item.get("id").and_then(|v| v.as_u64()) else {
                                continue;
                            };
                            if id == 0 || id as usize > chunk.len() {
                                continue;
                            }
                            let Some(w) = item
                                .get("result")
                                .and_then(|r| r.as_str())
                                .and_then(|s| s.strip_prefix("0x"))
                            else {
                                continue;
                            };
                            if w.len() <= 64 && w.chars().all(|c| c.is_ascii_hexdigit()) {
                                chunk_words[id as usize - 1] =
                                    Some(format!("0x{:0>64}", w.to_ascii_lowercase()));
                            }
                        }
                        if has_error || chunk_words.iter().any(|w| w.is_none()) {
                            ok = false;
                            last = format!(
                                "{}: eth_getStorageAt batch: unexpected answer",
                                host(url)
                            );
                            break;
                        }
                        words.extend(chunk_words.into_iter().map(|w| w.unwrap_or_default()));
                    }
                    Ok(_) => {
                        ok = false;
                        last = format!("{}: eth_getStorageAt batch: unexpected answer", host(url));
                        break;
                    }
                    Err(m) => {
                        ok = false;
                        last = m;
                        break;
                    }
                }
            }
            if ok {
                return Ok(StorageRead {
                    block,
                    host: host(url).to_string(),
                    how: "eth_getStorageAt batch",
                    words,
                });
            }
        }
        Err(ScanevmError::Network(last))
    }

    /// Every log `address` emitted with `topic0`, oldest first.
    pub async fn logs(&self, address: &str, topic0: &str) -> Result<Logs> {
        let mut errors = Vec::new();
        if let Some(es) = self.etherscan {
            match etherscan_logs(es, address, topic0).await {
                Ok(l) => return Ok(l),
                Err(e) => errors.push(format!("etherscan: {}", bare(&e))),
            }
        }
        let filter = json!([{ "address": address, "topics": [topic0], "fromBlock": "0x0", "toBlock": "latest" }]);
        // Nodes differ in how much history and what ranges they serve, so one
        // node's refusal says nothing about the next: try them all.
        match self.rpc("eth_getLogs", filter, false).await {
            Ok(Answer::Result(v)) => {
                let mut logs: Vec<Log> = serde_json::from_value(v).unwrap_or_default();
                sort_logs(&mut logs);
                return Ok(Logs {
                    logs,
                    truncated: false,
                });
            }
            Ok(Answer::RpcError(m)) => errors.push(format!("rpc: {m}")),
            Err(e) => errors.push(format!("rpc: {}", bare(&e))),
        }
        let hint = if self.etherscan.is_none() {
            "; public RPCs often refuse full-history log queries: an Etherscan key \
             (scanevm config set-key <KEY>) reads them through Etherscan's logs API"
        } else {
            ""
        };
        Err(ScanevmError::Network(format!(
            "couldn't read event logs ({}){hint}",
            errors.join("; ")
        )))
    }

    /// A state read: the chain's public RPCs, then Etherscan's proxy module.
    async fn read(&self, method: &str, params: Value, etherscan_params: &str) -> Result<Value> {
        let rpc_err = match self.rpc(method, params, true).await {
            Ok(Answer::Result(v)) => return Ok(v),
            // The node answered; another one would answer the same.
            Ok(Answer::RpcError(m)) => {
                return Err(ScanevmError::ApiError(format!("{method}: {m}")))
            }
            Err(e) => e,
        };
        match self.etherscan {
            Some(es) => es.proxy::<Value>(method, etherscan_params).await,
            None => Err(rpc_err),
        }
    }

    /// Ask each endpoint in turn until one answers. An `Err` means none could
    /// (or there are none). With `final_errors`, a node's JSON-RPC error (a
    /// revert) is the answer; without, the next node is asked.
    async fn rpc(&self, method: &str, params: Value, final_errors: bool) -> Result<Answer> {
        let body = rpc_body(method, params);
        let mut last = format!("no public RPC listed for {}", self.chain.label());
        for url in &self.endpoints {
            match self.post(url, &body, None).await {
                Reply::Result(r) => return Ok(Answer::Result(r)),
                Reply::RpcError { status, message } => {
                    if !final_errors || is_endpoint_trouble(status, &message) {
                        last = format!("{}: {message}", host(url));
                        continue;
                    }
                    return Ok(Answer::RpcError(message));
                }
                Reply::Failed(m) => last = m,
            }
        }
        Err(ScanevmError::Network(last))
    }

    /// POST JSON and return the parsed body (object or batch array), with
    /// errors reduced to the host name.
    async fn post_json(
        &self,
        url: &str,
        body: &Value,
        timeout: Option<Duration>,
    ) -> std::result::Result<Value, String> {
        let host = host(url);
        let mut req = self.http.post(url).json(body);
        if let Some(t) = timeout {
            req = req.timeout(t);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("{host}: {}", bare(&ScanevmError::from_http(e))))?;
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("{host}: {}", bare(&ScanevmError::from_http(e))))?;
        serde_json::from_str::<Value>(&text)
            .map_err(|_| format!("{host}: HTTP {} (not JSON-RPC)", status.as_u16()))
    }

    /// POST one JSON-RPC request to one endpoint.
    async fn post(&self, url: &str, body: &Value, timeout: Option<Duration>) -> Reply {
        let host = host(url);
        let mut req = self.http.post(url).json(body);
        if let Some(t) = timeout {
            req = req.timeout(t);
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                return Reply::Failed(format!("{host}: {}", bare(&ScanevmError::from_http(e))))
            }
        };
        let status = resp.status();
        let text = match resp.text().await {
            Ok(t) => t,
            Err(e) => {
                return Reply::Failed(format!("{host}: {}", bare(&ScanevmError::from_http(e))))
            }
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            return Reply::Failed(format!("{host}: HTTP {} (not JSON-RPC)", status.as_u16()));
        };
        if let Some(r) = v.get("result") {
            return Reply::Result(r.clone());
        }
        Reply::RpcError {
            status: status.as_u16(),
            message: v["error"]["message"]
                .as_str()
                .unwrap_or("unknown error")
                .to_string(),
        }
    }
}

fn rpc_body(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params })
}

/// Decode the slot reader's return value: `block.number` followed by one
/// 32-byte storage word per requested slot. Returns `None` on any length or
/// hex problem.
fn decode_slot_reader_result(hex: &str, slots: usize) -> Option<(u64, Vec<String>)> {
    let h = hex.trim().trim_start_matches("0x").to_ascii_lowercase();
    if h.len() != 64 * (slots + 1) || !h.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let block_word = &h[..64];
    let block = u64::from_str_radix(block_word.trim_start_matches('0'), 16).unwrap_or(0);
    let words = (0..slots)
        .map(|i| h[64 * (i + 1)..64 * (i + 2)].to_string())
        .collect();
    Some((block, words))
}

/// Whether Etherscan's API covers this chain (listed with it, or not in the
/// table at all, where it may well).
fn etherscan_serves(chain: &ChainInfo) -> bool {
    !chain.known || chain.sources.contains(&Provider::Etherscan)
}

/// Rate limits, plan limits and server trouble say nothing about the answer:
/// the next endpoint may do better.
fn is_endpoint_trouble(status: u16, msg: &str) -> bool {
    let m = msg.to_lowercase();
    status == 429
        || status >= 500
        || m.contains("rate limit")
        || m.contains("too many")
        || m.contains("limit exceeded")
        || m.contains("paid plan")
        || m.contains("upgrade")
        || m.contains("unauthorized")
        || m.contains("api key")
        || m.contains("timeout")
        || m.contains("temporarily")
}

/// Page through Etherscan's logs API (1000 per page).
async fn etherscan_logs(es: &EtherscanClient, address: &str, topic0: &str) -> Result<Logs> {
    let mut logs: Vec<Log> = Vec::new();
    let mut truncated = false;
    let offset = GETLOGS_PAGE.to_string();
    for page in 1..=GETLOGS_MAX_PAGES {
        let page_str = page.to_string();
        let batch: Vec<Log> = es
            .call(&[
                ("module", "logs"),
                ("action", "getLogs"),
                ("address", address),
                ("fromBlock", "0"),
                ("toBlock", "latest"),
                ("topic0", topic0),
                ("page", &page_str),
                ("offset", &offset),
            ])
            .await?;
        let n = batch.len();
        logs.extend(batch);
        if n < GETLOGS_PAGE {
            break;
        }
        if page == GETLOGS_MAX_PAGES {
            truncated = true;
        }
    }
    sort_logs(&mut logs);
    Ok(Logs { logs, truncated })
}

/// An error's message without its "Network error:" style prefix, for nesting.
pub fn bare(e: &ScanevmError) -> String {
    match e {
        ScanevmError::Network(m) | ScanevmError::ApiError(m) => m.clone(),
        other => other.to_string(),
    }
}

fn sort_logs(logs: &mut [Log]) {
    logs.sort_by_key(|l| (hex_to_u64(&l.block_number), hex_to_u64(&l.log_index)));
}

fn bad_answer(method: &str) -> ScanevmError {
    ScanevmError::ApiError(format!("{method}: unexpected answer"))
}

/// The host of an RPC URL, for messages (URLs may carry keys in their path,
/// query or `user:password@`).
pub fn host(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    authority.rsplit_once('@').map_or(authority, |(_, h)| h)
}

/// Decode `0x`-hex (or bare hex) into bytes; `None` if malformed.
pub fn from_hex(s: &str) -> Option<Vec<u8>> {
    let h = s.trim().trim_start_matches("0x");
    if !h.len().is_multiple_of(2) {
        return None;
    }
    (0..h.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(h.get(i..i + 2)?, 16).ok())
        .collect()
}

/// Parse a `0x`-hex (or decimal) quantity; 0 if malformed.
pub fn hex_to_u64(s: &str) -> u64 {
    let t = s.trim();
    match t.strip_prefix("0x") {
        Some("") => 0,
        Some(h) => u64::from_str_radix(h, 16).unwrap_or(0),
        None => t.parse().unwrap_or(0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chains::resolve_chain;

    #[test]
    fn slot_reader_result_decodes_block_and_words() {
        let word = "0".repeat(63) + "5";
        let other = "f".repeat(64);
        let hex = format!("0x{word}{other}{word}");
        let (block, words) = decode_slot_reader_result(&hex, 2).unwrap();
        assert_eq!(block, 5);
        assert_eq!(words, vec![other.clone(), word.clone()]);
        assert!(decode_slot_reader_result(&hex, 3).is_none());
        assert!(decode_slot_reader_result("0xzz", 1).is_none());
        assert!(decode_slot_reader_result(&format!("0x{}", "0".repeat(64)), 1).is_none());
    }

    #[test]
    fn hex_helpers() {
        assert_eq!(from_hex("0x"), Some(vec![]));
        assert_eq!(from_hex("0x00ff"), Some(vec![0, 255]));
        assert_eq!(from_hex("0xabc"), None);
        assert_eq!(from_hex("0xzz"), None);
        assert_eq!(hex_to_u64("0x1a"), 26);
        assert_eq!(hex_to_u64("0x"), 0);
        assert_eq!(hex_to_u64("42"), 42);
    }

    #[test]
    fn host_hides_paths() {
        assert_eq!(host("https://rpc.example.org/v1/SECRET"), "rpc.example.org");
        assert_eq!(host("https://bsc.example:8545"), "bsc.example:8545");
        assert_eq!(host("https://user:SECRET@node.example/x"), "node.example");
        assert_eq!(host("https://node.example?key=SECRET"), "node.example");
    }

    #[test]
    fn the_users_rpc_goes_first() {
        let chain = resolve_chain("ethereum").unwrap();
        let r = Reader::new(chain, None, true).with_rpc(Some("https://eth.drpc.org"));
        assert_eq!(r.endpoints[0], "https://eth.drpc.org");
        assert_eq!(
            r.endpoints.len(),
            chain.rpc.len(),
            "a listed RPC isn't asked twice"
        );
        let none = Reader::new(chain, None, true).with_rpc(None);
        assert_eq!(none.endpoints, chain.rpc);
    }

    #[test]
    fn endpoint_trouble_is_retried_elsewhere() {
        assert!(is_endpoint_trouble(429, "x"));
        assert!(is_endpoint_trouble(
            200,
            "chain is not available on free plan, please upgrade to paid plan"
        ));
        assert!(!is_endpoint_trouble(200, "execution reverted"));
    }

    #[test]
    fn etherscan_only_where_it_serves() {
        assert!(etherscan_serves(&resolve_chain("ethereum").unwrap()));
        assert!(!etherscan_serves(&resolve_chain("scroll").unwrap()));
        assert!(etherscan_serves(&resolve_chain("7777777").unwrap()));
    }

    #[test]
    fn logs_sort_by_block_then_index() {
        let mut v = vec![
            Log {
                block_number: "0x2".into(),
                log_index: "0x0".into(),
                ..Default::default()
            },
            Log {
                block_number: "0x1".into(),
                log_index: "0x5".into(),
                ..Default::default()
            },
            Log {
                block_number: "0x1".into(),
                log_index: "0x1".into(),
                ..Default::default()
            },
        ];
        sort_logs(&mut v);
        let order: Vec<_> = v
            .iter()
            .map(|l| (l.block_number.as_str(), l.log_index.as_str()))
            .collect();
        assert_eq!(order, [("0x1", "0x1"), ("0x1", "0x5"), ("0x2", "0x0")]);
    }

    // Network tests (public RPCs, no key): cargo test -- --ignored
    #[tokio::test]
    #[ignore]
    async fn reads_code_and_slots_over_public_rpc() {
        let reader = Reader::new(resolve_chain("ethereum").unwrap(), None, true);
        let usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
        assert!(!reader.code(usdc).await.unwrap().is_empty());
        // FiatTokenProxy keeps its implementation in the legacy zeppelinos slot.
        let slot = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
        let w = reader.storage(usdc, slot).await.unwrap();
        assert!(
            w.to_lowercase()
                .ends_with("43506849d7c04f9138d1a2050bbf3a0c054402dd"),
            "{w}"
        );
    }

    #[tokio::test]
    #[ignore]
    async fn storage_values_via_slot_reader_over_public_rpc() {
        let reader = Reader::new(resolve_chain("bsc").unwrap(), None, true);
        let token = "0x7e3bb711b8bd5c1175c58f932287f620c8263cb0";
        let slots: Vec<String> = (0..4u64).map(|i| format!("0x{i:064x}")).collect();
        let read = reader.storage_values(token, &slots).await.unwrap();
        assert_eq!(read.words.len(), 4);
        assert_eq!(read.how, "eth_call");
        assert!(read.block > 0);
        // slot 0 是 mapping（默认 0）；slot 2 是 _defaultAddress = 0x…dead
        assert!(read.words[2].ends_with("dead"), "{}", read.words[2]);
    }

    #[tokio::test]
    #[ignore]
    async fn reads_diamond_facets_over_public_rpc() {
        let reader = Reader::new(resolve_chain("ethereum").unwrap(), None, true);
        // LI.FI diamond: DiamondLoupe facets().
        let lifi = "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae";
        let f = crate::diamond::loupe(&reader, lifi).await.unwrap();
        assert!(f.facets.len() > 10, "{} facets", f.facets.len());
    }
}
