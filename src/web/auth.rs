//! scanevm Web 认证：与其它业务站同一套工作台 SSO 约定（R39）。
//!
//! - `_ws` 一次性入场券（90s，aud="scanevm"）→ `scanevm_session` 签名 cookie（8h）
//! - 会话 cookie 用派生密钥签名（`scanevm-session-key-v1`），与 `_ws` 密钥域分离
//! - 会话携带工作台 `wsid`；每次请求按 30s 缓存回调工作台内部接口校验
//! - 统一登出：`GET /api/auth/logout?lt=` 验签 `typ=logout` 票据，仅匹配本地
//!   wsid 时清 cookie，并立即失效相关 wsid 的本地校验缓存。

use std::collections::HashMap;
use std::time::{Duration, Instant};

use axum::http::{header, HeaderMap};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use super::AppState;

type HmacSha256 = Hmac<Sha256>;

pub const APP_CODE: &str = "scanevm";
pub const SESSION_COOKIE: &str = "scanevm_session";
const SESSION_KEY_LABEL: &str = "scanevm-session-key-v1";
const SESSION_TTL_SECONDS: i64 = 8 * 3600;
const TICKET_MAX_TTL_SECONDS: i64 = 300;
const LOGOUT_TICKET_MAX_TTL_SECONDS: i64 = 600;

const WSID_CACHE_TTL: Duration = Duration::from_secs(30);
const WSID_FAIL_TTL: Duration = Duration::from_secs(5);
const WSID_CACHE_MAX: usize = 1000;

#[derive(Debug, Clone, Deserialize)]
pub struct WorkspacePayload {
    #[serde(default)]
    pub sub: String,
    #[serde(default)]
    pub email: String,
    #[serde(rename = "displayName", default)]
    pub display_name: String,
    #[serde(default)]
    pub aud: String,
    #[serde(default)]
    pub perms: Vec<String>,
    #[serde(default)]
    pub scopes: serde_json::Value,
    #[serde(default)]
    pub pv: Option<i64>,
    #[serde(default)]
    pub mfa: Option<bool>,
    #[serde(default)]
    pub wsid: Option<String>,
    #[serde(default)]
    pub iat: i64,
    #[serde(default)]
    pub exp: i64,
    #[serde(default)]
    pub jti: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub v: u8,
    pub typ: String,
    pub aud: String,
    pub sub: String,
    pub email: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub perms: Vec<String>,
    pub scopes: serde_json::Value,
    pub pv: Option<i64>,
    pub mfa: bool,
    pub wsid: String,
    pub iat: i64,
    pub exp: i64,
    pub ep: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LogoutPayload {
    pub typ: String,
    pub aud: String,
    pub next: String,
    pub wsid: String,
    pub iat: i64,
    pub exp: i64,
    #[serde(default)]
    pub jti: String,
}

#[derive(Debug, Clone, Copy)]
pub struct WsStatus {
    pub active: bool,
    pub pv: Option<i64>,
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn b64u_encode(bytes: impl AsRef<[u8]>) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn b64u_decode(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text.as_bytes()).ok()
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn hmac_bytes(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn sign_part(part: &str, key: &[u8]) -> String {
    b64u_encode(hmac_bytes(key, part.as_bytes()))
}

fn session_key(state: &AppState) -> Vec<u8> {
    hmac_bytes(state.sso_secret.as_bytes(), SESSION_KEY_LABEL.as_bytes())
}

/// 解析签名载荷（校验 HMAC，返回 JSON 值）。`key` 由调用方给出（master 或派生会话密钥）。
fn verify_signed_json(token: &str, key: &[u8]) -> Result<serde_json::Value, String> {
    let raw = token.trim();
    if raw.is_empty() || !raw.is_ascii() {
        return Err("令牌格式非法".into());
    }
    let dot = raw.rfind('.').ok_or_else(|| "令牌格式非法".to_string())?;
    if dot == 0 {
        return Err("令牌格式非法".into());
    }
    let (part, sig) = raw.split_at(dot);
    let sig = &sig[1..];
    let expected = sign_part(part, key);
    if !ct_eq(sig.as_bytes(), expected.as_bytes()) {
        return Err("签名不匹配".into());
    }
    let payload_bytes = b64u_decode(part).ok_or_else(|| "载荷不是合法 base64url".to_string())?;
    serde_json::from_slice::<serde_json::Value>(&payload_bytes)
        .map_err(|_| "载荷不是合法 JSON".to_string())
}

/// 验签工作台 `_ws` 令牌。
pub fn verify_workspace_token(state: &AppState, token: &str) -> Result<WorkspacePayload, String> {
    let value = verify_signed_json(token, state.sso_secret.as_bytes())?;
    // 拒绝带 typ 的签名载荷（会话 / 登出票据不得当作 _ws 入场券）
    if value.get("typ").is_some() {
        return Err("载荷类型不符".into());
    }
    // 先按 Value 校验字段类型，避免 serde 默认值把缺失字段静默补成空串
    let payload: WorkspacePayload =
        serde_json::from_value(value).map_err(|_| "载荷字段非法".to_string())?;
    let now = now_secs();
    if payload.exp < now {
        return Err("令牌已过期".into());
    }
    if payload.iat > now + 60 {
        return Err("令牌签发时间异常".into());
    }
    if payload.exp - payload.iat > TICKET_MAX_TTL_SECONDS {
        return Err("令牌有效期过长".into());
    }
    if payload.aud != APP_CODE {
        return Err(format!("令牌受众不符（{} ≠ {APP_CODE}）", payload.aud));
    }
    if payload.sub.is_empty() {
        return Err("令牌缺少身份".into());
    }
    if payload.jti.is_empty() {
        return Err("令牌缺少 jti".into());
    }
    if !payload
        .wsid
        .as_deref()
        .map(|s| !s.is_empty())
        .unwrap_or(false)
    {
        return Err("令牌缺少工作台会话标识（wsid）".into());
    }
    // 显式校验 perms 是字符串数组（serde 对 Vec<String> 会拒绝非字符串项）
    Ok(payload)
}

/// 一次性消费 `_ws` 的 jti（进程内，保留到 exp+1s）。
pub fn consume_jti(state: &AppState, jti: &str, exp: i64) -> bool {
    if jti.is_empty() {
        return false;
    }
    let now = now_secs();
    let mut map = state
        .consumed_jti
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.retain(|_, deadline| *deadline >= now);
    if map.contains_key(jti) {
        return false;
    }
    map.insert(jti.to_string(), exp.max(now) + 1);
    true
}

pub fn issue_session(state: &AppState, payload: &WorkspacePayload) -> Session {
    let now = now_secs();
    Session {
        v: 1,
        typ: "session".into(),
        aud: APP_CODE.into(),
        sub: payload.sub.clone(),
        email: payload.email.clone(),
        display_name: payload.display_name.clone(),
        perms: payload.perms.clone(),
        scopes: if payload.scopes.is_null() {
            serde_json::json!({})
        } else {
            payload.scopes.clone()
        },
        pv: payload.pv,
        mfa: payload.mfa == Some(true),
        wsid: payload.wsid.clone().unwrap_or_default(),
        iat: now,
        exp: now + SESSION_TTL_SECONDS,
        ep: state.epoch.clone(),
    }
}

pub fn sign_session(state: &AppState, session: &Session) -> String {
    let json = serde_json::to_vec(session).unwrap_or_default();
    let part = b64u_encode(json);
    let sig = sign_part(&part, &session_key(state));
    format!("{part}.{sig}")
}

pub fn verify_session(state: &AppState, value: &str) -> Result<Session, String> {
    let key = session_key(state);
    let json = verify_signed_json(value, &key)?;
    let sess: Session = serde_json::from_value(json).map_err(|_| "会话载荷字段非法".to_string())?;
    if sess.typ != "session" || sess.aud != APP_CODE {
        return Err("会话类型不符".into());
    }
    if sess.ep != state.epoch {
        return Err("会话代际不匹配".into());
    }
    if sess.exp < now_secs() {
        return Err("会话已过期".into());
    }
    if sess.wsid.is_empty() {
        return Err("会话缺少 wsid".into());
    }
    Ok(sess)
}

/// 构造 Set-Cookie 头值。
pub fn session_cookie(state: &AppState, value: &str) -> String {
    let mut s = format!(
        "{SESSION_COOKIE}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECONDS}"
    );
    if state.cookie_secure {
        s.push_str("; Secure");
    }
    s
}

pub fn clear_cookie(state: &AppState) -> String {
    let mut s = format!(
        "{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT"
    );
    if state.cookie_secure {
        s.push_str("; Secure");
    }
    s
}

pub fn read_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for value in headers.get_all(header::COOKIE).iter() {
        let Ok(raw) = value.to_str() else { continue };
        for piece in raw.split(';') {
            let piece = piece.trim();
            if let Some((k, v)) = piece.split_once('=') {
                if k.trim() == name {
                    return Some(v.trim().to_string());
                }
            }
        }
    }
    None
}

pub fn read_session_cookie(headers: &HeaderMap) -> Option<String> {
    read_cookie(headers, SESSION_COOKIE)
}

/// 把本地缓存里的 wsid 标为失效（登出时调用，关闭缓存窗口重放）。
pub fn mark_inactive(state: &AppState, wsid: &str) {
    if wsid.is_empty() {
        return;
    }
    let now = Instant::now();
    let mut cache = state
        .wsid_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    prune_wsid_cache(&mut cache, now);
    cache.insert(
        wsid.to_string(),
        super::WsCacheEntry {
            expires: now + WSID_CACHE_TTL,
            active: false,
            pv: None,
        },
    );
}

fn prune_wsid_cache(cache: &mut HashMap<String, super::WsCacheEntry>, now: Instant) {
    cache.retain(|_, entry| entry.expires > now);
    while cache.len() >= WSID_CACHE_MAX {
        let oldest = cache.keys().next().cloned();
        match oldest {
            Some(k) => {
                cache.remove(&k);
            }
            None => break,
        }
    }
}

/// 回查工作台内部接口确认会话仍有效（30s 缓存，fail-closed）。
pub async fn validate_wsid(state: &AppState, wsid: &str) -> WsStatus {
    if wsid.is_empty() {
        return WsStatus {
            active: false,
            pv: None,
        };
    }
    let now = Instant::now();
    {
        let cache = state
            .wsid_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get(wsid) {
            if entry.expires > now {
                return WsStatus {
                    active: entry.active,
                    pv: entry.pv,
                };
            }
        }
    }

    let url = format!(
        "{}/api/auth/session-validate",
        state.workspace_internal_url.trim_end_matches('/')
    );
    let mut active = false;
    let mut pv = None;
    let mut reachable = false;
    match state
        .http
        .get(&url)
        .query(&[("sid", wsid)])
        .header("x-internal-secret", &state.internal_secret)
        .timeout(Duration::from_secs(2))
        .send()
        .await
    {
        Ok(resp) => {
            if resp.status().is_success() {
                reachable = true;
                if let Ok(data) = resp.json::<serde_json::Value>().await {
                    active = data.get("ok").and_then(|v| v.as_bool()) == Some(true)
                        && data.get("active").and_then(|v| v.as_bool()) == Some(true);
                    pv = data.get("pv").and_then(|v| v.as_i64());
                }
            }
        }
        Err(_) => {
            reachable = false;
        }
    }

    let ttl = if reachable { WSID_CACHE_TTL } else { WSID_FAIL_TTL };
    {
        let mut cache = state
            .wsid_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        prune_wsid_cache(&mut cache, now);
        cache.insert(
            wsid.to_string(),
            super::WsCacheEntry {
                expires: now + ttl,
                active,
                pv,
            },
        );
    }
    WsStatus { active, pv }
}

/// 校验会话：必须是本进程签发且未过期的 cookie，且工作台会话仍有效、权限版本一致。
pub async fn resolve_session(state: &AppState, headers: &HeaderMap) -> Option<Session> {
    let raw = read_session_cookie(headers)?;
    let sess = verify_session(state, &raw).ok()?;
    if sess.wsid.is_empty() {
        return None;
    }
    let status = validate_wsid(state, &sess.wsid).await;
    if !status.active {
        return None;
    }
    if let (Some(a), Some(b)) = (sess.pv, status.pv) {
        if a != b {
            return None;
        }
    }
    Some(sess)
}

/// 校验 `next` 必须是工作台站内绝对路径（拒绝协议相对/反斜杠/控制字符，且解析后 origin 不跳出）。
pub fn is_safe_next(next: &str) -> bool {
    if !next.starts_with('/')
        || next.starts_with("//")
        || next.starts_with("/\\")
        || next.chars().any(|c| (c as u32) < 0x20 || c as u32 == 0x7f)
    {
        return false;
    }
    match url::Url::parse("https://workspace.invalid") {
        Ok(base) => match base.join(next) {
            Ok(resolved) => resolved.origin() == base.origin(),
            Err(_) => false,
        },
        Err(_) => false,
    }
}

/// 验签工作台统一登出票据（typ=logout, aud=scanevm, next, wsid）。
pub fn verify_logout_ticket(state: &AppState, token: &str) -> Result<LogoutPayload, String> {
    let value = verify_signed_json(token, state.sso_secret.as_bytes())?;
    let payload: LogoutPayload = serde_json::from_value(value).map_err(|_| "票据字段非法".to_string())?;
    if payload.typ != "logout" {
        return Err("载荷类型不符".into());
    }
    if payload.aud != APP_CODE {
        return Err(format!("令牌受众不符（{} ≠ {APP_CODE}）", payload.aud));
    }
    let now = now_secs();
    if payload.exp < now {
        return Err("令牌已过期".into());
    }
    if payload.iat > now + 60 {
        return Err("令牌签发时间异常".into());
    }
    if payload.exp - payload.iat > LOGOUT_TICKET_MAX_TTL_SECONDS {
        return Err("令牌有效期过长".into());
    }
    if !is_safe_next(&payload.next) {
        return Err("next 非法".into());
    }
    if payload.wsid.is_empty() {
        return Err("令牌缺少 wsid".into());
    }
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn test_state() -> super::super::AppState {
        super::super::AppState {
            http: reqwest::Client::new(),
            upstream: reqwest::Client::new(),
            static_dir: std::path::PathBuf::from("web/dist"),
            workspace_url: "https://workspace.timeminer.cc".into(),
            workspace_internal_url: "http://127.0.0.1:3300".into(),
            sso_secret: SECRET.into(),
            internal_secret: SECRET.into(),
            cookie_secure: true,
            epoch: "0".into(),
            wsid_cache: std::sync::Arc::new(std::sync::Mutex::new(HashMap::new())),
            consumed_jti: std::sync::Arc::new(std::sync::Mutex::new(HashMap::new())),
            refresh_gate: std::sync::Arc::new(std::sync::Mutex::new(HashMap::new())),
            scan_sem: std::sync::Arc::new(tokio::sync::Semaphore::new(2)),
            lookup_cache: std::sync::Arc::new(std::sync::Mutex::new(HashMap::new())),
            lookup_sem: std::sync::Arc::new(tokio::sync::Semaphore::new(2)),
            decompile_sem: std::sync::Arc::new(tokio::sync::Semaphore::new(2)),
            decompile_timeout_ms: 90_000,
            decompile_runner: std::path::PathBuf::from("/app/server-dist/decompile-runner.mjs"),
            decompile_bootstrap: std::path::PathBuf::from("/app/server/decompile-worker-bootstrap.cjs"),
            node_bin: "node".into(),
        }
    }

    fn sign_master(value: serde_json::Value) -> String {
        let part = b64u_encode(serde_json::to_vec(&value).unwrap());
        let sig = sign_part(&part, SECRET.as_bytes());
        format!("{part}.{sig}")
    }

    fn ws_payload() -> serde_json::Value {
        let now = now_secs();
        serde_json::json!({
            "sub": "u1",
            "email": "a@b.c",
            "displayName": "Alice",
            "aud": APP_CODE,
            "perms": ["scanevm.core.view"],
            "scopes": {},
            "pv": 3,
            "mfa": false,
            "wsid": "ws-1",
            "iat": now,
            "exp": now + 90,
            "jti": "j-1"
        })
    }

    #[test]
    fn safe_next_rejects_open_redirects() {
        assert!(is_safe_next("/login"));
        assert!(is_safe_next("/api/auth/logout-continue?plan=x&i=1"));
        assert!(!is_safe_next("//evil.example"));
        assert!(!is_safe_next("/\\evil.example"));
        assert!(!is_safe_next("@evil.example"));
        assert!(!is_safe_next("https://evil.example"));
        assert!(!is_safe_next("/a\nb"));
        assert!(!is_safe_next(""));
    }

    #[test]
    fn workspace_token_roundtrip_and_type_separation() {
        let state = test_state();
        let token = sign_master(ws_payload());
        let payload = verify_workspace_token(&state, &token).expect("valid token");
        assert_eq!(payload.sub, "u1");
        assert_eq!(payload.wsid.as_deref(), Some("ws-1"));
        assert_eq!(payload.perms, vec!["scanevm.core.view".to_string()]);

        // 错误受众
        let mut wrong_aud = ws_payload();
        wrong_aud["aud"] = serde_json::json!("swap");
        assert!(verify_workspace_token(&state, &sign_master(wrong_aud)).is_err());

        // 过期
        let mut expired = ws_payload();
        expired["exp"] = serde_json::json!(now_secs() - 1);
        assert!(verify_workspace_token(&state, &sign_master(expired)).is_err());

        // 缺失 wsid
        let mut no_wsid = ws_payload();
        no_wsid.as_object_mut().unwrap().remove("wsid");
        assert!(verify_workspace_token(&state, &sign_master(no_wsid)).is_err());

        // 带 typ 的载荷不能当作 _ws
        let mut typed = ws_payload();
        typed["typ"] = serde_json::json!("logout");
        assert!(verify_workspace_token(&state, &sign_master(typed)).is_err());

        // 篡改签名
        let bad = format!("{token}x");
        assert!(verify_workspace_token(&state, &bad).is_err());
    }

    #[test]
    fn logout_ticket_validation() {
        let state = test_state();
        let now = now_secs();
        let good = serde_json::json!({
            "typ": "logout",
            "aud": APP_CODE,
            "next": "/api/auth/logout-continue?plan=p&i=1",
            "wsid": "ws-1",
            "iat": now,
            "exp": now + 120,
            "jti": "j-1"
        });
        let token = sign_master(good);
        let payload = verify_logout_ticket(&state, &token).expect("valid logout ticket");
        assert_eq!(payload.wsid, "ws-1");
        assert_eq!(payload.next, "/api/auth/logout-continue?plan=p&i=1");

        // 开放重定向 next
        let bad_next = serde_json::json!({
            "typ": "logout", "aud": APP_CODE, "next": "//evil.example", "wsid": "ws-1",
            "iat": now, "exp": now + 120, "jti": "j-2"
        });
        assert!(verify_logout_ticket(&state, &sign_master(bad_next)).is_err());

        // 受众不符
        let bad_aud = serde_json::json!({
            "typ": "logout", "aud": "swap", "next": "/x", "wsid": "ws-1",
            "iat": now, "exp": now + 120, "jti": "j-3"
        });
        assert!(verify_logout_ticket(&state, &sign_master(bad_aud)).is_err());

        // 缺 wsid
        let no_wsid = serde_json::json!({
            "typ": "logout", "aud": APP_CODE, "next": "/x",
            "iat": now, "exp": now + 120, "jti": "j-4"
        });
        assert!(verify_logout_ticket(&state, &sign_master(no_wsid)).is_err());
    }

    #[test]
    fn session_sign_verify_and_epoch() {
        let state = test_state();
        let token = sign_master(ws_payload());
        let payload = verify_workspace_token(&state, &token).unwrap();
        let sess = issue_session(&state, &payload);
        let value = sign_session(&state, &sess);
        let parsed = verify_session(&state, &value).expect("valid session");
        assert_eq!(parsed.wsid, "ws-1");
        assert_eq!(parsed.aud, APP_CODE);
        assert!(parsed.perms.contains(&"scanevm.core.view".to_string()));

        let mut other_epoch = test_state();
        other_epoch.epoch = "9".into();
        assert!(verify_session(&other_epoch, &value).is_err());

        let cookie = session_cookie(&state, &value);
        assert!(cookie.contains("scanevm_session="));
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("Secure"));
        assert!(clear_cookie(&state).contains("Max-Age=0"));
    }
}
