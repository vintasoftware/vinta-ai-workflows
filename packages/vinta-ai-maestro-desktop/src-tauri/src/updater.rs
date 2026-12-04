//! Self-update from the release channel (desktop plan §3.6), only in builds made
//! with the `updater` feature. The endpoint and the public key come from the
//! release pipeline's `tauri.release.json`; an update is verified against that
//! key before it is installed.
//!
//! The app checks a minute after it starts and every six hours. A found update
//! is announced once, as a notification and an `update-ready` event; it is
//! installed only when the person asks, because installing restarts the app:
//! each project's `ui` stops, which interrupts a session in the middle of a turn
//! (it can be resumed), while runs keep going on the runtime they started with.

use std::time::Duration;

use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::UpdaterExt;

const FIRST_CHECK: Duration = Duration::from_secs(60);
const EVERY: Duration = Duration::from_secs(6 * 60 * 60);

pub async fn check(app: &AppHandle) -> Result<Option<String>, String> {
    let updater = app.updater().map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| format!("could not check for updates: {error}"))?;
    Ok(update.map(|update| update.version))
}

pub async fn install(app: AppHandle) -> Result<(), String> {
    let updater = app.updater().map_err(|error| error.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|error| format!("could not check for updates: {error}"))?
        .ok_or("there is no update")?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|error| format!("the update did not install: {error}"))?;
    crate::shutdown(&app);
    app.restart();
}

pub fn watch(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut announced: Option<String> = None;
        tokio_sleep(FIRST_CHECK).await;
        loop {
            if let Ok(Some(version)) = check(&app).await {
                if announced.as_deref() != Some(version.as_str()) {
                    let _ = app
                        .notification()
                        .builder()
                        .title("Vinta AI Maestro")
                        .body(format!("Version {version} is ready. Restart from Settings to update."))
                        .show();
                    let _ = app.emit("update-ready", &version);
                    announced = Some(version);
                }
            }
            tokio_sleep(EVERY).await;
        }
    });
}

async fn tokio_sleep(duration: Duration) {
    // No timer in Tauri's async runtime API: a blocking task sleeps instead.
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
}
