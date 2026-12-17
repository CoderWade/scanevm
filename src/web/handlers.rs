use std::path::PathBuf;

use axum::body::Body;
use axum::extract::{Extension, Path, Query, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::cache::Cache;
use crate::chains::{resolve_chain, ChainInfo, CHAINS};
use crate::config::Config;
use crate::error::{Result as ScanResult, ScanevmError};
use crate::fetch::{report_json, Fetcher, Status};
use crate::proxy::{resolve_given, resolve_json, Resolution};
use crate::rpc::Reader;
use crate::trace::{is_address, is_tx_hash};
use crate::tx::trace_tx;
use crate::util::{checksum, keccak_hex, now_rfc3339, run_limited, to_hex};

use super::auth::{self, Session};
use super::decompile;
use super::{error_response, AppState};

const VIEW_PERM: &str = "scanevm.core.view";
const EVMOLE_VERSION: &str = "0.10.2";

// ---------------------------------------------------------------- errors

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    kind: &'static str,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            kind,
            message: message.into(),
        }
    }

    fn bad_input(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_input", message)
    }
}

impl From<ScanevmError> for ApiError {
    fn from(err: ScanevmError) -> Self {
        let message = err.to_string();
        match err {
            ScanevmError::UnknownChain(_) | ScanevmError::BadInput(_) | ScanevmError::Config(_) => {
                ApiError::new(StatusCode::BAD_REQUEST, "bad_input", message)
            }
            ScanevmError::NotFound(_) => ApiError::new(StatusCode::NOT_FOUND, "not_found", message),
            ScanevmError::NotVerified(_) => {
                ApiError::new(StatusCode::NOT_FOUND, "not_verified", message)
            }
            ScanevmError::RateLimited { .. } => {
                ApiError::new(StatusCode::TOO_MANY_REQUESTS, "rate_limited", message)
            }
            ScanevmError::Network(_) => {
                ApiError::new(StatusCode::BAD_GATEWAY, "network", message)
            }
            ScanevmError::InvalidApiKey => {
                ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "invalid_key", message)
            }
            ScanevmError::ApiError(_) => {
                ApiError::new(StatusCode::BAD_GATEWAY, "provider", message)
            }
            ScanevmError::Io(_) | ScanevmError::Json(_) => {
                ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", message)
            }
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        error_response(self.status, self.kind, &self.message)
    }
}

fn json_ok(value: Value) -> Response {
    let body = serde_json::to_string(&value).unwrap_or_else(|_| "{}".into());
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store, private")
        .header("referrer-policy", "no-referrer")
        .body(Body::from(body))
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal", "response error"))
}

fn redirect(location: &str, set_cookie: Option<&str>) -> Response {
    let mut builder = Response::builder()
        .status(StatusCode::FOUND)
        .header(header::LOCATION, location)
        .header("cache-control", "no-store")
        .header("referrer-policy", "no-referrer");
    if let Some(cookie) = set_cookie {
        builder = builder.header(header::SET_COOKIE, cookie);
    }
    builder
        .body(Body::empty())
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal", "redirect error"))
}

// ---------------------------------------------------------------- helpers

fn query_param(uri: &Uri, key: &str) -> Option<String> {
    let query = uri.query()?;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

fn clean_local_path(uri: &Uri) -> String {
    let path = uri.path();
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    if let Some(query) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
            if k != "_ws" {
                serializer.append_pair(&k, &v);
            }
        }
    }
    let q = serializer.finish();
    let location = if q.is_empty() {
        path.to_string()
    } else {
        format!("{path}?{q}")
    };
    // 与登出票据同一套站内路径校验（拒绝 //、/\、控制字符，并做 URL origin 二次断言）
    if auth::is_safe_next(&location) {
        location
    } else {
        "/".into()
    }
}

fn urlencode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

fn require_permission(sess: &Session) -> std::result::Result<(), Response> {
    if sess.perms.iter().any(|p| p == VIEW_PERM) {
        Ok(())
    } else {
        Err(error_response(
            StatusCode::FORBIDDEN,
            "forbidden",
            &format!("缺少权限：{VIEW_PERM}"),
        ))
    }
}


/// 获取扫描并发许可（最多等 3s），超时返回 503。
async fn acquire_scan(state: &AppState) -> std::result::Result<tokio::sync::OwnedSemaphorePermit, ApiError> {
    let sem = state.scan_sem.clone();
    match tokio::time::timeout(std::time::Duration::from_secs(3), sem.acquire_owned()).await {
        Ok(Ok(permit)) => Ok(permit),
        Ok(Err(_)) => Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "busy", "服务不可用")),
        Err(_) => Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "busy", "扫描繁忙，请稍后重试")),
    }
}

/// 刷新冷却：同一 key 在 60s 内只允许强制刷新一次；若在冷却期则返回 false（忽略 refresh，走缓存）。
fn allow_refresh(state: &AppState, key: &str) -> bool {
    let now = std::time::Instant::now();
    let mut gate = state.refresh_gate.lock().unwrap_or_else(|e| e.into_inner());
    gate.retain(|_, t| now.duration_since(*t) < std::time::Duration::from_secs(60));
    if gate.contains_key(key) {
        return false;
    }
    if gate.len() >= 1000 {
        gate.clear();
    }
    gate.insert(key.to_string(), now);
    true
}

fn assert_chain(input: &str) -> std::result::Result<ChainInfo, ApiError> {
    resolve_chain(input).map_err(ApiError::from)
}

fn normalize_address(input: &str) -> std::result::Result<String, ApiError> {
    let raw = input.trim();
    if !is_address(raw) {
        return Err(ApiError::bad_input(format!(
            "非法地址 '{input}'（需要 0x 开头的 40 位十六进制）"
        )));
    }
    Ok(raw.to_ascii_lowercase())
}

fn normalize_tx_hash(input: &str) -> std::result::Result<String, ApiError> {
    let raw = input.trim();
    if !is_tx_hash(raw) {
        return Err(ApiError::bad_input(format!(
            "非法交易哈希 '{input}'（需要 0x 开头的 64 位十六进制）"
        )));
    }
    Ok(raw.to_ascii_lowercase())
}

fn etherscan_for(cfg: &Config, chain: &ChainInfo) -> Option<crate::client::EtherscanClient> {
    let keys = cfg.keys();
    (!keys.is_empty()).then(|| crate::client::EtherscanClient::new(keys, chain.chain_id))
}

fn bool_refresh(value: Option<&str>) -> bool {
    matches!(value.map(|v| v.to_ascii_lowercase()), Some(v) if v == "1" || v == "true" || v == "yes")
}

// ---------------------------------------------------------------- auth gate

/// 全站门禁 + `?_ws=` 落地换票。
pub async fn gate(State(state): State<AppState>, mut req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();

    // 健康检查与认证端点在各自 handler 内自行处理
    if path == "/api/health" || path.starts_with("/api/auth/") {
        return next.run(req).await;
    }

    // API：必须持有有效会话（含 wsid 回查）与权限键
    if path.starts_with("/api/") {
        let Some(sess) = auth::resolve_session(&state, req.headers()).await else {
            return error_response(StatusCode::UNAUTHORIZED, "unauthorized", "请先登录工作台");
        };
        if let Err(resp) = require_permission(&sess) {
            return resp;
        }
        req.extensions_mut().insert(sess);
        return next.run(req).await;
    }

    // _ws 落地（仅 GET）：验签 + 消费 jti + 建会话 + 去掉 query 后 302
    if req.method() == Method::GET {
        if let Some(ticket) = query_param(req.uri(), "_ws") {
            if !ticket.trim().is_empty() {
                let deny = || {
                    Response::builder()
                        .status(StatusCode::UNAUTHORIZED)
                        .header("content-type", "text/html; charset=utf-8")
                        .header("cache-control", "no-store")
                        .body(Body::from(
                            "<!doctype html><meta charset=\"utf-8\"><title>登录令牌无效</title><p style=\"font:15px system-ui;padding:32px\">登录令牌无效或已过期，请从工作台重新进入。</p>",
                        ))
                        .unwrap_or_else(|_| error_response(StatusCode::UNAUTHORIZED, "unauthorized", "invalid ticket"))
                };
                match auth::verify_workspace_token(&state, &ticket) {
                    Ok(payload) => {
                        if !auth::consume_jti(&state, &payload.jti, payload.exp) {
                            return deny();
                        }
                        let session = auth::issue_session(&state, &payload);
                        let value = auth::sign_session(&state, &session);
                        let cookie = auth::session_cookie(&state, &value);
                        return redirect(&clean_local_path(req.uri()), Some(&cookie));
                    }
                    Err(_) => return deny(),
                }
            }
        }
    }

    // 静态资源无需登录（HTML 入口仍受门禁保护）
    if path.starts_with("/assets/")
        || path == "/favicon.svg"
        || path == "/favicon.ico"
        || path == "/robots.txt"
        || path == "/manifest.webmanifest"
    {
        return next.run(req).await;
    }

    // 页面：要求有效会话；未登录送工作台登录页
    if auth::resolve_session(&state, req.headers()).await.is_some() {
        return next.run(req).await;
    }
    let return_to = format!("{}/go/{}", state.workspace_url, auth::APP_CODE);
    let location = format!(
        "{}/login?return_to={}",
        state.workspace_url,
        urlencode(&return_to)
    );
    redirect(&location, None)
}

// ---------------------------------------------------------------- auth routes

pub async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "service": "scanevm" }))
}

pub async fn auth_sso(State(state): State<AppState>, uri: Uri) -> Response {
    let Some(ticket) = query_param(&uri, "_ws").filter(|s| !s.trim().is_empty()) else {
        return error_response(StatusCode::BAD_REQUEST, "bad_input", "缺少 _ws 令牌");
    };
    let payload = match auth::verify_workspace_token(&state, &ticket) {
        Ok(p) => p,
        Err(msg) => return error_response(StatusCode::UNAUTHORIZED, "unauthorized", &msg),
    };
    if !auth::consume_jti(&state, &payload.jti, payload.exp) {
        return error_response(StatusCode::UNAUTHORIZED, "unauthorized", "令牌已使用");
    }
    let session = auth::issue_session(&state, &payload);
    let cookie = auth::session_cookie(&state, &auth::sign_session(&state, &session));
    let body = json!({
        "ok": true,
        "user": {
            "id": payload.sub,
            "email": payload.email,
            "displayName": payload.display_name,
        },
        "perms": payload.perms,
        "appCode": auth::APP_CODE,
        "workspaceUrl": state.workspace_url,
    });
    let text = serde_json::to_string(&body).unwrap_or_else(|_| "{}".into());
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store")
        .header(header::SET_COOKIE, cookie)
        .body(Body::from(text))
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal", "response error"))
}

pub async fn auth_me(State(state): State<AppState>, headers: HeaderMap) -> Response {
    match auth::resolve_session(&state, &headers).await {
        Some(sess) => json_ok(json!({
            "user": { "id": sess.sub, "email": sess.email, "displayName": sess.display_name },
            "perms": sess.perms,
            "appCode": auth::APP_CODE,
            "workspaceUrl": state.workspace_url,
        })),
        None => json_ok(json!({
            "user": null,
            "perms": [],
            "appCode": auth::APP_CODE,
            "workspaceUrl": state.workspace_url,
        })),
    }
}

pub async fn auth_logout_post(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(raw) = auth::read_session_cookie(&headers) {
        if let Ok(sess) = auth::verify_session(&state, &raw) {
            auth::mark_inactive(&state, &sess.wsid);
        }
    }
    let clear = auth::clear_cookie(&state);
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store")
        .header(header::SET_COOKIE, clear)
        .body(Body::from(r#"{"ok":true}"#))
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal", "response error"))
}

pub async fn auth_logout_get(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let Some(lt) = query_param(&uri, "lt").filter(|s| !s.trim().is_empty()) else {
        return error_response(StatusCode::BAD_REQUEST, "bad_input", "缺少登出票据");
    };
    let ticket = match auth::verify_logout_ticket(&state, &lt) {
        Ok(t) => t,
        Err(msg) => return error_response(StatusCode::UNAUTHORIZED, "unauthorized", &msg),
    };
    let local = auth::read_session_cookie(&headers)
        .and_then(|raw| auth::verify_session(&state, &raw).ok());
    let matches = match &local {
        None => true,
        Some(sess) => sess.wsid == ticket.wsid,
    };
    // 仅在匹配时失效本地会话缓存（避免跨用户 DoS）；票据 wsid 始终失效
    if matches {
        if let Some(sess) = &local {
            auth::mark_inactive(&state, &sess.wsid);
        }
    }
    auth::mark_inactive(&state, &ticket.wsid);
    let location = format!("{}{}", state.workspace_url, ticket.next);
    let clear = auth::clear_cookie(&state);
    redirect(&location, matches.then_some(clear.as_str()))
}

// ---------------------------------------------------------------- API v1

pub async fn v1_chains() -> Response {
    let chains: Vec<Value> = CHAINS
        .iter()
        .map(|c| {
            json!({
                "id": c.chain_id,
                "name": c.name,
                "title": c.title,
                "aliases": c.aliases,
                "testnet": c.is_testnet,
                "explorer": c.explorer_url,
                "sources": c.sources.iter().map(|p| p.as_str()).collect::<Vec<_>>(),
            })
        })
        .collect();
    json_ok(json!({ "chains": chains }))
}

#[derive(Deserialize)]
pub struct TargetQuery {
    q: Option<String>,
    chain: Option<String>,
}

enum TargetKind {
    Address(String),
    Tx(String),
}

fn parse_target(
    raw_q: &str,
    chain_param: Option<&str>,
) -> std::result::Result<(ChainInfo, TargetKind), ApiError> {
    let raw = raw_q.trim();
    if raw.is_empty() {
        return Err(ApiError::bad_input("缺少查询内容"));
    }

    let mut value = raw.to_string();
    let mut explicit_chain: Option<ChainInfo> = None;

    // `ethereum:0x...` / `1:0x...` 前缀形式
    if let Some((left, right)) = raw.split_once(':') {
        let right = right.trim();
        if !left.trim().is_empty()
            && (is_address(right) || is_tx_hash(right))
            && !left.starts_with("http")
        {
            if let Ok(chain) = resolve_chain(left.trim()) {
                explicit_chain = Some(chain);
                value = right.to_string();
            }
        }
    }

    let chain_from_param = || -> std::result::Result<ChainInfo, ApiError> {
        match chain_param.map(str::trim).filter(|s| !s.is_empty()) {
            Some(c) => assert_chain(c),
            None => assert_chain("ethereum"),
        }
    };

    // 浏览器地址栏 / explorer 链接
    if value.starts_with("http://") || value.starts_with("https://") {
        let u = url::Url::parse(&value).map_err(|_| ApiError::bad_input("链接格式非法"))?;
        if !matches!(u.scheme(), "http" | "https") || !u.username().is_empty() || u.password().is_some() {
            return Err(ApiError::bad_input("只接受不含用户信息的 http(s) 链接"));
        }
        let host = u.host_str().unwrap_or("").to_ascii_lowercase();
        let host_clean = host.strip_prefix("www.").unwrap_or(&host).to_string();
        let mut site_chain: Option<ChainInfo> = None;
        for c in CHAINS {
            if c.explorer_url.is_empty() {
                continue;
            }
            if let Ok(eu) = url::Url::parse(c.explorer_url) {
                let eh = eu.host_str().unwrap_or("").to_ascii_lowercase();
                let eh_clean = eh.strip_prefix("www.").unwrap_or(&eh);
                if host_clean == eh_clean || host_clean.ends_with(&format!(".{eh_clean}")) {
                    site_chain = Some(*c);
                    break;
                }
            }
        }
        let segs: Vec<&str> = u.path().split('/').filter(|s| !s.is_empty()).collect();
        let mut found: Option<TargetKind> = None;
        for i in 0..segs.len() {
            match segs[i].to_ascii_lowercase().as_str() {
                "address" | "token" => {
                    if let Some(v) = segs.get(i + 1) {
                        let cleaned = v.trim();
                        if is_address(cleaned) {
                            found = Some(TargetKind::Address(cleaned.to_ascii_lowercase()));
                            break;
                        }
                    }
                }
                "tx" => {
                    if let Some(v) = segs.get(i + 1) {
                        let cleaned = v.trim();
                        if is_tx_hash(cleaned) {
                            found = Some(TargetKind::Tx(cleaned.to_ascii_lowercase()));
                            break;
                        }
                    }
                }
                _ => {}
            }
        }
        let Some(kind) = found else {
            return Err(ApiError::bad_input(
                "无法从链接中识别地址或交易哈希（支持 /address/、/token/、/tx/）",
            ));
        };
        let chain = explicit_chain
            .or(site_chain)
            .map(Ok)
            .unwrap_or_else(chain_from_param)?;
        return Ok((chain, kind));
    }

    let chain = explicit_chain.map(Ok).unwrap_or_else(chain_from_param)?;
    let trimmed = value.trim();
    if is_address(trimmed) {
        return Ok((chain, TargetKind::Address(trimmed.to_ascii_lowercase())));
    }
    if is_tx_hash(trimmed) {
        return Ok((chain, TargetKind::Tx(trimmed.to_ascii_lowercase())));
    }
    Err(ApiError::bad_input(
        "请输入合约地址、交易哈希或区块浏览器链接",
    ))
}

pub async fn v1_target(
    Extension(_sess): Extension<Session>,
    Query(q): Query<TargetQuery>,
) -> std::result::Result<Response, ApiError> {
    let raw = q.q.unwrap_or_default();
    let (chain, kind) = parse_target(&raw, q.chain.as_deref())?;
    let (address, tx, target_value) = match kind {
        TargetKind::Address(addr) => {
            let cs = checksum(&addr);
            (Some(cs.clone()), None::<String>, format!("{}:{}", chain.name, cs))
        }
        TargetKind::Tx(hash) => (
            None,
            Some(hash.clone()),
            format!("{}:{}", chain.name, hash),
        ),
    };
    Ok(json_ok(json!({
        "target": target_value,
        "chain_id": chain.chain_id,
        "chain": chain.name,
        "address": address,
        "tx": tx,
        "path": null,
        "lines": null,
    })))
}

pub async fn v1_tx(
    State(state): State<AppState>,
    Extension(_sess): Extension<Session>,
    Path((chain_s, hash_s)): Path<(String, String)>,
) -> std::result::Result<Response, ApiError> {
    let chain = assert_chain(&chain_s)?;
    let hash = normalize_tx_hash(&hash_s)?;
    let _permit = acquire_scan(&state).await?;
    let cfg = Config::load();
    let es = etherscan_for(&cfg, &chain);
    let reader = Reader::new(chain, es.as_ref(), false);
    let trace = trace_tx(&reader, &chain, &hash, None, false)
        .await
        .map_err(ApiError::from)?;
    let value = serde_json::to_value(&trace)
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))?;
    Ok(json_ok(value))
}

pub async fn v1_contract(
    State(state): State<AppState>,
    Extension(_sess): Extension<Session>,
    Path((chain_s, addr_s)): Path<(String, String)>,
    Query(params): Query<Vec<(String, String)>>,
) -> std::result::Result<Response, ApiError> {
    let chain = assert_chain(&chain_s)?;
    let address = normalize_address(&addr_s)?;
    let want_refresh = params.iter().any(|(k, v)| k == "refresh" && bool_refresh(Some(v)));
    let refresh = want_refresh && allow_refresh(&state, &format!("contract|{}|{}", chain.chain_id, address));
    let _permit = acquire_scan(&state).await?;
    let cfg = Config::load();
    let es = etherscan_for(&cfg, &chain);
    let reader = Reader::new(chain, es.as_ref(), refresh);
    let fetcher = Fetcher::new(chain, &reader, es.as_ref(), refresh);

    let root = fetcher.fetch(&address).await;
    let root_val = serde_json::to_value(report_json(&root))
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))?;

    let resolution_result = resolve_given(&reader, root.source.as_ref(), &address).await;
    let resolution_out = match &resolution_result {
        Ok(r) => serde_json::to_value(resolve_json(r, &chain, &address))
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))?,
        Err(_) => Value::Null,
    };

    let mut implementations: Vec<Value> = Vec::new();
    if let Ok(res) = &resolution_result {
        if res.is_multi_facet() {
            if let Some(facets) = &res.facets {
                let addrs: Vec<String> = facets.facets.iter().map(|f| f.address.clone()).collect();
                let fetcher_ref = &fetcher;
                let reports = run_limited(addrs, 4, |a| async move {
                    fetcher_ref.fetch(&a).await
                })
                .await;
                for report in &reports {
                    let v = serde_json::to_value(report_json(report)).map_err(|e| {
                        ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string())
                    })?;
                    implementations.push(v);
                }
            }
        } else if let Some(imp) = &res.implementation {
            let report = fetcher.fetch(imp).await;
            let v = serde_json::to_value(report_json(&report)).map_err(|e| {
                ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string())
            })?;
            implementations.push(v);
        }
    }

    Ok(json_ok(json!({
        "root": root_val,
        "resolution": resolution_out,
        "implementations": implementations,
    })))
}

fn code_response(chain: &ChainInfo, address: &str, code: &[u8]) -> Value {
    let delegation = (code.len() == 23 && code.starts_with(&[0xef, 0x01, 0x00]))
        .then(|| checksum(&format!("0x{}", to_hex(&code[3..]))));
    json!({
        "chain_id": chain.chain_id,
        "address": checksum(address),
        "codehash": (!code.is_empty()).then(|| keccak_hex(code)),
        "size": code.len(),
        "delegation": delegation,
        "code": format!("0x{}", to_hex(code)),
    })
}

pub async fn v1_code(
    State(state): State<AppState>,
    Extension(_sess): Extension<Session>,
    Path((chain_s, addr_s)): Path<(String, String)>,
) -> std::result::Result<Response, ApiError> {
    let chain = assert_chain(&chain_s)?;
    let address = normalize_address(&addr_s)?;
    let _permit = acquire_scan(&state).await?;
    let cfg = Config::load();
    let es = etherscan_for(&cfg, &chain);
    let reader = Reader::new(chain, es.as_ref(), false);
    let code = reader.code(&address).await.map_err(ApiError::from)?;
    Ok(json_ok(code_response(&chain, &address, &code)))
}

pub async fn v1_bundle(
    State(state): State<AppState>,
    Extension(_sess): Extension<Session>,
    Path((chain_s, addr_s)): Path<(String, String)>,
) -> std::result::Result<Response, ApiError> {
    let chain = assert_chain(&chain_s)?;
    let address = normalize_address(&addr_s)?;
    let _permit = acquire_scan(&state).await?;
    let cfg = Config::load();
    let es = etherscan_for(&cfg, &chain);
    let reader = Reader::new(chain, es.as_ref(), false);
    let fetcher = Fetcher::new(chain, &reader, es.as_ref(), false);
    let report = fetcher.fetch(&address).await;

    let status = report.status;
    let code = report.code.clone();
    let report_val = serde_json::to_value(report_json(&report))
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))?;
    let meta = report_val
        .get("source")
        .and_then(|s| s.get("meta"))
        .cloned()
        .unwrap_or(Value::Null);

    let stored = report.into_source().map_err(ApiError::from)?;
    let fetched = &stored.fetched;
    let main_path = fetched.target.as_ref().map(|t| t.path.as_str());
    let paths: Vec<&str> = fetched.sources.iter().map(|(p, _)| p.as_str()).collect();
    let disk = crate::util::assign_disk_paths(&paths);
    let files: Vec<Value> = fetched
        .sources
        .iter()
        .zip(disk)
        .map(|((path, content), file)| {
            json!({
                "path": path,
                "file": file,
                "main": main_path == Some(path.as_str()),
                "content": content,
            })
        })
        .collect();
    let status_val = serde_json::to_value(status).unwrap_or_else(|_| json!("fetched"));
    Ok(json_ok(json!({
        "status": status_val,
        "code": code,
        "meta": meta,
        "files": files,
    })))
}

pub async fn v1_abi(
    State(_state): State<AppState>,
    Extension(_sess): Extension<Session>,
    Path((chain_s, addr_s)): Path<(String, String)>,
) -> std::result::Result<Response, ApiError> {
    let chain = assert_chain(&chain_s)?;
    let address = normalize_address(&addr_s)?;
    let cfg = Config::load();
    let es = etherscan_for(&cfg, &chain);
    let reader = Reader::new(chain, es.as_ref(), false);
    let fetcher = Fetcher::new(chain, &reader, es.as_ref(), false);
    let report = fetcher.fetch(&address).await;
    let stored = report.into_source().map_err(ApiError::from)?;
    match stored.fetched.abi {
        Some(abi) => Ok(json_ok(json!({ "abi": abi }))),
        None => Err(ApiError::new(StatusCode::NOT_FOUND, "no_abi", "该合约源码没有附带 ABI")),
    }
}

#[derive(Deserialize)]
pub struct AnalysisQuery {
    refresh: Option<String>,
}

fn analysis_cache_key(chain_id: u64, address: &str, codehash: &str) -> String {
    let short: String = codehash.trim_start_matches("0x").chars().take(12).collect();
    format!("analysis|{chain_id}|{}|{short}", address.to_ascii_lowercase())
}

pub async fn v1_analysis_get(
    State(state): State<AppState>,
    Extension(_sess): Extension<Session>,
    Path((chain_s, addr_s)): Path<(String, String)>,
    Query(q): Query<AnalysisQuery>,
) -> std::result::Result<Response, ApiError> {
    let chain = assert_chain(&chain_s)?;
    let address = normalize_address(&addr_s)?;
    let _permit = acquire_scan(&state).await?;
    let cfg = Config::load();
    let es = etherscan_for(&cfg, &chain);
    let reader = Reader::new(chain, es.as_ref(), false);
    let code = reader.code(&address).await.map_err(ApiError::from)?;
    if code.is_empty() {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "not_found",
            "该地址没有合约代码",
        ));
    }
    let codehash = keccak_hex(&code);
    let cache = Cache::new(false);
    let key = analysis_cache_key(chain.chain_id, &address, &codehash);
    let want_refresh = bool_refresh(q.refresh.as_deref());
    let refresh = want_refresh
        && allow_refresh(&state, &format!("analysis|{}|{}", chain.chain_id, codehash));
    if !refresh {
        if let Some(raw) = cache.get(&key) {
            if let Ok(value) = serde_json::from_str::<Value>(&raw) {
                return Ok(json_ok(value));
            }
        }
    }

    // evmole 是 CPU 密集型同步计算，放阻塞线程池执行，避免饿死 async 运行时
    let code_for_analysis = code.clone();
    let info = tokio::task::spawn_blocking(move || {
        evmole::contract_info(
            evmole::ContractInfoArgs::new(&code_for_analysis)
                .with_selectors()
                .with_arguments()
                .with_state_mutability()
                .with_storage()
                .with_metadata()
                .with_proxy(),
        )
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", format!("analysis task failed: {e}")))?;
    let reading = json!({ "evmole": EVMOLE_VERSION, "info": info });
    let kept_at = now_rfc3339();
    let body = json!({
        "chain_id": chain.chain_id,
        "address": checksum(&address),
        "codehash": codehash,
        "reading": reading,
        "kept_at": kept_at,
    });
    if let Ok(serialized) = serde_json::to_string(&body) {
        cache.put(&key, &serialized, None);
    }
    Ok(json_ok(body))
}

#[derive(Deserialize)]
pub struct DecompileQuery {
    refresh: Option<String>,
}

fn decompile_cache_key(chain_id: u64, address: &str, codehash: &str) -> String {
    let short: String = codehash.trim_start_matches("0x").chars().take(12).collect();
    format!("decompiled_v2|{chain_id}|{}|{short}", address.to_ascii_lowercase())
}

/// 未验证合约的服务端反编译（evmole CFG + 符号执行，输出 Solidity 伪代码）。
pub async fn v1_decompile(
    State(state): State<AppState>,
    Extension(_sess): Extension<Session>,
    Path((chain_s, addr_s)): Path<(String, String)>,
    Query(q): Query<DecompileQuery>,
) -> std::result::Result<Response, ApiError> {
    let chain = assert_chain(&chain_s)?;
    let address = normalize_address(&addr_s)?;
    let cfg = Config::load();
    let es = etherscan_for(&cfg, &chain);
    let reader = Reader::new(chain, es.as_ref(), false);
    let code = reader.code(&address).await.map_err(ApiError::from)?;
    if code.is_empty() {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "not_found",
            "该地址没有合约代码",
        ));
    }
    // 极端大字节码保护（EVM 上限 24KB，给足余量；避免分析器内存/CPU 放大）
    if code.len() > 131_072 {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "bad_input",
            "合约字节码过大，超出反编译上限",
        ));
    }
    let codehash = keccak_hex(&code);
    if codehash.len() != 66 || !codehash[2..].bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal",
            "codehash 计算异常",
        ));
    }
    let cache = Cache::new(false);
    let key = decompile_cache_key(chain.chain_id, &address, &codehash);
    let want_refresh = bool_refresh(q.refresh.as_deref());
    let refresh = want_refresh
        && allow_refresh(&state, &format!("decompile|{}|{}", chain.chain_id, codehash));
    if !refresh {
        if let Some(raw) = cache.get(&key) {
            if let Ok(mut value) = serde_json::from_str::<Value>(&raw) {
                // 缓存只按 codehash 键控；同一字节码可能部署在多链/多地址，
                // 命中缓存时必须用当前请求的 chain_id / address 覆盖响应字段。
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("chain_id".into(), json!(chain.chain_id));
                    obj.insert("address".into(), json!(checksum(&address)));
                    obj.insert("codehash".into(), json!(codehash));
                }
                return Ok(json_ok(value));
            }
        }
    }

    // 1) 先用 evmole 提取函数选择器（不占扫描信号量，纯本地）
    let code_for_sels = code.clone();
    let selectors = tokio::task::spawn_blocking(move || {
        let info = evmole::contract_info(
            evmole::ContractInfoArgs::new(&code_for_sels)
                .with_selectors()
                .with_state_mutability(),
        );
        info.functions
            .unwrap_or_default()
            .iter()
            .map(|f| format!("0x{}", f.selector.iter().map(|b| format!("{b:02x}")).collect::<String>()))
            .collect::<Vec<String>>()
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", format!("selector task failed: {e}")))?;

    // 2) 4byte 名字解析：不占用扫描信号量，失败静默忽略
    let names = decompile::lookup_signatures(&selectors).await;

    // 3) CPU 密集反编译：仅在此时占用扫描并发许可
    let _permit = acquire_scan(&state).await?;
    let chain_name = chain.name.to_string();
    let chain_id = chain.chain_id;
    let address_clone = address.clone();
    let codehash_clone = codehash.clone();
    let code_for_dec = code.clone();
    let result = tokio::task::spawn_blocking(move || {
        decompile::decompile_contract(
            &code_for_dec,
            &chain_name,
            chain_id,
            &checksum(&address_clone),
            &codehash_clone,
            &names,
        )
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", format!("decompile task failed: {e}")))?;

    let kept_at = now_rfc3339();
    let body = json!({
        "chain_id": chain.chain_id,
        "address": checksum(&address),
        "codehash": codehash,
        "solidity": result.text,
        "functions": result.functions,
        "blocks": result.blocks,
        "notes": result.notes,
        "kept_at": kept_at,
    });
    if let Ok(serialized) = serde_json::to_string(&body) {
        cache.put(&key, &serialized, None);
    }
    Ok(json_ok(body))
}

// ---------------------------------------------------------------- static SPA

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let h = (bytes[i + 1] as char).to_digit(16)?;
            let l = (bytes[i + 2] as char).to_digit(16)?;
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn mime_for(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn read_safe_static(static_dir: &PathBuf, rel: &str) -> std::result::Result<Option<Vec<u8>>, ()> {
    let mut parts: Vec<&str> = Vec::new();
    for seg in rel.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." || seg.contains('\\') || seg.contains('\0') {
            return Err(());
        }
        parts.push(seg);
    }
    let mut path = static_dir.clone();
    for p in parts {
        path.push(p);
    }
    match std::fs::read(&path) {
        Ok(data) => Ok(Some(data)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.kind() == std::io::ErrorKind::IsADirectory => Ok(None),
        Err(_) => Err(()),
    }
}

pub async fn spa_handler(State(state): State<AppState>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if path.starts_with("/api/") {
        return error_response(StatusCode::NOT_FOUND, "not_found", "未知接口");
    }
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return error_response(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed", "只支持 GET");
    }
    let Some(decoded) = percent_decode(path.trim_start_matches('/')) else {
        return error_response(StatusCode::BAD_REQUEST, "bad_input", "路径编码非法");
    };
    let rel = if decoded.is_empty() {
        "index.html".to_string()
    } else {
        decoded
    };
    let wants_index = rel == "index.html";

    let data = match read_safe_static(&state.static_dir, &rel) {
        Ok(Some(data)) => Some(data),
        Ok(None) => None,
        Err(()) => {
            return error_response(StatusCode::FORBIDDEN, "forbidden", "非法路径");
        }
    };

    let (body_bytes, served_path) = match data {
        Some(d) => (d, rel.clone()),
        None if rel.starts_with("assets/") => {
            return error_response(StatusCode::NOT_FOUND, "not_found", "资源不存在");
        }
        None => match read_safe_static(&state.static_dir, "index.html") {
            Ok(Some(idx)) => (idx, "index.html".to_string()),
            _ => {
                return Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .header("content-type", "text/plain; charset=utf-8")
                    .body(Body::from("前端构建产物不存在（请先执行 web 目录的 npm run build）"))
                    .unwrap_or_else(|_| error_response(StatusCode::NOT_FOUND, "not_found", "frontend missing"));
            }
        },
    };

    let cache = if served_path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else if served_path.ends_with(".html") || wants_index {
        "no-cache"
    } else {
        "public, max-age=3600"
    };
    let is_head = req.method() == Method::HEAD;
    let content_len = body_bytes.len();
    let builder = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", mime_for(&served_path))
        .header("content-length", content_len.to_string())
        .header("cache-control", cache)
        .header("x-content-type-options", "nosniff")
        .header("x-frame-options", "DENY")
        .header("referrer-policy", "no-referrer")
        .header("x-robots-tag", "noindex, nofollow")
        .header(
            "content-security-policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'",
        );
    let body = if is_head { Body::empty() } else { Body::from(body_bytes) };
    builder
        .body(body)
        .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal", "response error"))
}

// keep `Resolution` imported for type documentation / future use; suppress unused warning
#[allow(dead_code)]
fn _resolution_marker(_r: &Resolution) {}
#[allow(dead_code)]
fn _scan_result_marker(_r: ScanResult<()>) {}
#[allow(dead_code)]
fn _status_marker(_s: Status) {}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_target_handles_addresses_hashes_links_and_prefixes() {
        let addr = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
        let (chain, kind) = parse_target(addr, None).expect("address on default chain");
        assert_eq!(chain.chain_id, 1);
        match kind {
            TargetKind::Address(a) => assert_eq!(a, addr.to_ascii_lowercase()),
            _ => panic!("expected address"),
        }

        let (chain2, kind2) = parse_target("bsc:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", None)
            .expect("chain prefix");
        assert_eq!(chain2.chain_id, 56);
        assert!(matches!(kind2, TargetKind::Address(_)));

        let tx = "0xF1AC0A1EB1D2743824C4B87C1F089ED2F68843521F0CC131910A3FDB21DBB0F3";
        let (_, kind3) = parse_target(tx, Some("ethereum")).expect("tx hash");
        match kind3 {
            TargetKind::Tx(h) => assert_eq!(h, tx.to_ascii_lowercase()),
            _ => panic!("expected tx"),
        }

        let link = format!(
            "https://etherscan.io/address/{addr}#code"
        );
        let (chain4, kind4) = parse_target(&link, None).expect("explorer link");
        assert_eq!(chain4.chain_id, 1);
        assert!(matches!(kind4, TargetKind::Address(_)));

        let txlink = format!(
            "https://bscscan.com/tx/{tx}"
        );
        let (chain5, kind5) = parse_target(&txlink, None).expect("tx link");
        assert_eq!(chain5.chain_id, 56);
        assert!(matches!(kind5, TargetKind::Tx(_)));

        let txprefix = format!("arb:{tx}");
        let (chain6, kind6) = parse_target(&txprefix, None).expect("arb tx prefix");
        assert_eq!(chain6.chain_id, 42161);
        assert!(matches!(kind6, TargetKind::Tx(_)));

        assert!(parse_target("not-an-address", None).is_err());
        assert!(parse_target("https://etherscan.io/address/0x1234", None).is_err());
        assert!(parse_target("", None).is_err());
    }

    #[test]
    fn clean_local_path_strips_ws_and_rejects_invalid() {
        let uri: Uri = "/chat?foo=1&_ws=abc&bar=2".parse().unwrap();
        assert_eq!(clean_local_path(&uri), "/chat?foo=1&bar=2");
        let uri2: Uri = "/?foo=1&_ws=abc".parse().unwrap();
        assert_eq!(clean_local_path(&uri2), "/?foo=1");
        let uri3: Uri = "/path".parse().unwrap();
        assert_eq!(clean_local_path(&uri3), "/path");
        let uri4: Uri = "/\\evil.com?_ws=x".parse().unwrap();
        assert_eq!(clean_local_path(&uri4), "/");
        let uri5: Uri = "//evil.com?_ws=x".parse().unwrap();
        assert_eq!(clean_local_path(&uri5), "/");
    }

    #[test]
    fn refresh_cooldown_blocks_rapid_repeat() {
        let state = super::super::build_state_for_tests();
        assert!(allow_refresh(&state, "contract|1|abc"), "first refresh allowed");
        assert!(!allow_refresh(&state, "contract|1|abc"), "second within 60s blocked");
        assert!(allow_refresh(&state, "contract|1|other"), "different key allowed");
    }

    #[test]
    fn percent_decode_and_mime() {
        assert_eq!(percent_decode("assets/a%20b.js").as_deref(), Some("assets/a b.js"));
        assert_eq!(percent_decode("bad%ZZ"), None);
        assert_eq!(mime_for("x.js"), "text/javascript; charset=utf-8");
        assert_eq!(mime_for("x.css"), "text/css; charset=utf-8");
        assert_eq!(mime_for("x.html"), "text/html; charset=utf-8");
    }

    #[test]
    fn code_response_shapes_delegation() {
        let chain = crate::chains::resolve_chain("ethereum").unwrap();
        let code = [0xef, 0x01, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
        let out = code_response(&chain, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", &code);
        assert_eq!(out["size"], 23);
        assert!(out["delegation"].as_str().unwrap().starts_with("0x"));
    }
}
