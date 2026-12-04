//! "Waiting on you": each open project's `/api/attention/events`, read with
//! the project's read-only attention token, never the operator's.
//!
//! The stream sends a `snapshot` when it connects and a `change` per refresh.
//! A snapshot replaces what the app holds for that project and announces
//! nothing (it was already open); an `opened` change is a notification. The
//! text of one is chosen from maestro's fixed vocabulary plus ids, so nothing
//! an agent or a person wrote reaches a lock screen.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// maestro's `ATTENTION_REASONS`. A reason outside it is shown as `attention required`.
pub const REASONS: &[&str] = &[
    "waiting for the operator",
    "question waiting",
    "interview waiting",
    "review waiting",
    "phase failed",
    "run failed",
    "session failed",
    "run finished",
    "waiting on capacity",
    "session stalled",
    "gate failed",
];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authoring_id: Option<String>,
}

/// One item of the feed (`AttentionEntry` in maestro's `feed.ts`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub key: String,
    pub kind: String,
    pub scope: Scope,
    pub since: f64,
    pub route: String,
    pub reason: String,
}

#[derive(Deserialize)]
struct Snapshot {
    items: Vec<Item>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Change {
    Opened { item: Item },
    Closed { key: String },
}

#[derive(Deserialize)]
struct Changes {
    changes: Vec<Change>,
}

/// What a frame did to a project's list.
#[derive(Debug, PartialEq)]
pub enum Applied {
    /// The list was replaced; nothing to announce.
    Snapshot,
    /// These items are new and are announced.
    Opened(Vec<Item>),
    Nothing,
}

/// Folds one SSE event into `items`. A frame that does not parse changes nothing.
pub fn apply(items: &mut Vec<Item>, event: &str, data: &str) -> Applied {
    match event {
        "snapshot" => match serde_json::from_str::<Snapshot>(data) {
            Ok(snapshot) => {
                *items = snapshot.items;
                Applied::Snapshot
            }
            Err(_) => Applied::Nothing,
        },
        "change" => match serde_json::from_str::<Changes>(data) {
            Ok(changes) => {
                let mut opened = Vec::new();
                for change in changes.changes {
                    match change {
                        Change::Opened { item } => {
                            // A finished run is news, never a waiting row.
                            if item.kind != "finished" && !items.iter().any(|held| held.key == item.key) {
                                items.push(item.clone());
                            }
                            opened.push(item);
                        }
                        Change::Closed { key } => items.retain(|held| held.key != key),
                    }
                }
                if opened.is_empty() {
                    Applied::Nothing
                } else {
                    Applied::Opened(opened)
                }
            }
            Err(_) => Applied::Nothing,
        },
        _ => Applied::Nothing,
    }
}

/// `<project>: node p3: waiting for the operator`, or the reason and a count when detail is minimal.
pub fn notification_body(project: &str, item: &Item, minimal: bool, open: usize) -> String {
    let reason = if REASONS.contains(&item.reason.as_str()) { item.reason.as_str() } else { "attention required" };
    if minimal {
        return format!("{reason} ({open} open)");
    }
    let (scope, id) = match (&item.scope.authoring_id, &item.scope.node_id, &item.scope.run_id) {
        (Some(id), _, _) => ("session", id.as_str()),
        (None, Some(id), _) => ("node", id.as_str()),
        (None, None, Some(id)) => ("run", id.as_str()),
        _ => ("run", ""),
    };
    format!("{}: {scope} {}: {reason}", identifier(project), identifier(id))
}

/// Ids only: no quoting, no path, nothing a shell or a notification centre could read as markup.
pub fn identifier(value: &str) -> String {
    value.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).collect()
}

/// A route maestro's page can open: a fragment of safe characters, never a token.
pub fn safe_route(route: &str) -> bool {
    route.starts_with("#/") && route.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '#' | '/' | '.' | '_' | '-'))
}

/// Reads one project's stream until `stop`, reconnecting after a drop.
/// `on_event` gets each SSE event's name and data.
pub fn follow(url: &str, token: &str, stop: &Arc<AtomicBool>, mut on_event: impl FnMut(&str, &str)) {
    let agent = ureq::AgentBuilder::new()
        // maestro pings every 15s; a silent minute is a dead connection.
        .timeout_read(Duration::from_secs(60))
        .timeout_connect(Duration::from_secs(5))
        .build();
    let endpoint = format!("{url}/api/attention/events");
    while !stop.load(Ordering::Relaxed) {
        if let Ok(response) = agent
            .get(&endpoint)
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "text/event-stream")
            .call()
        {
            let mut event = String::new();
            let mut data = String::new();
            for line in BufReader::new(response.into_reader()).lines() {
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                let Ok(line) = line else { break };
                if line.is_empty() {
                    if !data.is_empty() {
                        on_event(&event, &data);
                        if stop.load(Ordering::Relaxed) {
                            return;
                        }
                    }
                    event.clear();
                    data.clear();
                } else if let Some(name) = line.strip_prefix("event:") {
                    event = name.trim().to_string();
                } else if let Some(chunk) = line.strip_prefix("data:") {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(chunk.strip_prefix(' ').unwrap_or(chunk));
                }
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUESTION: &str = r##"{"key":"run|r1|p3|e1","kind":"question","scope":{"runId":"r1","nodeId":"p3"},"since":1,"route":"#/runs/r1/nodes/p3","open":true,"reason":"waiting for the operator"}"##;

    #[test]
    fn a_snapshot_replaces_and_announces_nothing_a_change_announces() {
        let mut items = Vec::new();
        assert_eq!(apply(&mut items, "snapshot", &format!(r#"{{"items":[{QUESTION}]}}"#)), Applied::Snapshot);
        assert_eq!(items.len(), 1);

        let opened = format!(
            r##"{{"changes":[{{"type":"opened","item":{}}}]}}"##,
            QUESTION.replace("e1", "e2")
        );
        match apply(&mut items, "change", &opened) {
            Applied::Opened(new) => assert_eq!(new[0].key, "run|r1|p3|e2"),
            other => panic!("expected an opened change, got {other:?}"),
        }
        assert_eq!(items.len(), 2);

        assert_eq!(apply(&mut items, "change", r#"{"changes":[{"type":"closed","key":"run|r1|p3|e1"}]}"#), Applied::Nothing);
        assert_eq!(items.len(), 1);
        assert_eq!(apply(&mut items, "change", "not json"), Applied::Nothing);
    }

    #[test]
    fn a_finished_run_is_announced_and_not_listed() {
        let mut items = Vec::new();
        let finished = r##"{"changes":[{"type":"opened","item":{"key":"run|r1|ended|9","kind":"finished","scope":{"runId":"r1"},"since":1,"route":"#/runs/r1","open":true,"reason":"run finished"}}]}"##;
        assert!(matches!(apply(&mut items, "change", finished), Applied::Opened(_)));
        assert!(items.is_empty());
    }

    #[test]
    fn notification_text_is_ids_and_a_fixed_reason() {
        let item: Item = serde_json::from_str(QUESTION).unwrap();
        assert_eq!(notification_body("storefront", &item, false, 1), "storefront: node p3: waiting for the operator");
        assert_eq!(notification_body("storefront", &item, true, 2), "waiting for the operator (2 open)");
        let mut odd = item.clone();
        odd.reason = "Ship the <b>invoices</b>?".into();
        odd.scope.node_id = Some("p3; rm -rf /".into());
        let body = notification_body("my project", &odd, false, 1);
        assert_eq!(body, "myproject: node p3rm-rf: attention required");
    }

    #[test]
    fn routes_are_fragments_of_safe_characters() {
        assert!(safe_route("#/runs/r1/nodes/p3"));
        assert!(!safe_route("https://example.com"));
        assert!(!safe_route("#/runs/r1?token=x"));
        assert!(!safe_route("#/x'; alert(1)"));
    }
}
