//! One `vinta-ai-maestro ui` per open project, started and stopped by the app.
//!
//! The child runs on the bundled Node, with the login shell's environment and
//! the project's folder as its working directory. It is started with
//! `--notify off` (the app raises notifications) and `--handshake-fd 1`: its
//! URL and tokens arrive as one JSON line on its stdout, a pipe only the app
//! reads, so nothing prints the token and no file holds it. Stdout is the
//! channel on every OS because no other descriptor reaches the parent on
//! Windows or through `wsl.exe`.
//!
//! Runs are not the app's children: they are detached jobs, so stopping a
//! `ui` stops no run.

use serde::Deserialize;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::env::ResolvedEnv;
use crate::runtime::Runtime;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(45);
const STDERR_LINES: usize = 20;

/// `ui --handshake-fd`'s line (`UiHandshake` in maestro's `serve.ts`).
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Handshake {
    pub v: u32,
    pub url: String,
    pub token: String,
    pub attention_token: Option<String>,
    pub pid: u32,
    pub version: String,
}

impl std::fmt::Debug for Handshake {
    // Never prints a token, whoever formats it.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Handshake").field("url", &self.url).field("pid", &self.pid).field("version", &self.version).finish()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum StartError {
    /// Another `ui` holds this project (one `ui` per project).
    ServedElsewhere(String),
    /// It exited, or never handed over. The last lines of its stderr, which never carry a token.
    Failed(String),
}

pub struct RunningUi {
    pub child: Child,
    pub handshake: Handshake,
    /// The child's recent stderr, for "it stopped" messages.
    pub stderr: Arc<Mutex<VecDeque<String>>>,
}

/// The flags every `ui` the app starts gets, after `--repo <path>`.
pub const UI_FLAGS: [&str; 4] = ["--notify", "off", "--handshake-fd", "1"];

pub fn start(runtime: &Runtime, env: &ResolvedEnv, project: &Path) -> Result<RunningUi, StartError> {
    let mut command = Command::new(&runtime.node);
    command
        .args(&runtime.node_args)
        .arg(&runtime.cli)
        .args(["ui", "--repo"])
        .arg(project)
        .args(UI_FLAGS)
        .current_dir(project)
        .env_clear()
        .envs(&env.vars);
    if let Some(workflows) = &runtime.workflows_cli {
        command.env(crate::runtime::WORKFLOWS_CLI_ENV, workflows);
    }
    launch(command)
}

/// Spawns a prepared `ui` command and waits for its handshake on stdout.
pub fn launch(mut command: Command) -> Result<RunningUi, StartError> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| StartError::Failed(format!("could not start maestro: {error}")))?;

    let stderr_lines = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_LINES)));
    if let Some(stderr) = child.stderr.take() {
        let lines = Arc::clone(&stderr_lines);
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut kept = lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if kept.len() == STDERR_LINES {
                    kept.pop_front();
                }
                kept.push_back(line);
            }
        });
    }

    let (sender, receiver) = mpsc::channel::<Handshake>();
    if let Some(stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let mut sent = false;
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if !sent {
                    if let Some(handshake) = parse_handshake(&line) {
                        sent = true;
                        let _ = sender.send(handshake);
                    }
                }
                // Every other line is maestro's own output, which carries no token; it is
                // drained so the child never blocks on a full pipe.
            }
        });
    }

    let started = std::time::Instant::now();
    loop {
        if let Ok(handshake) = receiver.recv_timeout(Duration::from_millis(100)) {
            return Ok(RunningUi { child, handshake, stderr: stderr_lines });
        }
        if let Ok(Some(_)) = child.try_wait() {
            // Let the stderr reader catch up with the last lines.
            std::thread::sleep(Duration::from_millis(100));
            return Err(classify(&recent(&stderr_lines)));
        }
        if started.elapsed() > HANDSHAKE_TIMEOUT {
            stop(&mut child);
            return Err(StartError::Failed("maestro did not start in time".into()));
        }
    }
}

/// The handshake, when `line` is one this app understands.
pub fn parse_handshake(line: &str) -> Option<Handshake> {
    if !line.starts_with("{\"v\":") {
        return None;
    }
    let handshake: Handshake = serde_json::from_str(line).ok()?;
    (handshake.v == 1).then_some(handshake)
}

fn classify(stderr: &str) -> StartError {
    if stderr.contains("already serving this project") {
        StartError::ServedElsewhere(stderr.to_string())
    } else if stderr.is_empty() {
        StartError::Failed("maestro exited before it was ready".into())
    } else {
        StartError::Failed(stderr.to_string())
    }
}

pub fn recent(lines: &Arc<Mutex<VecDeque<String>>>) -> String {
    let kept = lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    kept.iter().cloned().collect::<Vec<_>>().join("\n")
}

/// Asks the `ui` to stop (SIGTERM, so it records its sessions as interrupted
/// and removes its record), then kills it if it has not gone within 5s.
pub fn stop(child: &mut Child) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill").arg("-TERM").arg(child.id().to_string()).status();
        for _ in 0..50 {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_a_version_one_handshake() {
        let line = r#"{"v":1,"url":"http://127.0.0.1:47123","token":"t","attentionToken":"a","pid":42,"version":"0.11.0"}"#;
        let handshake = parse_handshake(line).unwrap();
        assert_eq!(handshake.url, "http://127.0.0.1:47123");
        assert_eq!(handshake.attention_token.as_deref(), Some("a"));
        assert!(parse_handshake(&line.replace("\"v\":1", "\"v\":2")).is_none());
        assert!(parse_handshake("vinta-ai-maestro: daemon listening on http://127.0.0.1:47123").is_none());
    }

    #[test]
    fn debug_output_never_carries_the_token() {
        let line = r#"{"v":1,"url":"http://127.0.0.1:1","token":"secret-token","attentionToken":"secret-attention","pid":1,"version":"x"}"#;
        let printed = format!("{:?}", parse_handshake(line).unwrap());
        assert!(!printed.contains("secret"));
    }

    /// The whole hand-over against a real maestro: start a `ui`, read its handshake, read its
    /// attention stream with the attention token, and see that token refused everywhere else.
    /// Needs a runtime: `pnpm run stage`, or the workspace source on a debug build.
    #[test]
    #[ignore = "starts a real maestro ui: cargo test -- --ignored"]
    fn a_real_ui_hands_over_and_serves_attention() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let env = ResolvedEnv { vars: std::env::vars().collect(), source: "test".into(), error: None };
        let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let runtime = crate::runtime::locate(Some(&package), &env).expect("a maestro runtime");

        let project = std::env::temp_dir().join(format!("maestro-desktop-smoke-{}", std::process::id()));
        std::fs::create_dir_all(&project).unwrap();
        assert!(Command::new("git").arg("init").arg("-q").current_dir(&project).status().unwrap().success());

        let mut ui = start(&runtime, &env, &project).unwrap_or_else(|error| panic!("the ui did not start: {error:?}"));
        let url = ui.handshake.url.clone();
        assert!(url.starts_with("http://127.0.0.1:"), "{url}");
        let attention = ui.handshake.attention_token.clone().expect("an attention token");
        assert_ne!(attention, ui.handshake.token);

        let stop = Arc::new(AtomicBool::new(false));
        let mut snapshot = None;
        crate::attention::follow(&url, &attention, &stop, |event, data| {
            if event == "snapshot" {
                snapshot = Some(data.to_string());
                stop.store(true, Ordering::Relaxed);
            }
        });
        let mut items = Vec::new();
        assert_eq!(crate::attention::apply(&mut items, "snapshot", &snapshot.expect("a snapshot")), crate::attention::Applied::Snapshot);
        assert!(items.is_empty());

        let refused = ureq::get(&format!("{url}/api/runs")).set("Authorization", &format!("Bearer {attention}")).call();
        assert!(matches!(refused, Err(ureq::Error::Status(403, _))), "the attention token reached an operator route");
        let allowed = ureq::get(&format!("{url}/api/runs")).set("Authorization", &format!("Bearer {}", ui.handshake.token)).call();
        assert!(allowed.is_ok(), "the operator token was refused");

        // What a remote project does with the address a `ui` printed.
        let (kept, token) = crate::remote::parse(&format!("{url}/?token={}", ui.handshake.token)).unwrap();
        assert!(crate::remote::probe(&kept, &token).is_ok());
        assert!(crate::remote::probe(&kept, "not-the-token").unwrap_err().contains("refused"));

        // "Open in browser": a one-time link that carries no token, and opens once.
        let link = crate::ui_api::open_link(&url, &ui.handshake.token).expect("an open link");
        assert!(link.starts_with(&format!("{url}/open/")) && !link.contains(&ui.handshake.token), "{link}");
        let page = ureq::get(&link).call().expect("the link opens").into_string().unwrap();
        assert!(page.contains(&ui.handshake.token));
        assert!(matches!(ureq::get(&link).call(), Err(ureq::Error::Status(404, _))), "the link opened twice");
        assert_eq!(crate::ui_api::live_runs(&url, &ui.handshake.token), Ok(0));

        // The page offers to install the bootstrap skills only when the runtime carries the CLI.
        let index: serde_json::Value = serde_json::from_str(
            &ureq::get(&format!("{url}/api/authoring"))
                .set("Authorization", &format!("Bearer {}", ui.handshake.token))
                .call()
                .expect("the authoring index")
                .into_string()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(index["setup"]["installer"].as_bool(), Some(runtime.workflows_cli.is_some()), "{}", index["setup"]);

        stop_child(&mut ui.child);
        let _ = std::fs::remove_dir_all(&project);
    }

    fn stop_child(child: &mut Child) {
        stop(child);
        assert!(matches!(child.try_wait(), Ok(Some(_))));
    }

    #[test]
    fn tells_a_project_served_elsewhere_from_a_crash() {
        assert!(matches!(
            classify("vinta-ai-maestro: a ui is already serving this project (pid 7)"),
            StartError::ServedElsewhere(_)
        ));
        assert!(matches!(classify("Error: boom"), StartError::Failed(_)));
    }
}
