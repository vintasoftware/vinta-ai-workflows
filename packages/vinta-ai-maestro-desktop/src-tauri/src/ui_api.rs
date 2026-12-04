//! The two operator routes the app itself calls on a project's `ui`, with the token it holds.
//!
//! - `POST /api/open-link`: a one-time link for "Open in browser" (maestro SPEC §10). The
//!   browser gets a ticket that works once, never the token.
//! - `GET /api/runs`: how many runs are live, for the warning before closing a WSL project.

use std::time::Duration;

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
}
