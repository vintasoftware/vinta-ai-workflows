//! The login shell's environment, read once at startup.
//!
//! An app started from the Dock or the Start menu does not get the person's
//! shell setup, so `claude`, `codex`, `gh` and per-project version managers
//! would be missing from `PATH`. Each project's `ui` starts with this instead,
//! in the project's folder, so direnv or mise apply to its agents. This is the
//! approach VS Code takes: the login shell prints `env` between markers, so a
//! shell banner cannot corrupt it, under a timeout.

use serde::Serialize;
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const MARK: &str = "__VINTA_AI_MAESTRO_ENV__";
const TIMEOUT: Duration = Duration::from_secs(10);

/// The tools the welcome screen and the project check look for.
pub const TOOLS: &[&str] = &["git", "claude", "codex", "opencode", "gh"];

/// No `Debug`: the variables can hold the person's secrets, and nothing may print them.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedEnv {
    #[serde(skip)]
    pub vars: HashMap<String, String>,
    /// `login-shell`, or `process` when the shell could not be read.
    pub source: String,
    /// Why the login shell could not be read, when it could not. No variable values.
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Tool {
    pub name: String,
    pub found: bool,
}

impl ResolvedEnv {
    pub fn tools(&self) -> Vec<Tool> {
        TOOLS
            .iter()
            .map(|name| Tool { name: (*name).to_string(), found: self.which(name).is_some() })
            .collect()
    }

    /// The first `name` on this environment's `PATH`.
    pub fn which(&self, name: &str) -> Option<PathBuf> {
        let path = self.vars.get("PATH").or_else(|| self.vars.get("Path"))?;
        let separator = if cfg!(windows) { ';' } else { ':' };
        let suffixes: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ".bat", ""] } else { &[""] };
        for dir in path.split(separator).filter(|dir| !dir.is_empty()) {
            for suffix in suffixes {
                let candidate = PathBuf::from(dir).join(format!("{name}{suffix}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        None
    }
}

pub fn resolve() -> ResolvedEnv {
    let process: HashMap<String, String> = std::env::vars().collect();
    if cfg!(windows) {
        // Windows reads PATH from the registry for GUI apps too; the process has it.
        return ResolvedEnv { vars: process, source: "process".into(), error: None };
    }
    match login_shell_env() {
        Ok(vars) => ResolvedEnv { vars, source: "login-shell".into(), error: None },
        Err(error) => ResolvedEnv { vars: process, source: "process".into(), error: Some(error) },
    }
}

fn login_shell_env() -> Result<HashMap<String, String>, String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    let script = format!("printf '\\n{MARK}\\n'; /usr/bin/env; printf '\\n{MARK}\\n'");
    let mut child = Command::new(&shell)
        .arg("-i")
        .arg("-l")
        .arg("-c")
        .arg(&script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| format!("could not start {shell}"))?;
    let mut stdout = child.stdout.take().ok_or("no output from the login shell")?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() > TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{shell} took longer than {}s to start", TIMEOUT.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => return Err("the login shell could not be read".into()),
        }
    }
    let text = reader.join().map_err(|_| "the login shell could not be read".to_string())?;
    parse(&text).ok_or_else(|| "the login shell printed no environment".into())
}

/// The variables between the two markers. A line that is not `NAME=` continues the last value.
pub fn parse(text: &str) -> Option<HashMap<String, String>> {
    let start = text.find(MARK)? + MARK.len();
    let end = start + text[start..].find(MARK)?;
    let mut vars: HashMap<String, String> = HashMap::new();
    let mut last: Option<String> = None;
    for line in text[start..end].lines() {
        if line.is_empty() && last.is_none() {
            continue;
        }
        match line.split_once('=') {
            Some((name, value)) if is_name(name) => {
                vars.insert(name.to_string(), value.to_string());
                last = Some(name.to_string());
            }
            _ => {
                if let Some(name) = &last {
                    if let Some(value) = vars.get_mut(name) {
                        value.push('\n');
                        value.push_str(line);
                    }
                }
            }
        }
    }
    // The newline printed before the closing marker is not part of the last value.
    if let Some(name) = last {
        if let Some(value) = vars.get_mut(&name) {
            while value.ends_with('\n') {
                value.pop();
            }
        }
    }
    if vars.is_empty() {
        None
    } else {
        Some(vars)
    }
}

fn is_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c == '_' || c.is_ascii_alphabetic())
        && chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_between_the_markers_and_ignores_a_banner() {
        let text = format!(
            "Welcome to zsh!\n\n{MARK}\nPATH=/usr/bin:/opt/bin\nHOME=/home/dev\nMULTI=one\ntwo\n\n{MARK}\n"
        );
        let vars = parse(&text).unwrap();
        assert_eq!(vars.get("PATH").unwrap(), "/usr/bin:/opt/bin");
        assert_eq!(vars.get("HOME").unwrap(), "/home/dev");
        assert_eq!(vars.get("MULTI").unwrap(), "one\ntwo");
        assert!(!vars.contains_key("Welcome to zsh!"));
    }

    #[test]
    fn nothing_between_markers_is_no_environment() {
        assert!(parse("no markers here").is_none());
    }
}
