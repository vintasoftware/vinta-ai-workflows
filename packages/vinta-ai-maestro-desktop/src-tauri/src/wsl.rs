//! WSL projects (desktop plan §3.7): a project on a distro's Linux filesystem
//! runs its `ui` and its jobs **inside** the distro, where its git, Node
//! toolchain and harness CLIs are. The Windows app stays the window and the
//! notifier.
//!
//! - **The runtime.** The Windows build also carries the linux-x64 runtime
//!   (`runtime-linux/`, staged by the Linux release job). On first use per
//!   version it is copied into the distro under
//!   `~/.local/share/vinta-ai-maestro/<version>/`, from inside the signed app:
//!   nothing is downloaded.
//! - **Launching.** `wsl.exe -d <distro> --cd <path> -- bash -lc 'exec "$0" "$@"' <node> <cli> ui …`:
//!   the login shell gives the distro user's `PATH`, version managers and
//!   harness logins. The handshake arrives on `wsl.exe`'s stdout, the one
//!   channel that crosses the boundary.
//! - **Reaching it.** The `ui` binds 127.0.0.1 inside the distro; WSL2's
//!   localhost forwarding makes that port answer on Windows' loopback. The app
//!   checks, and says what to change when it does not. It never asks for a
//!   wider bind.
//! - **Stopping.** Ending `wsl.exe` does not end the Linux process, so the app
//!   sends SIGTERM to the pid the handshake reported, inside the distro.
//!
//! - **Installing the bootstrap skills.** The runtime carries the `vinta-ai-workflows`
//!   CLI too, and `env` hands its path inside the distro to the `ui`, as
//!   `VINTA_AI_WORKFLOWS_CLI` (maestro SPEC §21.6). A runtime without it leaves maestro
//!   printing the install command instead.
//!
//! Every value reaches the distro as an argument, never spliced into a shell string.

use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

/// `\\wsl.localhost\<distro>\<path>` or `\\wsl$\<distro>\<path>` → (distro, `/<path>`).
pub fn parse_unc(path: &str) -> Option<(String, String)> {
    let rest = path
        .strip_prefix(r"\\wsl.localhost\")
        .or_else(|| path.strip_prefix(r"\\wsl$\"))
        .or_else(|| path.strip_prefix(r"\\?\UNC\wsl.localhost\"))
        .or_else(|| path.strip_prefix(r"\\?\UNC\wsl$\"))?;
    let (distro, linux) = rest.split_once('\\').unwrap_or((rest, ""));
    if !valid_distro(distro) {
        return None;
    }
    let linux_path = format!("/{}", linux.trim_end_matches('\\').replace('\\', "/"));
    Some((distro.to_string(), linux_path))
}

/// Distro names as `wsl.exe` accepts them.
pub fn valid_distro(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// An absolute Linux path with nothing a shell could read as more than a path.
pub fn valid_linux_path(path: &str) -> bool {
    path.starts_with('/') && !path.contains('\0') && !path.split('/').any(|part| part == "..")
}

/// Where the runtime lives inside the distro, copying it there first if this version is not.
/// Returns the directory, as a Linux path.
pub fn prepare_runtime(
    distro: &str,
    windows_runtime: &Path,
    version: &str,
) -> Result<String, String> {
    if !version
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
    {
        return Err("unexpected app version".into());
    }
    // `$1` the version, `$2` the Windows path of the bundled runtime; both arguments, never spliced.
    const SCRIPT: &str = r#"set -e
t="$HOME/.local/share/vinta-ai-maestro/$1"
if [ ! -f "$t/maestro/dist/cli/bin.js" ]; then
  src="$(wslpath -u "$2")"
  rm -rf "$t.partial"
  mkdir -p "$t.partial"
  cp -R "$src/." "$t.partial"
  chmod +x "$t.partial/node/bin/node"
  rm -rf "$t"
  mv "$t.partial" "$t"
fi
printf '%s' "$t""#;
    let output = Command::new("wsl.exe")
        .args(["-d", distro, "--", "sh", "-c", SCRIPT, "sh", version])
        .arg(windows_runtime)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("could not run wsl.exe: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "could not copy maestro into {distro}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let dir = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !valid_linux_path(&dir) {
        return Err("the distro reported an unexpected home folder".into());
    }
    Ok(dir)
}

/// The command that runs maestro `args` inside the distro, in the project's folder, under the login shell.
pub fn command(distro: &str, linux_path: &str, runtime_dir: &str, args: &[&str]) -> Command {
    let mut command = Command::new("wsl.exe");
    command
        .args([
            "-d",
            distro,
            "--cd",
            linux_path,
            "--",
            "bash",
            "-lc",
            r#"exec "$0" "$@""#,
            "env",
        ])
        .arg(format!(
            "{}={runtime_dir}/vinta-ai-workflows/{}",
            crate::runtime::WORKFLOWS_CLI_ENV,
            crate::runtime::WORKFLOWS_SCRIPT
        ))
        .arg(format!("{runtime_dir}/node/bin/node"))
        .arg(format!("{runtime_dir}/maestro/dist/cli/bin.js"))
        .args(args);
    command
}

/// SIGTERM to the `ui`'s pid inside the distro, so it records its sessions as interrupted.
pub fn stop(distro: &str, pid: u32) {
    let _ = Command::new("wsl.exe")
        .args(["-d", distro, "--", "kill", "-TERM", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Whether the `ui`'s port answers on Windows' loopback.
pub fn reachable(url: &str) -> bool {
    let Some(authority) = url.strip_prefix("http://") else {
        return false;
    };
    let addresses: Vec<SocketAddr> = authority
        .to_socket_addrs()
        .map(|found| found.collect())
        .unwrap_or_default();
    addresses
        .iter()
        .any(|address| TcpStream::connect_timeout(address, Duration::from_secs(3)).is_ok())
}

pub const UNREACHABLE: &str = "maestro started inside WSL, but Windows cannot reach its port. In WSL's \
default (NAT) networking, check that localhostForwarding is not turned off in .wslconfig. In mirrored \
networking, allow the port through the Hyper-V firewall. Maestro never binds beyond 127.0.0.1 to work around this.";

/// The distros `wsl.exe -l -q` lists, for "Add WSL project".
pub fn list_distros() -> Result<Vec<String>, String> {
    let output = Command::new("wsl.exe")
        .args(["-l", "-q"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| "WSL is not installed on this machine".to_string())?;
    if !output.status.success() {
        return Err("WSL has no distros installed yet".into());
    }
    Ok(decode_list(&output.stdout))
}

/// `wsl.exe` writes UTF-16LE to a pipe (and UTF-8 when `WSL_UTF8=1` is set).
pub fn decode_list(bytes: &[u8]) -> Vec<String> {
    let utf16 = bytes.len().is_multiple_of(2)
        && (bytes.starts_with(&[0xFF, 0xFE]) || (!bytes.is_empty() && bytes.iter().skip(1).step_by(2).all(|&b| b == 0)));
    let text = if utf16 {
        let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    text.lines()
        .map(|line| line.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}'))
        .filter(|name| valid_distro(name))
        .map(String::from)
        .collect()
}

/// The text of the person's `%USERPROFILE%\.wslconfig`, if there is one.
pub fn wslconfig() -> Option<String> {
    let home = std::env::var_os("USERPROFILE")?;
    std::fs::read_to_string(Path::new(&home).join(".wslconfig")).ok()
}

/// Whether `.wslconfig` turns off a distro's idle shutdown: `instanceIdleTimeout=-1` under `[general]`.
/// Anything else, a missing file included, leaves WSL's default (it stops an idle distro after 15s).
pub fn idle_shutdown_off(wslconfig: &str) -> bool {
    let mut section = String::new();
    let mut off = false;
    for raw in wslconfig.lines() {
        let line = raw.split(['#', ';']).next().unwrap_or("").trim();
        if let Some(name) = line.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
            section = name.trim().to_ascii_lowercase();
        } else if let Some((key, value)) = line.split_once('=') {
            if section == "general" && key.trim().eq_ignore_ascii_case("instanceIdleTimeout") {
                off = value.trim() == "-1";
            }
        }
    }
    off
}

/// What the person reads before closing a WSL project that still has live runs.
pub fn idle_warning(live: usize) -> String {
    let runs = if live == 1 { "1 run is".to_string() } else { format!("{live} runs are") };
    format!(
        "{runs} still going in this project. Once the app stops holding the distro open, WSL may shut it \
         down when it is idle, which stops those runs; maestro picks them back up when you open the project \
         again. To keep them going, leave the project open, or set instanceIdleTimeout=-1 under [general] in \
         your .wslconfig."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_distro_and_a_linux_path_from_a_wsl_folder() {
        assert_eq!(
            parse_unc(r"\\wsl.localhost\Ubuntu-24.04\home\dev\shop"),
            Some(("Ubuntu-24.04".into(), "/home/dev/shop".into()))
        );
        assert_eq!(
            parse_unc(r"\\wsl$\Debian\srv\app\"),
            Some(("Debian".into(), "/srv/app".into()))
        );
        assert_eq!(
            parse_unc(r"\\?\UNC\wsl.localhost\Ubuntu\home"),
            Some(("Ubuntu".into(), "/home".into()))
        );
        assert_eq!(parse_unc(r"C:\code\shop"), None);
        assert_eq!(parse_unc(r"\\wsl.localhost\bad name\x"), None);
    }

    #[test]
    fn passes_every_value_as_an_argument() {
        let command = command(
            "Ubuntu",
            "/home/dev/it's here",
            "/home/dev/.local/share/vinta-ai-maestro/0.11.0",
            &["ui", "--repo", "/home/dev/it's here"],
        );
        let args: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().to_string())
            .collect();
        assert_eq!(
            args[..8],
            [
                "-d",
                "Ubuntu",
                "--cd",
                "/home/dev/it's here",
                "--",
                "bash",
                "-lc",
                r#"exec "$0" "$@""#
            ]
        );
        assert_eq!(args[8], "env");
        assert_eq!(
            args[9],
            "VINTA_AI_WORKFLOWS_CLI=/home/dev/.local/share/vinta-ai-maestro/0.11.0/vinta-ai-workflows/vinta-ai-workflows.mjs"
        );
        assert_eq!(
            args[10],
            "/home/dev/.local/share/vinta-ai-maestro/0.11.0/node/bin/node"
        );
        assert_eq!(args.last().unwrap(), "/home/dev/it's here");
    }

    #[test]
    fn linux_paths_are_absolute_and_never_climb() {
        assert!(valid_linux_path("/home/dev/shop"));
        assert!(!valid_linux_path("home/dev"));
        assert!(!valid_linux_path("/home/../etc"));
    }

    #[test]
    fn reads_the_distro_list_in_either_encoding() {
        let utf16: Vec<u8> = "\u{feff}Ubuntu-24.04\r\nDebian\r\n\r\n".encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
        assert_eq!(decode_list(&utf16), vec!["Ubuntu-24.04", "Debian"]);
        assert_eq!(decode_list(b"Ubuntu\nnot a distro\n"), vec!["Ubuntu"]);
        assert!(decode_list(b"").is_empty());
    }

    #[test]
    fn idle_shutdown_is_off_only_for_minus_one_under_general() {
        assert!(idle_shutdown_off("[general]\ninstanceIdleTimeout = -1\n"));
        assert!(idle_shutdown_off("[wsl2]\nmemory=8GB\n[General]\nInstanceIdleTimeout=-1 # keep runs\n"));
        assert!(!idle_shutdown_off("[wsl2]\ninstanceIdleTimeout=-1\n"));
        assert!(!idle_shutdown_off("[general]\ninstanceIdleTimeout=60000\n"));
        assert!(!idle_shutdown_off(""));
    }
}
