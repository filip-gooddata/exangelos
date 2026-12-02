use tauri::menu::MenuItem;
use tauri::AppHandle;

#[cfg(target_os = "macos")]
use {
    crate::homebrew_updates,
    std::fs::{self, File},
    std::io,
    std::path::Path,
    std::sync::atomic::{AtomicBool, Ordering},
    std::sync::mpsc::{self, RecvTimeoutError, SyncSender},
    std::thread,
    std::time::Duration,
    tauri::menu::{CheckMenuItem, Menu},
    tauri::Manager,
};

#[cfg(target_os = "macos")]
static INSTALLING: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
pub fn installing() -> bool {
    INSTALLING.load(Ordering::Acquire)
}

#[cfg(not(target_os = "macos"))]
pub fn installing() -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn build(app: &AppHandle, menu: &tauri::menu::Menu<tauri::Wry>) -> tauri::Result<()> {
    menu.append(&MenuItem::new(
        app,
        "Updates are managed by your installer",
        false,
        None::<&str>,
    )?)
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
enum Action {
    Check,
    ScheduledCheck,
    Install,
    Toggle,
}

#[cfg(target_os = "macos")]
struct Updates(SyncSender<Action>);

#[cfg(target_os = "macos")]
pub fn started(app: &AppHandle) {
    if let Some(updates) = app.try_state::<Updates>() {
        if let Ok(directory) = app.path().app_config_dir() {
            homebrew_updates::signal_ready(&directory, &app.package_info().version.to_string());
        }
        let _ = updates.0.try_send(Action::ScheduledCheck);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn started(_app: &AppHandle) {}

#[cfg(target_os = "macos")]
pub fn on_event(app: &AppHandle, id: &str) {
    let action = match id {
        "update-check" => Action::Check,
        "update-install" => Action::Install,
        "update-auto" => Action::Toggle,
        _ => return,
    };
    if let Some(updates) = app.try_state::<Updates>() {
        let _ = updates.0.try_send(action);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn on_event(_app: &AppHandle, _id: &str) {}

#[cfg(target_os = "macos")]
struct Items {
    status: MenuItem<tauri::Wry>,
    check: MenuItem<tauri::Wry>,
    install: MenuItem<tauri::Wry>,
    auto: CheckMenuItem<tauri::Wry>,
}

#[cfg(target_os = "macos")]
impl Items {
    fn show(&self, status: &str, check: bool, install: bool, auto: bool) {
        let _ = self.status.set_text(status);
        let _ = self.check.set_enabled(check);
        let _ = self.install.set_enabled(install);
        let _ = self.auto.set_enabled(auto);
    }
}

#[cfg(target_os = "macos")]
pub fn build(app: &AppHandle, menu: &Menu<tauri::Wry>) -> tauri::Result<()> {
    let items = Items {
        status: MenuItem::new(app, "Checking for updates…", false, None::<&str>)?,
        check: MenuItem::with_id(
            app,
            "update-check",
            "Check for Updates",
            false,
            None::<&str>,
        )?,
        install: MenuItem::with_id(app, "update-install", "Install Update", false, None::<&str>)?,
        auto: CheckMenuItem::with_id(
            app,
            "update-auto",
            "Install Updates Automatically",
            false,
            false,
            None::<&str>,
        )?,
    };
    menu.append_items(&[&items.status, &items.check, &items.install, &items.auto])?;

    let directory = match app.path().app_config_dir() {
        Ok(path) => path,
        Err(error) => {
            eprintln!("opening update settings failed: {error}");
            items.show("Could not open update settings", false, false, false);
            return Ok(());
        }
    };
    let (send, receive) = mpsc::sync_channel(1);
    app.manage(Updates(send));

    let app = app.clone();
    thread::spawn(move || {
        let updater = match homebrew_updates::Updater::new(
            &app.package_info().version.to_string(),
            directory.clone(),
        ) {
            Ok(updater) => updater,
            Err(error) => {
                items.show(error.label(), false, false, false);
                return;
            }
        };
        let result = fs::create_dir_all(&directory).and_then(|_| {
            fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(directory.join("update.lock"))
        });
        let lock = match result {
            Ok(lock) => lock,
            Err(error) => {
                eprintln!("opening update state failed: {error}");
                items.show("Could not open update settings", false, false, false);
                return;
            }
        };
        let preference = directory.join("automatic-updates");
        let mut automatic = preference.is_file();
        let _ = items.auto.set_checked(automatic);

        let mut action = None;
        loop {
            let Some(request) = action.take() else {
                action = match receive.recv_timeout(Duration::from_secs(6 * 60 * 60)) {
                    Ok(request) => Some(request),
                    Err(RecvTimeoutError::Timeout) => Some(Action::ScheduledCheck),
                    Err(RecvTimeoutError::Disconnected) => return,
                };
                continue;
            };

            if matches!(request, Action::Toggle) {
                if let Err(error) =
                    with_lock(&lock, || set_preference(&preference, !preference.is_file()))
                {
                    eprintln!("saving automatic updates preference failed: {error}");
                }
                automatic = preference.is_file();
                let _ = items.auto.set_checked(automatic);
                continue;
            }

            items.show("Checking for updates…", false, false, false);
            let result = with_lock(&lock, || {
                automatic = preference.is_file();
                let _ = items.auto.set_checked(automatic);
                let update = updater.check()?;
                let install = matches!(request, Action::Install)
                    || automatic && matches!(request, Action::ScheduledCheck);
                if install && update.available() {
                    INSTALLING.store(true, Ordering::Release);
                    items.show("Installing Exangelos update…", false, false, false);
                    let result = updater.install(update);
                    INSTALLING.store(false, Ordering::Release);
                    result
                } else {
                    Ok(update.status())
                }
            });
            match result {
                Ok(homebrew_updates::Status::Relaunched) => {
                    app.exit(0);
                    return;
                }
                Ok(status) => items.show(&status.label(), true, status.can_install(), true),
                Err(homebrew_updates::Error::Busy) => {
                    items.show(
                        homebrew_updates::Error::Busy.label(),
                        true,
                        false,
                        automatic,
                    );
                    action = match receive.recv_timeout(Duration::from_secs(5)) {
                        Ok(request) => Some(request),
                        Err(RecvTimeoutError::Timeout) => Some(request),
                        Err(RecvTimeoutError::Disconnected) => return,
                    };
                }
                Err(error) => {
                    eprintln!("Exangelos update: {error}");
                    items.show(
                        error.label(),
                        true,
                        error.can_retry_install(),
                        automatic || error.can_retry_install(),
                    );
                }
            }
        }
    });
    Ok(())
}

#[cfg(target_os = "macos")]
fn with_lock<A>(
    file: &File,
    operation: impl FnOnce() -> Result<A, homebrew_updates::Error>,
) -> Result<A, homebrew_updates::Error> {
    use std::fs::TryLockError;

    file.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => homebrew_updates::Error::Busy,
        TryLockError::Error(error) => homebrew_updates::Error::Failed(error.to_string()),
    })?;
    let result = operation();
    let _ = file.unlock();
    result
}

#[cfg(target_os = "macos")]
fn set_preference(path: &Path, enabled: bool) -> Result<(), homebrew_updates::Error> {
    let result = if enabled {
        File::create_new(path).map(|_| ())
    } else {
        match fs::remove_file(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    };
    result.map_err(|error| homebrew_updates::Error::Failed(error.to_string()))
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn releases_the_cross_process_lock_after_an_error() {
        let file = tempfile::NamedTempFile::new().unwrap();
        let other = file.reopen().unwrap();
        let failed = with_lock(file.as_file(), || {
            assert!(matches!(
                with_lock(&other, || Ok(())),
                Err(homebrew_updates::Error::Busy)
            ));
            Err::<(), _>(homebrew_updates::Error::Relaunch)
        });
        assert!(matches!(failed, Err(homebrew_updates::Error::Relaunch)));
        assert!(with_lock(&other, || Ok(())).is_ok());
    }

    #[test]
    fn persists_opt_in_until_the_user_turns_it_off() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("automatic-updates");
        assert!(!path.is_file());
        assert!(set_preference(&path, true).is_ok());
        assert!(path.is_file());
        assert!(set_preference(&path, false).is_ok());
        assert!(!path.is_file());
    }
}
