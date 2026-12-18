//! scanevm Web 服务（自定义 Rust API + SPA 托管 + 工作台 SSO）。
//!
//! 环境变量：
//!   WS_SSO_SECRET            必需（≥32 字符），与工作台 / 其它业务站一致
//!   WS_INTERNAL_SECRET       内部接口密钥，留空回落 WS_SSO_SECRET
//!   WS_WORKSPACE_URL         工作台对外地址（默认 https://workspace.timeminer.cc）
//!   WS_WORKSPACE_INTERNAL_URL 工作台内网地址（默认 http://127.0.0.1:3300）
//!   COOKIE_SECURE            默认 true；本地 http 调试才设 false
//!   WS_SESSION_EPOCH         会话代际（默认 "0"）
//!   SCANEVM_HOST / SCANEVM_PORT / SCANEVM_STATIC_DIR / SCANEVM_CACHE_DIR
//!   ETHERSCAN_API_KEYS       可选的 Etherscan key 池（提高 provider 覆盖）

pub mod auth;
pub mod handlers;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use axum::extract::DefaultBodyLimit;
use axum::http::StatusCode;
use axum::middleware;
use axum::routing::{any, get, post};
use axum::Router;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

#[derive(Clone, Debug)]
pub struct WsCacheEntry {
    pub expires: Instant,
    pub active: bool,
    pub pv: Option<i64>,
}

/// 4byte 单条签名缓存（按 `kind|selector` 键控，有界 TTL）。
#[derive(Clone, Debug)]
pub struct LookupCacheEntry {
    pub expires: Instant,
    pub names: Vec<String>,
}

#[derive(Clone)]
pub struct AppState {
    /// 仅用于回调工作台内部 session-validate 的短超时 client。
    pub http: reqwest::Client,
    /// 上游公开服务（4byte 签名库等）使用的独立 client，超时长于内部回查。
    pub upstream: reqwest::Client,
    pub static_dir: PathBuf,
    pub workspace_url: String,
    pub workspace_internal_url: String,
    pub sso_secret: String,
    pub internal_secret: String,
    pub cookie_secure: bool,
    pub epoch: String,
    pub wsid_cache: Arc<Mutex<HashMap<String, WsCacheEntry>>>,
    pub consumed_jti: Arc<Mutex<HashMap<String, i64>>>,
    /// 刷新冷却：同一合约/分析在 60s 内只允许强制刷新一次，避免被用来放大上游消耗。
    pub refresh_gate: Arc<Mutex<HashMap<String, Instant>>>,
    /// 限制并发扫描，避免一个页面打开大量合约时打满上游与内存。
    pub scan_sem: Arc<Semaphore>,
    /// 4byte 签名查询的单条缓存（有界，6h TTL；不缓存未命中）。
    pub lookup_cache: Arc<Mutex<HashMap<String, LookupCacheEntry>>>,
    /// 限制并发 4byte 查询，避免把上游打到限流/封 IP。
    pub lookup_sem: Arc<Semaphore>,
    /// 限制并发内部反编译（每个任务会拉起一个 Node runner 进程）。
    pub decompile_sem: Arc<Semaphore>,
    /// 单次内部反编译（含两轮 lookup + worker）总超时。
    pub decompile_timeout_ms: u64,
    /// Node 反编译 runner 与 worker bootstrap 脚本路径。
    pub decompile_runner: PathBuf,
    pub decompile_bootstrap: PathBuf,
    /// Node 可执行文件名（默认 `node`）。
    pub node_bin: String,
}

fn env_trim(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn cookie_secure_from_env() -> bool {
    match env_trim("COOKIE_SECURE") {
        Some(v) => !matches!(v.to_lowercase().as_str(), "false" | "0" | "no" | "off"),
        None => true,
    }
}

pub fn build_state() -> Result<AppState, String> {
    let sso_secret = env_trim("WS_SSO_SECRET")
        .ok_or_else(|| "WS_SSO_SECRET 未配置（至少 32 字符）".to_string())?;
    if sso_secret.len() < 32 {
        return Err("WS_SSO_SECRET 太短（至少 32 字符）".into());
    }
    // 内部调用密钥必须显式独立配置（禁止回落到 SSO 根密钥，避免 x-internal-secret
    // 泄露后可直接伪造会话/票据）。
    let internal_secret = env_trim("WS_INTERNAL_SECRET")
        .ok_or_else(|| "WS_INTERNAL_SECRET 未配置（必须独立配置，禁止回落 WS_SSO_SECRET）".to_string())?;
    if internal_secret.len() < 32 {
        return Err("WS_INTERNAL_SECRET 太短（至少 32 字符）".into());
    }
    if internal_secret == sso_secret {
        return Err("WS_INTERNAL_SECRET 不能与 WS_SSO_SECRET 相同（必须使用独立密钥）".into());
    }
    let workspace_url = env_trim("WS_WORKSPACE_URL")
        .unwrap_or_else(|| "https://workspace.timeminer.cc".to_string())
        .trim_end_matches('/')
        .to_string();
    let workspace_internal_url = env_trim("WS_WORKSPACE_INTERNAL_URL")
        .unwrap_or_else(|| "http://127.0.0.1:3300".to_string())
        .trim_end_matches('/')
        .to_string();
    let static_dir = env_trim("SCANEVM_STATIC_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("web/dist"));
    let epoch = env_trim("WS_SESSION_EPOCH").unwrap_or_else(|| "0".to_string());
    let decompile_concurrency = env_trim("SCANEVM_DECOMPILE_CONCURRENCY")
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(2);
    let decompile_timeout_ms = env_trim("SCANEVM_DECOMPILE_TIMEOUT_MS")
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| (5_000..=600_000).contains(v))
        .unwrap_or(90_000);
    let decompile_runner = env_trim("SCANEVM_DECOMPILE_RUNNER")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/app/server-dist/decompile-runner.mjs"));
    let decompile_bootstrap = env_trim("SCANEVM_DECOMPILE_BOOTSTRAP")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/app/server/decompile-worker-bootstrap.cjs"));
    let node_bin = env_trim("SCANEVM_NODE_BIN").unwrap_or_else(|| "node".to_string());
    let http = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(1))
        .timeout(std::time::Duration::from_secs(2))
        .user_agent(concat!("scanevm-api/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("HTTP client 初始化失败: {e}"))?;
    let upstream = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(std::time::Duration::from_secs(8))
        // 上游接口固定 https，不允许 30x（防被跳转到内网/其它主机）
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("scanevm-api/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("上游 HTTP client 初始化失败: {e}"))?;

    Ok(AppState {
        http,
        upstream,
        static_dir,
        workspace_url,
        workspace_internal_url,
        sso_secret,
        internal_secret,
        cookie_secure: cookie_secure_from_env(),
        epoch,
        wsid_cache: Arc::new(Mutex::new(HashMap::new())),
        consumed_jti: Arc::new(Mutex::new(HashMap::new())),
        refresh_gate: Arc::new(Mutex::new(HashMap::new())),
        scan_sem: Arc::new(Semaphore::new(8)),
        lookup_cache: Arc::new(Mutex::new(HashMap::new())),
        lookup_sem: Arc::new(Semaphore::new(4)),
        decompile_sem: Arc::new(Semaphore::new(decompile_concurrency)),
        decompile_timeout_ms,
        decompile_runner,
        decompile_bootstrap,
        node_bin,
    })
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(handlers::health))
        .route("/api/auth/sso", get(handlers::auth_sso))
        .route("/api/auth/me", get(handlers::auth_me))
        .route(
            "/api/auth/logout",
            get(handlers::auth_logout_get).post(handlers::auth_logout_post),
        )
        .route("/api/v1/chains", get(handlers::v1_chains))
        .route("/api/v1/target", get(handlers::v1_target))
        .route("/api/v1/tx/:chain/:hash", get(handlers::v1_tx))
        .route("/api/v1/contracts/:chain/:address", get(handlers::v1_contract))
        .route("/api/v1/contracts/:chain/:address/code", get(handlers::v1_code))
        .route("/api/v1/contracts/:chain/:address/bundle", get(handlers::v1_bundle))
        .route("/api/v1/contracts/:chain/:address/abi", get(handlers::v1_abi))
        // 只读分析接口：分析结果由服务端生成并缓存；不提供客户端写入（避免缓存投毒/磁盘 DoS）
        .route(
            "/api/v1/contracts/:chain/:address/analysis",
            get(handlers::v1_analysis_get),
        )
        // 4byte 签名查询代理（只读，后端校验/缓存，前端不直连外部域名）
        .route("/api/v1/lookup", post(handlers::v1_lookup))
        // 批量读存储槽默认值（slot reader state override，失败回退 getStorageAt）
        .route(
            "/api/v1/contracts/:chain/:address/storage-values",
            post(handlers::v1_storage_values),
        )
        // 内部服务接口：仅供 audit worker 等内网服务用 x-internal-secret 调用（nginx 屏蔽公网）；
        // 仅此路由放宽 body limit（默认仍 256KB），其余 /api/internal/* 未匹配路径强制 404（不走 SPA fallback）。
        .route(
            "/api/internal/decompile",
            post(handlers::internal_decompile).layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .route("/api/internal/*rest", any(handlers::internal_not_found))
        .fallback(handlers::spa_handler)
        .layer(DefaultBodyLimit::max(256 * 1024))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            handlers::gate,
        ))
        .with_state(state)
}

pub async fn run() -> Result<(), String> {
    let state = build_state()?;
    let host = env_trim("SCANEVM_HOST").unwrap_or_else(|| "127.0.0.1".to_string());
    let port: u16 = env_trim("SCANEVM_PORT")
        .unwrap_or_else(|| "8100".to_string())
        .parse()
        .map_err(|_| "SCANEVM_PORT 非法".to_string())?;
    let app = build_router(state.clone());
    let addr = format!("{host}:{port}");
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("监听 {addr} 失败: {e}"))?;
    println!(
        "[scanevm-api] listening on http://{addr} workspace={} static={}",
        state.workspace_url,
        state.static_dir.display()
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| format!("服务异常: {e}"))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

/// 供 handlers 里简单构造错误响应使用（避免每处重复依赖）。
pub fn error_response(status: StatusCode, kind: &str, message: &str) -> axum::response::Response {
    let body = serde_json::json!({ "error": { "kind": kind, "message": message } });
    let text = serde_json::to_string(&body).unwrap_or_else(|_| "{}".into());
    axum::response::Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store, private")
        .header("referrer-policy", "no-referrer")
        .body(axum::body::Body::from(text))
        .unwrap_or_else(|_| axum::response::Response::new(axum::body::Body::empty()))
}


#[cfg(test)]
pub(crate) fn build_state_for_tests() -> AppState {
    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    AppState {
        http: reqwest::Client::new(),
        upstream: reqwest::Client::new(),
        static_dir: PathBuf::from("web/dist"),
        workspace_url: "https://workspace.timeminer.cc".into(),
        workspace_internal_url: "http://127.0.0.1:3300".into(),
        sso_secret: secret.into(),
        internal_secret: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210".into(),
        cookie_secure: true,
        epoch: "0".into(),
        wsid_cache: Arc::new(Mutex::new(HashMap::new())),
        consumed_jti: Arc::new(Mutex::new(HashMap::new())),
        refresh_gate: Arc::new(Mutex::new(HashMap::new())),
        scan_sem: Arc::new(Semaphore::new(2)),
        lookup_cache: Arc::new(Mutex::new(HashMap::new())),
        lookup_sem: Arc::new(Semaphore::new(2)),
        decompile_sem: Arc::new(Semaphore::new(2)),
        decompile_timeout_ms: 90_000,
        decompile_runner: PathBuf::from("/app/server-dist/decompile-runner.mjs"),
        decompile_bootstrap: PathBuf::from("/app/server/decompile-worker-bootstrap.cjs"),
        node_bin: "node".into(),
    }
}
