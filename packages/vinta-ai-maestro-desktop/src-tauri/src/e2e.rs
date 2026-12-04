//! The e2e driver: how `vinta-e2e` drives this app's window. Nothing outside
//! the app can on macOS: Playwright cannot attach to a WKWebView, and Tauri's
//! WebDriver does not support macOS.
//!
//! Compiled only with the `e2e` cargo feature, and only into debug builds (a
//! release build with the feature does not compile). Active only when
//! `VINTA_AI_MAESTRO_DESKTOP_E2E` names the file to write the driver's address
//! to. The driver listens on loopback, and every request must carry the random
//! token written to that file, which only its owner can read.
//!
//! Requests are HTTP/1.1, one per connection, with JSON bodies:
//! - `POST /eval` `{"script"}` runs the script as the body of an async function
//!   in the main window and answers `{"ok", "value"}`: what it returned, or the
//!   error it threw.
//! - `GET /window` answers the main window's outer rectangle and its monitor's,
//!   in physical pixels; `POST /window` `{"width", "height", "x", "y"}` moves
//!   and sizes it, in logical pixels, and keeps it on top for the recording.
//! - `GET /opened` answers the links Open in browser handed over since the last
//!   call, and forgets them.
//! - `POST /pick` `{"path"}` is the folder the next folder picker answers, or
//!   `null` to answer as if the person cancelled.
//! - `POST /quit` quits the app, which stops every `ui` it supervises.
//!
//! While the driver is active, the app keeps its project list in
//! `VINTA_AI_MAESTRO_DESKTOP_DATA_DIR`, so a run never touches the person's own,
//! Open in browser hands its one-time link to the driver instead of the system
//! browser, and the folder picker is [`dialog`]: a native panel cannot be
//! driven from here.

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, State, Wry};

#[cfg(not(debug_assertions))]
compile_error!("the e2e driver is for debug builds only: build with `--debug`, or without the `e2e` feature");

pub const DRIVER_ENV: &str = "VINTA_AI_MAESTRO_DESKTOP_E2E";
pub const DATA_DIR_ENV: &str = "VINTA_AI_MAESTRO_DESKTOP_DATA_DIR";

const MAX_HEAD: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_EVAL_TIMEOUT: Duration = Duration::from_secs(60);

fn var(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// Where to write the driver's address, when the driver is to run.
pub fn driver_file() -> Option<PathBuf> {
    var(DRIVER_ENV)
}

/// The data directory a driven app uses in place of its own.
pub fn data_dir() -> Option<PathBuf> {
    driver_file()?;
    var(DATA_DIR_ENV)
}

pub struct Driver {
    token: String,
    next: AtomicU64,
    replies: Mutex<HashMap<u64, Sender<(bool, Value)>>>,
    opened: Mutex<Vec<String>>,
    pick: Mutex<Option<String>>,
}

impl Driver {
    /// Keeps a link Open in browser made, for the e2e to open in its own browser.
    pub fn hand_over(&self, link: String) {
        lock(&self.opened).push(link);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Starts the driver and writes `{"port", "token", "pid"}` to `file`.
pub fn start(app: &AppHandle, file: &Path) -> io::Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    let token = token()?;
    let address = json!({ "port": port, "token": token, "pid": std::process::id() });
    write_private(file, address.to_string().as_bytes())?;
    let driver = Arc::new(Driver {
        token,
        next: AtomicU64::new(1),
        replies: Mutex::new(HashMap::new()),
        opened: Mutex::new(Vec::new()),
        pick: Mutex::new(None),
    });
    app.manage(Arc::clone(&driver));
    let app = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (app, driver) = (app.clone(), Arc::clone(&driver));
            std::thread::spawn(move || serve(stream, &app, &driver));
        }
    });
    Ok(())
}

#[cfg(unix)]
fn token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(not(unix))]
fn token() -> io::Result<String> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "the e2e driver runs on macOS and Linux"))
}

fn write_private(file: &Path, contents: &[u8]) -> io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(file)?.write_all(contents)
}

#[derive(Debug, PartialEq)]
struct Request {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Vec<u8>,
}

/// Reads one request: its line, the two headers the driver reads, and a body of `Content-Length` bytes.
fn read_request(reader: &mut impl BufRead) -> Result<Request, String> {
    let mut head = 0;
    let mut line = String::new();
    let mut next_line = |line: &mut String| -> Result<(), String> {
        line.clear();
        let read = reader.by_ref().take((MAX_HEAD - head) as u64).read_line(line).map_err(|error| error.to_string())?;
        head += read;
        if read == 0 || !line.ends_with('\n') {
            return Err("the request ended early".into());
        }
        Ok(())
    };
    next_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let (Some(method), Some(path)) = (parts.next(), parts.next()) else {
        return Err("no request line".into());
    };
    let (method, path) = (method.to_owned(), path.to_owned());
    let (mut length, mut authorization) = (0usize, None);
    loop {
        next_line(&mut line)?;
        let header = line.trim_end();
        if header.is_empty() {
            break;
        }
        let Some((name, value)) = header.split_once(':') else { continue };
        let value = value.trim();
        if name.eq_ignore_ascii_case("content-length") {
            length = value.parse().map_err(|_| "unreadable Content-Length")?;
        } else if name.eq_ignore_ascii_case("authorization") {
            authorization = Some(value.to_owned());
        }
    }
    if length > MAX_BODY {
        return Err("the body is too large".into());
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).map_err(|error| error.to_string())?;
    Ok(Request { method, path, authorization, body })
}

/// Compares in time independent of where the values differ.
fn authorized(request: &Request, token: &str) -> bool {
    let Some(given) = request.authorization.as_deref().and_then(|value| value.strip_prefix("Bearer ")) else {
        return false;
    };
    given.len() == token.len() && given.bytes().zip(token.bytes()).fold(0u8, |diff, (a, b)| diff | (a ^ b)) == 0
}

fn respond(stream: &mut TcpStream, status: &str, body: &Value) {
    let body = body.to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn serve(mut stream: TcpStream, app: &AppHandle, driver: &Driver) {
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let request = match stream.try_clone().map_err(|error| error.to_string()).and_then(|clone| read_request(&mut BufReader::new(clone))) {
        Ok(request) => request,
        Err(message) => return respond(&mut stream, "400 Bad Request", &json!({ "error": message })),
    };
    if !authorized(&request, &driver.token) {
        return respond(&mut stream, "401 Unauthorized", &json!({ "error": "the driver's token is missing or wrong" }));
    }
    let answer = match (request.method.as_str(), request.path.as_str()) {
        ("POST", "/eval") => eval(app, driver, &request.body),
        ("GET", "/window") => window_rect(app),
        ("POST", "/window") => place_window(app, &request.body),
        ("GET", "/opened") => Ok(json!({ "links": std::mem::take(&mut *lock(&driver.opened)) })),
        ("POST", "/pick") => queue_pick(driver, &request.body),
        ("POST", "/quit") => {
            respond(&mut stream, "200 OK", &json!({ "ok": true }));
            app.exit(0);
            return;
        }
        _ => return respond(&mut stream, "404 Not Found", &json!({ "error": "no such route" })),
    };
    match answer {
        Ok(value) => respond(&mut stream, "200 OK", &value),
        Err(message) => respond(&mut stream, "500 Internal Server Error", &json!({ "error": message })),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pick {
    path: Option<String>,
}

fn queue_pick(driver: &Driver, body: &[u8]) -> Result<Value, String> {
    let pick: Pick = serde_json::from_slice(body).map_err(|error| format!("expected {{\"path\"}}: {error}"))?;
    *lock(&driver.pick) = pick.path;
    Ok(json!({ "ok": true }))
}

/// Stands in for `tauri-plugin-dialog` while the driver is active, under the
/// same name, so the window's `open` call and its `dialog:allow-open` grant
/// are unchanged. Its `open` answers the folder `POST /pick` queued, once, and
/// otherwise nothing, as a cancelled picker does.
pub fn dialog() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("dialog").invoke_handler(tauri::generate_handler![open]).build()
}

#[tauri::command]
fn open(driver: State<'_, Arc<Driver>>) -> Option<String> {
    lock(&driver.pick).take()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Eval {
    script: String,
    timeout_ms: Option<u64>,
}

/// Wraps `script` so its outcome comes back through `e2e_reply`.
fn wrap(id: u64, script: &str) -> String {
    format!(
        "(async () => {{ const reply = (ok, value) => window.__TAURI_INTERNALS__.invoke('e2e_reply', \
         {{ id: {id}, ok, value: value === undefined ? null : value }}); \
         try {{ reply(true, await (async () => {{\n{script}\n}})()); }} \
         catch (error) {{ reply(false, [String(error), error && error.stack].filter(Boolean).join('\\n')); }} }})();"
    )
}

fn eval(app: &AppHandle, driver: &Driver, body: &[u8]) -> Result<Value, String> {
    let request: Eval = serde_json::from_slice(body).map_err(|error| error.to_string())?;
    let window = app.get_webview_window("main").ok_or("the app has no main window")?;
    let id = driver.next.fetch_add(1, Ordering::SeqCst);
    let (sender, receiver) = mpsc::channel();
    lock(&driver.replies).insert(id, sender);
    let outcome = window
        .eval(wrap(id, &request.script))
        .map_err(|error| error.to_string())
        .and_then(|()| {
            let timeout = request.timeout_ms.map_or(DEFAULT_EVAL_TIMEOUT, Duration::from_millis);
            receiver.recv_timeout(timeout).map_err(|_| "the script did not finish in time".to_owned())
        });
    lock(&driver.replies).remove(&id);
    let (ok, value) = outcome?;
    Ok(json!({ "ok": ok, "value": value }))
}

/// Delivers a script's outcome to the request waiting on it.
#[tauri::command]
pub fn e2e_reply(driver: tauri::State<'_, Arc<Driver>>, id: u64, ok: bool, value: Value) {
    if let Some(sender) = lock(&driver.replies).remove(&id) {
        let _ = sender.send((ok, value));
    }
}

fn window_rect(app: &AppHandle) -> Result<Value, String> {
    let window = app.get_webview_window("main").ok_or("the app has no main window")?;
    let text = |error: tauri::Error| error.to_string();
    let position = window.outer_position().map_err(text)?;
    let size = window.outer_size().map_err(text)?;
    let monitor = window.current_monitor().map_err(text)?.map(|monitor| {
        json!({
            "x": monitor.position().x,
            "y": monitor.position().y,
            "width": monitor.size().width,
            "height": monitor.size().height,
            "scale": monitor.scale_factor(),
        })
    });
    Ok(json!({
        "x": position.x,
        "y": position.y,
        "width": size.width,
        "height": size.height,
        "scale": window.scale_factor().map_err(text)?,
        "monitor": monitor,
    }))
}

#[derive(Deserialize)]
struct Placement {
    width: f64,
    height: f64,
    x: f64,
    y: f64,
}

fn place_window(app: &AppHandle, body: &[u8]) -> Result<Value, String> {
    let placement: Placement = serde_json::from_slice(body).map_err(|error| error.to_string())?;
    let window = app.get_webview_window("main").ok_or("the app has no main window")?;
    let text = |error: tauri::Error| error.to_string();
    window.show().map_err(text)?;
    window.set_size(LogicalSize::new(placement.width, placement.height)).map_err(text)?;
    window.set_position(LogicalPosition::new(placement.x, placement.y)).map_err(text)?;
    // Nothing may cover the window while the screen is recorded.
    window.set_always_on_top(true).map_err(text)?;
    window.set_focus().map_err(text)?;
    window_rect(app)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(raw: &str) -> Result<Request, String> {
        read_request(&mut BufReader::new(raw.as_bytes()))
    }

    #[test]
    fn reads_a_request_with_its_body_and_token() {
        let request = parse("POST /eval HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer abc\r\nContent-Length: 4\r\n\r\n{\"a\"").unwrap();
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, "/eval");
        assert_eq!(request.authorization.as_deref(), Some("Bearer abc"));
        assert_eq!(request.body, b"{\"a\"");
    }

    #[test]
    fn refuses_cut_off_and_oversized_requests() {
        assert!(parse("GET /window HTTP/1.1\r\nHost: x\r\n").is_err());
        assert!(parse("POST /eval HTTP/1.1\r\nContent-Length: 10\r\n\r\nshort").is_err());
        assert!(parse(&format!("POST /eval HTTP/1.1\r\nContent-Length: {}\r\n\r\n", MAX_BODY + 1)).is_err());
        assert!(parse(&format!("GET /{} HTTP/1.1\r\n\r\n", "a".repeat(MAX_HEAD))).is_err());
    }

    #[test]
    fn needs_the_exact_bearer_token() {
        let with = |authorization: Option<&str>| Request {
            method: "GET".into(),
            path: "/window".into(),
            authorization: authorization.map(str::to_owned),
            body: Vec::new(),
        };
        assert!(authorized(&with(Some("Bearer s3cret")), "s3cret"));
        assert!(!authorized(&with(Some("Bearer s3cre")), "s3cret"));
        assert!(!authorized(&with(Some("Bearer s3creT")), "s3cret"));
        assert!(!authorized(&with(Some("s3cret")), "s3cret"));
        assert!(!authorized(&with(None), "s3cret"));
    }

    #[test]
    fn wraps_a_script_so_its_outcome_is_replied() {
        let wrapped = wrap(7, "return 1 + 1");
        assert!(wrapped.contains("invoke('e2e_reply', { id: 7, ok"));
        assert!(wrapped.contains("\nreturn 1 + 1\n"));
    }

    #[test]
    fn writes_the_address_for_its_owner_only() {
        let dir = std::env::temp_dir().join(format!("vinta-e2e-driver-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("driver.json");
        write_private(&file, b"{}").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(token().unwrap().len(), 64);
    }
}
