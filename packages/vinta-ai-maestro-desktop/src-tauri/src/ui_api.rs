//! The two operator routes the app itself calls on a project's `ui`, with the token it holds.
//!
//! - `POST /api/open-link`: a one-time link for "Open in browser" (maestro SPEC §10). The
//!   browser gets a ticket that works once, never the token.
//! - `GET /api/runs`: how many runs are live, for the warning before closing a WSL project.
//! - `GET /api/authoring` and `GET /api/authoring/<id>/prototype`: the prototype servers the
//!   `ui` runs (SPEC §22.3), so a link to one opens in a prototype window, not the browser.

use std::time::Duration;

use tauri::Url;

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build()
}

/// A one-time link to the project's page, `<ui url>/open/<ticket>`.
pub fn open_link(url: &str, token: &str) -> Result<String, String> {
    let body = agent()
        .post(&format!("{url}/api/open-link"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string("{}")
        .map_err(|error| match error {
            ureq::Error::Status(404, _) => "this maestro is older than the app: it cannot open a browser link".to_string(),
            ureq::Error::Status(code, _) => format!("maestro answered {code}"),
            ureq::Error::Transport(_) => "maestro is not answering".to_string(),
        })?
        .into_string()
        .map_err(|error| error.to_string())?;
    let path = link_path(&body).ok_or("maestro answered with something that is not a link")?;
    Ok(format!("{url}{path}"))
}

/// The `path` of an open-link answer, if it is exactly `/open/<base64url ticket>`.
fn link_path(body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let path = value.get("path")?.as_str()?;
    let ticket = path.strip_prefix("/open/")?;
    let ok = !ticket.is_empty() && ticket.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ok.then(|| path.to_string())
}

/// Runs whose job is still up: `running`, or `paused` waiting on a person.
pub fn live_runs(url: &str, token: &str) -> Result<usize, String> {
    let body = agent()
        .get(&format!("{url}/api/runs"))
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|error| error.to_string())?
        .into_string()
        .map_err(|error| error.to_string())?;
    count_live(&body).ok_or_else(|| "maestro's run list was unreadable".to_string())
}

/// The origins of the prototype servers the project's `ui` runs: one per prototype session that
/// has not ended and has its server up.
pub fn prototype_origins(url: &str, token: &str) -> Result<Vec<String>, String> {
    let get = |path: &str| -> Result<String, String> {
        agent()
            .get(&format!("{url}{path}"))
            .set("Authorization", &format!("Bearer {token}"))
            .call()
            .map_err(|error| error.to_string())?
            .into_string()
            .map_err(|error| error.to_string())
    };
    let sessions = prototype_sessions(&get("/api/authoring")?).ok_or("maestro's session list was unreadable")?;
    Ok(sessions
        .iter()
        .filter_map(|id| get(&format!("/api/authoring/{id}/prototype")).ok())
        .filter_map(|body| server_origin(&body))
        .collect())
}

/// The ids of `build-prototype` sessions that have not ended, from `GET /api/authoring`. An id
/// that is not plain letters, digits, `-` and `_` is skipped: it goes into a path.
fn prototype_sessions(body: &str) -> Option<Vec<String>> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let sessions = value.get("sessions")?.as_array()?;
    Some(
        sessions
            .iter()
            .filter(|session| session.get("skill").and_then(|s| s.as_str()) == Some("build-prototype"))
            .filter(|session| !matches!(session.get("status").and_then(|s| s.as_str()), Some("done" | "failed" | "cancelled")))
            .filter_map(|session| session.get("id")?.as_str())
            .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
            .map(str::to_string)
            .collect(),
    )
}

/// The origin of a prototype session's running server, from `GET /api/authoring/<id>/prototype`.
/// Only a loopback `http` server counts: maestro never starts one on the network (SPEC §22.3).
fn server_origin(body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let url = Url::parse(value.get("server")?.get("url")?.as_str()?).ok()?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    (url.scheme() == "http" && loopback).then(|| url.origin().ascii_serialization())
}

fn count_live(body: &str) -> Option<usize> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let runs = value.get("runs")?.as_array()?;
    Some(
        runs.iter()
            .filter(|run| matches!(run.get("status").and_then(|s| s.as_str()), Some("running" | "paused")))
            .count(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_only_an_open_path_with_a_plain_ticket() {
        assert_eq!(link_path(r#"{"path":"/open/abc_DEF-123"}"#).as_deref(), Some("/open/abc_DEF-123"));
        assert!(link_path(r#"{"path":"https://elsewhere.example/open/x"}"#).is_none());
        assert!(link_path(r#"{"path":"/open/"}"#).is_none());
        assert!(link_path(r#"{"path":"/open/a?token=b"}"#).is_none());
        assert!(link_path("not json").is_none());
    }

    #[test]
    fn counts_running_and_paused_runs_as_live() {
        let body = r#"{"runs":[{"status":"running"},{"status":"paused"},{"status":"done"},{"status":"interrupted"}]}"#;
        assert_eq!(count_live(body), Some(2));
        assert_eq!(count_live(r#"{"runs":[]}"#), Some(0));
        assert_eq!(count_live("{}"), None);
    }

    #[test]
    fn asks_only_about_prototype_sessions_that_have_not_ended() {
        let body = r#"{"sessions":[
            {"id":"proto-1","skill":"build-prototype","status":"awaiting_feedback"},
            {"id":"proto-2","skill":"build-prototype","status":"done"},
            {"id":"spec-1","skill":"create-spec","status":"working"},
            {"id":"../runs","skill":"build-prototype","status":"working"}
        ]}"#;
        assert_eq!(prototype_sessions(body), Some(vec!["proto-1".to_string()]));
        assert_eq!(prototype_sessions("{}"), None);
    }

    #[test]
    fn takes_a_running_loopback_server_and_nothing_else() {
        let origin = |url: &str| server_origin(&format!(r#"{{"server":{{"url":"{url}","entry":"x"}}}}"#));
        assert_eq!(origin("http://127.0.0.1:6007").as_deref(), Some("http://127.0.0.1:6007"));
        assert_eq!(origin("http://localhost:6008/").as_deref(), Some("http://localhost:6008"));
        assert!(origin("http://192.168.1.4:6007").is_none());
        assert!(origin("https://127.0.0.1:6007").is_none());
        assert!(server_origin(r#"{"server":null}"#).is_none());
    }
}
