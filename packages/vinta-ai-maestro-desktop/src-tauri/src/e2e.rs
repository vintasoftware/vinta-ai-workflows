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
//! Every route that acts on a window takes its `label`: `main`, a project's
//! `project-<id>` or `prototype-<id>`. It defaults to `main`.
//! - `POST /eval` `{"script", "label"}` runs the script as the body of an async
//!   function in that window and answers `{"ok", "value"}`: what it returned,
//!   or the error it threw. Project and prototype windows have no IPC, so the
//!   outcome waits in the page until the driver reads it.
//! - `GET /windows` answers the app's windows: label, title, whether shown and
//!   focused.
//! - `GET /window?label=` answers a window's outer rectangle, its monitor's and
//!   the primary monitor's, in physical pixels; `POST /window`
//!   `{"label", "width", "height", "x", "y"}` moves and sizes it, in logical
//!   pixels, brings it to the front and keeps it on top for the recording, the
//!   only window that is.
//! - `POST /navigate` `{"label", "url"}` loads a URL in a window, through its
//!   own navigation rules.
//! - `POST /pick` `{"path"}` is the folder the next folder picker answers, or
//!   `null` to answer as if the person cancelled.
//! - `POST /quit` quits the app, which stops every `ui` it supervises.
//!
//! While the driver is active, the app keeps its project list in
//! `VINTA_AI_MAESTRO_DESKTOP_DATA_DIR`, so a run never touches the person's own,
//! and the folder picker is [`dialog`]: a native panel cannot be driven from here.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, State, Url, WebviewWindow, Wry};

#[cfg(not(debug_assertions))]
compile_error!("the e2e driver is for debug builds only: build with `--debug`, or without the `e2e` feature");

pub const DRIVER_ENV: &str = "VINTA_AI_MAESTRO_DESKTOP_E2E";
pub const DATA_DIR_ENV: &str = "VINTA_AI_MAESTRO_DESKTOP_DATA_DIR";

const MAX_HEAD: usize = 16 * 1024;
const MAX_BODY: usize = 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_EVAL_TIMEOUT: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(25);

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
    pick: Mutex<Option<String>>,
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
    let (route, query) = request.path.split_once('?').unwrap_or((request.path.as_str(), ""));
    let answer = match (request.method.as_str(), route) {
        ("POST", "/eval") => eval(app, driver, &request.body),
        ("GET", "/windows") => Ok(windows(app)),
        ("GET", "/window") => window(app, &label_in(query)).and_then(|window| window_rect(&window)),
        ("POST", "/window") => place_window(app, &request.body),
        ("POST", "/navigate") => navigate(app, &request.body),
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
    label: Option<String>,
}

const MAIN: &str = "main";

/// The `label` of a query string, or `main`. Labels are plain, so there is nothing to decode.
fn label_in(query: &str) -> String {
    query.split('&').find_map(|pair| pair.strip_prefix("label=")).filter(|label| !label.is_empty()).unwrap_or(MAIN).to_string()
}

fn window(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    app.get_webview_window(label).ok_or_else(|| format!("the app has no window `{label}`"))
}

/// Starts `script` so its outcome lands in the page, under `id`, for [`take`] to read.
fn wrap(id: u64, script: &str) -> String {
    format!(
        "(() => {{ const box = (window.__vintaE2e = window.__vintaE2e || {{}}); \
         (async () => {{ try {{ const value = await (async () => {{\n{script}\n}})(); \
         box[{id}] = {{ ok: true, value: value === undefined ? null : value }}; }} \
         catch (error) {{ box[{id}] = {{ ok: false, value: [String(error), error && error.stack].filter(Boolean).join('\\n') }}; }} }})(); }})();"
    )
}

/// Reads and forgets the outcome under `id`, as JSON text, or `null` while it runs.
fn take(id: u64) -> String {
    format!(
        "(() => {{ const box = window.__vintaE2e; const outcome = box && box[{id}]; \
         if (!outcome) return 'null'; delete box[{id}]; return JSON.stringify(outcome); }})()"
    )
}

/// What `take` answered: the webview hands back its result as JSON, so the
/// string the script returned arrives quoted once more.
fn outcome(answer: &str) -> Option<(bool, Value)> {
    let mut value: Value = serde_json::from_str(answer).ok()?;
    if let Value::String(inner) = &value {
        value = serde_json::from_str(inner).ok()?;
    }
    let ok = value.get("ok")?.as_bool()?;
    Some((ok, value.get("value").cloned().unwrap_or(Value::Null)))
}

fn eval(app: &AppHandle, driver: &Driver, body: &[u8]) -> Result<Value, String> {
    let request: Eval = serde_json::from_slice(body).map_err(|error| error.to_string())?;
    let window = window(app, request.label.as_deref().unwrap_or(MAIN))?;
    let id = driver.next.fetch_add(1, Ordering::SeqCst);
    window.eval(wrap(id, &request.script)).map_err(|error| error.to_string())?;
    let deadline = Instant::now() + request.timeout_ms.map_or(DEFAULT_EVAL_TIMEOUT, Duration::from_millis);
    loop {
        let (sender, receiver) = mpsc::channel();
        window
            .eval_with_callback(take(id), move |answer| {
                let _ = sender.send(answer);
            })
            .map_err(|error| error.to_string())?;
        let answer = receiver.recv_timeout(READ_TIMEOUT).map_err(|_| "the window stopped answering".to_owned())?;
        if let Some((ok, value)) = outcome(&answer) {
            return Ok(json!({ "ok": ok, "value": value }));
        }
        if Instant::now() >= deadline {
            return Err("the script did not finish in time".into());
        }
        std::thread::sleep(POLL);
    }
}

fn windows(app: &AppHandle) -> Value {
    let mut listed: Vec<Value> = app
        .webview_windows()
        .into_iter()
        .map(|(label, window)| {
            json!({
                "label": label,
                "title": window.title().unwrap_or_default(),
                "visible": window.is_visible().unwrap_or(false),
                "focused": window.is_focused().unwrap_or(false),
            })
        })
        .collect();
    listed.sort_by(|a, b| a["label"].as_str().cmp(&b["label"].as_str()));
    json!({ "windows": listed })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Navigation {
    label: String,
    url: String,
}

fn navigate(app: &AppHandle, body: &[u8]) -> Result<Value, String> {
    let navigation: Navigation = serde_json::from_slice(body).map_err(|error| format!("expected {{\"label\", \"url\"}}: {error}"))?;
    let url = Url::parse(&navigation.url).map_err(|error| error.to_string())?;
    window(app, &navigation.label)?.navigate(url).map_err(|error| error.to_string())?;
    Ok(json!({ "ok": true }))
}

fn window_rect(window: &WebviewWindow) -> Result<Value, String> {
    let text = |error: tauri::Error| error.to_string();
    let position = window.outer_position().map_err(text)?;
    let size = window.outer_size().map_err(text)?;
    let rect = |monitor: tauri::Monitor| {
        json!({
            "x": monitor.position().x,
            "y": monitor.position().y,
            "width": monitor.size().width,
            "height": monitor.size().height,
            "scale": monitor.scale_factor(),
        })
    };
    Ok(json!({
        "x": position.x,
        "y": position.y,
        "width": size.width,
        "height": size.height,
        "scale": window.scale_factor().map_err(text)?,
        "monitor": window.current_monitor().map_err(text)?.map(rect),
        // The main display, which the screen recording captures.
        "primary": window.primary_monitor().map_err(text)?.map(rect),
    }))
}

#[derive(Deserialize)]
struct Placement {
    label: Option<String>,
    width: f64,
    height: f64,
    x: f64,
    y: f64,
}

fn place_window(app: &AppHandle, body: &[u8]) -> Result<Value, String> {
    let placement: Placement = serde_json::from_slice(body).map_err(|error| error.to_string())?;
    let window = window(app, placement.label.as_deref().unwrap_or(MAIN))?;
    let text = |error: tauri::Error| error.to_string();
    window.show().map_err(text)?;
    window.set_size(LogicalSize::new(placement.width, placement.height)).map_err(text)?;
    window.set_position(LogicalPosition::new(placement.x, placement.y)).map_err(text)?;
    // Nothing may cover the window while the screen is recorded, and only the
    // window the run is on stays above the rest.
    for (label, other) in app.webview_windows() {
        if label != window.label() {
            other.set_always_on_top(false).map_err(text)?;
        }
    }
    window.set_always_on_top(true).map_err(text)?;
    window.set_focus().map_err(text)?;
    window_rect(&window)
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
    fn wraps_a_script_so_its_outcome_waits_in_the_page() {
        let wrapped = wrap(7, "return 1 + 1");
        assert!(wrapped.contains("box[7] = { ok: true"));
        assert!(wrapped.contains("\nreturn 1 + 1\n"));
        assert!(take(7).contains("delete box[7]"));
    }

    #[test]
    fn reads_an_outcome_quoted_once_or_twice() {
        assert_eq!(outcome(r#""{\"ok\":true,\"value\":2}""#), Some((true, json!(2))));
        assert_eq!(outcome(r#"{"ok":false,"value":"boom"}"#), Some((false, json!("boom"))));
        assert_eq!(outcome(r#""null""#), None);
        assert_eq!(outcome("null"), None);
    }

    #[test]
    fn takes_the_label_from_the_query() {
        assert_eq!(label_in("label=project-p1"), "project-p1");
        assert_eq!(label_in("x=1&label=prototype-p1"), "prototype-p1");
        assert_eq!(label_in(""), "main");
        assert_eq!(label_in("label="), "main");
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
