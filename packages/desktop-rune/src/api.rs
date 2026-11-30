//! JSON types matching the inbox server's REST API.

use serde::Deserialize;

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Address {
    pub name: String,
    pub email: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Thread {
    pub id: String,
    pub subject: String,
    pub snippet: String,
    pub participants: Vec<Address>,
    #[serde(rename = "messageCount")]
    pub message_count: u32,
    #[serde(rename = "lastDate")]
    pub last_date: f64,
    pub unread: bool,
    pub starred: bool,
    pub important: bool,
    pub done: bool,
    pub trashed: bool,
    pub sent: bool,
    #[serde(rename = "snoozedUntil")]
    pub snoozed_until: Option<f64>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(rename = "hasAttachment", default)]
    pub has_attachment: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ThreadsResponse {
    pub threads: Vec<Thread>,
    #[serde(default)]
    pub counts: std::collections::HashMap<String, u32>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Message {
    pub id: String,
    pub from: Address,
    #[serde(default)]
    pub to: Vec<Address>,
    #[serde(default)]
    pub cc: Vec<Address>,
    pub subject: String,
    pub body: String,
    #[serde(rename = "bodyHtml", default)]
    pub body_html: Option<String>,
    pub date: f64,
    #[serde(default)]
    pub unread: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ThreadDetail {
    pub id: String,
    pub subject: String,
    #[serde(default)]
    pub starred: bool,
    pub messages: Vec<Message>,
}

fn inbox_home() -> String {
    std::env::var("INBOX_HOME").unwrap_or_else(|_| format!("{}/.inbox", std::env::var("HOME").unwrap_or_default()))
}

/// ureq agent trusting the inbox server's persistent local CA (written by the server
/// when it serves TLS for LAN pairing), so a desktop on the same host validates loopback TLS.
fn agent() -> &'static ureq::Agent {
    use std::sync::OnceLock;
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let pem_path = format!("{}/ca-cert.pem", inbox_home());
        if let Ok(pem) = std::fs::read(&pem_path) {
            let certs: Vec<_> = rustls_pemfile::certs(&mut &pem[..]).filter_map(|c| c.ok()).collect();
            let mut roots = rustls::RootCertStore::empty();
            let (added, _) = roots.add_parsable_certificates(certs);
            if added > 0 {
                let config = rustls::ClientConfig::builder()
                    .with_root_certificates(roots)
                    .with_no_client_auth();
                return ureq::AgentBuilder::new().tls_config(std::sync::Arc::new(config)).build();
            }
        }
        ureq::AgentBuilder::new().build()
    })
}

pub fn base() -> String {
    use std::sync::OnceLock;
    static BASE: OnceLock<String> = OnceLock::new();
    BASE.get_or_init(|| {
        if let Ok(explicit) = std::env::var("INBOX_SERVER") { return explicit }
        // A launchd/TLS server speaks https on the same port; probe it first when the
        // local CA exists, fall back to plain loopback http otherwise.
        let ca = format!("{}/ca-cert.pem", inbox_home());
        if std::path::Path::new(&ca).exists() {
            let https = "https://127.0.0.1:4317";
            let probe = agent().get(&format!("{https}/api/drafts")).timeout(std::time::Duration::from_millis(800)).call();
            if probe.is_ok() { return https.to_string() }
        }
        "http://127.0.0.1:4317".to_string()
    }).clone()
}

pub fn fetch_threads(view: &str) -> Result<(Vec<Thread>, std::collections::HashMap<String, u32>), String> {
    let body = agent().get(&format!("{}/api/threads?view={view}&limit=500", base()))
        .call()
        .map_err(|e| format!("{e}"))?
        .into_string()
        .map_err(|e| format!("{e}"))?;
    let parsed: ThreadsResponse = serde_json::from_str(&body).map_err(|e| format!("bad json: {e}"))?;
    Ok((parsed.threads, parsed.counts))
}

pub fn ask(prompt: &str, thread_id: Option<&str>) -> Result<String, String> {
    let mut payload = serde_json::json!({ "prompt": prompt });
    if let Some(id) = thread_id { payload["threadId"] = serde_json::json!(id); }
    let resp = agent().post(&format!("{}/api/agent/ask", base()))
        .set("origin", &base())
        .send_json(payload)
        .map_err(|e| format!("{e}"))?;
    let body = resp.into_string().map_err(|e| format!("{e}"))?;
    let parsed: serde_json::Value = serde_json::from_str(&body).map_err(|e| format!("bad json: {e}"))?;
    parsed.get("answer").and_then(|a| a.as_str()).map(|a| a.to_string())
        .ok_or_else(|| "no answer in response".to_string())
}

pub fn fetch_detail(id: &str) -> Result<ThreadDetail, String> {
    let body = agent().get(&format!("{}/api/threads/{}", base(), id))
        .call()
        .map_err(|e| format!("{e}"))?
        .into_string()
        .map_err(|e| format!("{e}"))?;
    serde_json::from_str(&body).map_err(|e| format!("bad json: {e}"))
}

// LIFO stack of undo tokens harvested from action responses. The server's undo
// endpoint needs the token a mutation returned, and mutations fire on detached
// threads (never Latest, which drops queued work), so a plain process-wide stack
// is the handoff point — undo semantics are global, not per-view.
static UNDO_STACK: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

fn post_action(action: &str, thread_ids: &[String]) -> Result<Option<String>, String> {
    let resp = agent().post(&format!("{}/api/actions", base()))
        .send_json(serde_json::json!({ "type": action, "threadIds": thread_ids }))
        .map_err(|e| format!("{e}"))?;
    let body = resp.into_string().map_err(|e| format!("{e}"))?;
    let v = serde_json::from_str::<serde_json::Value>(&body).map_err(|e| format!("bad json: {e}"))?;
    Ok(v.get("undoId").and_then(|u| u.as_str()).map(str::to_string))
}

/// A user-initiated action: its undo token joins the stack `z` reverts.
pub fn act(action: &str, thread_ids: &[String]) -> Result<(), String> {
    if let Some(id) = post_action(action, thread_ids)? {
        if let Ok(mut s) = UNDO_STACK.lock() { s.push(id); }
    }
    Ok(())
}

/// An automatic side effect (mark-read on open): its token never joins the stack,
/// or `z` would revert the read instead of the user's last deliberate action.
pub fn act_silent(action: &str, thread_ids: &[String]) -> Result<(), String> {
    post_action(action, thread_ids)?;
    Ok(())
}

pub fn snooze(thread_ids: &[String], until: f64) -> Result<(), String> {
    let resp = agent().post(&format!("{}/api/actions", base()))
        .send_json(serde_json::json!({ "type": "snooze", "threadIds": thread_ids, "until": until }))
        .map_err(|e| format!("{e}"))?;
    let body = resp.into_string().map_err(|e| format!("{e}"))?;
    let v = serde_json::from_str::<serde_json::Value>(&body).map_err(|e| format!("bad json: {e}"))?;
    if let Some(id) = v.get("undoId").and_then(|u| u.as_str()) {
        if let Ok(mut s) = UNDO_STACK.lock() { s.push(id.to_string()); }
    }
    Ok(())
}

pub fn undo() -> Result<(), String> {
    // The action being undone may still be in flight: its token only lands when the
    // response does. Wait briefly rather than reverting an older action instead.
    let mut id = None;
    for _ in 0..20 {
        id = UNDO_STACK.lock().ok().and_then(|mut s| s.pop());
        if id.is_some() { break }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let Some(id) = id else { return Ok(()) };
    agent().post(&format!("{}/api/undo", base()))
        .send_json(serde_json::json!({ "undoId": id }))
        .map_err(|e| format!("{e}"))?;
    Ok(())
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Draft {
    pub id: String,
    #[serde(rename = "threadId")]
    pub thread_id: Option<String>,
    pub to: Vec<Address>,
    #[serde(default)]
    pub cc: Vec<Address>,
    pub subject: String,
    pub body: String,
    #[serde(rename = "inReplyTo", default)]
    pub in_reply_to: Option<String>,
    #[serde(rename = "accountId", default)]
    pub account_id: Option<String>,
    #[serde(rename = "createdAt", default)]
    pub created_at: f64,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Deserialize)]
struct DraftsResponse {
    drafts: Vec<Draft>,
}

pub fn fetch_drafts() -> Result<Vec<Draft>, String> {
    let body = agent().get(&format!("{}/api/drafts", base()))
        .call()
        .map_err(|e| e.to_string())?
        .into_string()
        .map_err(|e| e.to_string())?;
    let parsed: DraftsResponse = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    Ok(parsed.drafts)
}

/// Send caller-edited content for a pending draft through the server's atomic
/// send-edited endpoint. Ok(false) means another window already handled the draft.
pub fn send_edited_draft(id: &str, to: Vec<Address>, cc: Vec<Address>, subject: String, body: String, thread_id: Option<String>, in_reply_to: Option<String>, account_id: Option<String>) -> Result<bool, String> {
    let addr = |list: &[Address]| list.iter().map(|a| serde_json::json!({"name": a.name, "email": a.email})).collect::<Vec<_>>();
    let payload = serde_json::json!({
        "to": addr(&to),
        "cc": addr(&cc),
        "subject": subject,
        "body": body,
        "threadId": thread_id,
        "inReplyTo": in_reply_to,
        "accountId": account_id,
    });
    match agent().post(&format!("{}/api/drafts/{}/send-edited", base(), id))
        .set("origin", &base())
        .send_string(&payload.to_string())
    {
        Ok(_) => Ok(true),
        Err(ureq::Error::Status(404, _)) | Err(ureq::Error::Status(409, _)) => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

/// Stash an in-progress compose as a user draft so nothing is lost when the
/// composer's single buffer is reused for editing an agent draft.
pub fn save_draft(to: Vec<Address>, subject: String, body: String) -> Result<(), String> {
    let payload = serde_json::json!({
        "to": to.iter().map(|a| serde_json::json!({"name": a.name, "email": a.email})).collect::<Vec<_>>(),
        "cc": [],
        "subject": subject,
        "body": body,
        "threadId": serde_json::Value::Null,
    });
    agent().post(&format!("{}/api/drafts", base()))
        .set("origin", &base())
        .send_string(&payload.to_string())
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn approve_draft(id: &str) -> Result<(), String> {
    agent().post(&format!("{}/api/drafts/{}/approve", base(), id))
        .set("origin", &base())
        .send_string("{}")
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn discard_draft(id: &str) -> Result<(), String> {
    agent().delete(&format!("{}/api/drafts/{}", base(), id))
        .set("origin", &base())
        .call()
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn send_reply(thread_id: String, to: Vec<Address>, subject: String, body: String) -> Result<(), String> {
    let payload = serde_json::json!({
        "to": to.iter().map(|a| serde_json::json!({"name": a.name, "email": a.email})).collect::<Vec<_>>(),
        "subject": subject,
        "body": body,
        "threadId": if thread_id.is_empty() { serde_json::Value::Null } else { serde_json::json!(thread_id) },
    });
    agent().post(&format!("{}/api/send", base()))
        .set("origin", &base())
        .send_string(&payload.to_string())
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Deserialize)]
struct StatusResponse {
    account: Address,
}

/// The mailbox owner's address, cached: replies must never target it.
pub fn self_email() -> String {
    use std::sync::OnceLock;
    static SELF: OnceLock<String> = OnceLock::new();
    SELF.get_or_init(|| {
        let body = agent().get(&format!("{}/api/status", base())).call()
            .ok()
            .and_then(|r| r.into_string().ok())
            .unwrap_or_default();
        serde_json::from_str::<StatusResponse>(&body).map(|s| s.account.email).unwrap_or_default()
    }).clone()
}

pub fn search_threads(q: &str) -> Result<Vec<Thread>, String> {
    let body = agent().get(&format!("{}/api/search?q={}", base(), urlencoding(q)))
        .call()
        .map_err(|e| e.to_string())?
        .into_string()
        .map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    let arr = v.get("threads").or_else(|| v.get("results")).cloned().unwrap_or(serde_json::Value::Array(vec![]));
    serde_json::from_value(arr).map_err(|e| e.to_string())
}

fn urlencoding(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { out.push(b as char) } else { out.push_str(&format!("%{b:02X}")) }
    }
    out
}
