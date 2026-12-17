pub mod dictionary;
pub mod models;
pub mod storage;
pub mod sync;
pub mod translator;
pub mod tts;
pub mod updater;
pub mod vocab;

use models::{
    ActionResult, AddVocabInput, AddVocabResponse, AnalyzePageInput, AnalyzePageResult,
    AppUpdateState, ExportMarkdownResponse, ExportSyncPackageBytesResult,
    ExportSyncPackageFileResult, ExportSyncPackageInput, FetchModelsInput, FetchModelsResult,
    FlashcardsResponse, FolderStatus, ImportInboxResponse, ImportQuizResponse,
    ImportSyncPackageInput, LookupOptionsInput, LookupResult, PickDataDirResponse,
    ProbeSyncPeerInput, QuizFile, QuizResultFile, QuizzesResponse, ResultsResponse,
    SaveResultResponse, SaveTranslationConfigInput, StartSyncServerInput, StorageChangeEvent,
    SyncExchangeReport, SyncPeerInfo, SyncServerInfo, SyncWithPeerInput, TranslateWordInput,
    TranslationAlias, TranslationApiStatus, TtsAudioInput, TtsAudioResult, UpdateVocabPatch,
    VocabFile, VocabInboxFile,
};
use std::collections::HashMap;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::time::{Duration, Instant};
use storage::StudyHubStorage;
use sync::SyncServerManager;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::menu::{Menu, MenuItem};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::window::Color;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::{Theme, WebviewWindowBuilder};
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use updater::UpdaterManager;

#[cfg(windows)]
const SINGLE_INSTANCE_MUTEX_NAME: &str = "Local\\JoelStudyHubDesktopApp\0";
#[cfg(windows)]
const WAKE_EVENT_NAME: &str = "Local\\JoelStudyHubWakeWindow\0";

#[cfg(windows)]
struct SingleInstanceGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl SingleInstanceGuard {
    fn acquire() -> Result<Option<Self>, String> {
        use std::ptr;
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
        use windows_sys::Win32::System::Threading::CreateMutexW;

        let name: Vec<u16> = SINGLE_INSTANCE_MUTEX_NAME.encode_utf16().collect();
        let handle = unsafe { CreateMutexW(ptr::null(), 1, name.as_ptr()) };
        if handle.is_null() {
            return Err(format!(
                "CreateMutexW failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            unsafe {
                CloseHandle(handle);
            }
            return Ok(None);
        }
        Ok(Some(Self { handle }))
    }
}

#[cfg(windows)]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

#[cfg(windows)]
fn signal_existing_instance_wake() {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenEventW, SetEvent, EVENT_MODIFY_STATE};

    let name: Vec<u16> = WAKE_EVENT_NAME.encode_utf16().collect();
    let handle = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) };
    if !handle.is_null() {
        unsafe {
            let _ = SetEvent(handle);
            CloseHandle(handle);
        }
    }
}

#[cfg(windows)]
struct WakeEventHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for WakeEventHandle {}
#[cfg(windows)]
unsafe impl Sync for WakeEventHandle {}

#[cfg(windows)]
impl Drop for WakeEventHandle {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
fn create_wake_event() -> Option<Arc<WakeEventHandle>> {
    use std::ptr;
    use windows_sys::Win32::System::Threading::CreateEventW;

    let name: Vec<u16> = WAKE_EVENT_NAME.encode_utf16().collect();
    let handle = unsafe { CreateEventW(ptr::null(), 0, 0, name.as_ptr()) };
    if handle.is_null() {
        None
    } else {
        Some(Arc::new(WakeEventHandle(handle)))
    }
}

#[cfg(windows)]
fn spawn_wake_listener(
    app: AppHandle,
    wake_event: Arc<WakeEventHandle>,
    shutdown: Arc<AtomicBool>,
) {
    let _ = std::thread::Builder::new()
        .name("studyhub-wake-listener".to_string())
        .spawn(move || {
            use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
            use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};

            loop {
                let wait_res = unsafe { WaitForSingleObject(wake_event.0, INFINITE) };
                if shutdown.load(Ordering::SeqCst) || wait_res != WAIT_OBJECT_0 {
                    break;
                }
                let app_clone = app.clone();
                let _ = app.run_on_main_thread(move || {
                    create_or_focus_main_window(&app_clone);
                });
            }
        });
}

#[cfg(windows)]
fn shutdown_wake_listener(state: &AppState) {
    state.wake_shutdown.store(true, Ordering::SeqCst);
    if let Some(ev) = &state.wake_event {
        unsafe {
            let _ = windows_sys::Win32::System::Threading::SetEvent(ev.0);
        }
    }
}

struct AppState {
    storage: Arc<Mutex<StudyHubStorage>>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    watcher: Mutex<Option<RecommendedWatcher>>,
    updater: Arc<UpdaterManager>,
    sync_server: Arc<SyncServerManager>,
    dark_mode: AtomicBool,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    window_lock: Mutex<()>,
    allow_exit: AtomicBool,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    has_tray: AtomicBool,
    #[cfg(windows)]
    wake_shutdown: Arc<AtomicBool>,
    #[cfg(windows)]
    wake_event: Option<Arc<WakeEventHandle>>,
}

pub(crate) fn allow_app_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.allow_exit.store(true, Ordering::SeqCst);
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            state.sync_server.stop(Some(app));
            if let Ok(mut w) = state.watcher.lock() {
                *w = None;
            }
        }
        #[cfg(windows)]
        shutdown_wake_listener(&state);
    }
}

fn has_tray_launch_flag<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .any(|a| matches!(a.as_ref(), "--tray" | "--minimized" | "--background"))
}

fn parse_theme_is_dark(theme: &str) -> Result<bool, String> {
    match theme.trim().to_ascii_lowercase().as_str() {
        "dark" => Ok(true),
        "light" => Ok(false),
        _ => Err("不支持的主题模式（仅支持 light 或 dark）".to_string()),
    }
}

fn read_theme_is_dark(config_path: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(config_path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return false;
    };
    val.get("theme")
        .and_then(|v| v.as_str())
        .map(|s| s.eq_ignore_ascii_case("dark"))
        .unwrap_or(false)
}

fn persist_theme_to_config(config_path: &Path, is_dark: bool) -> Result<(), String> {
    let mut root_obj = std::fs::read_to_string(config_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let theme_str = if is_dark { "dark" } else { "light" };
    root_obj.insert(
        "theme".to_string(),
        serde_json::Value::String(theme_str.to_string()),
    );
    let json = serde_json::to_string_pretty(&serde_json::Value::Object(root_obj))
        .map_err(|e| format!("序列化主题配置失败: {e}"))?;
    storage::atomic_write_file(config_path, &json)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn apply_dark_titlebar(window: &tauri::WebviewWindow, is_dark: bool) {
    let theme = if is_dark { Theme::Dark } else { Theme::Light };
    let bg = if is_dark {
        Color(12, 12, 14, 255)
    } else {
        Color(247, 247, 248, 255)
    };
    let _ = window.set_theme(Some(theme));
    let _ = window.set_background_color(Some(bg));

    #[cfg(windows)]
    {
        use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
        if let Ok(hwnd) = window.hwnd() {
            let raw_hwnd = hwnd.0 as windows_sys::Win32::Foundation::HWND;
            let enabled: i32 = if is_dark { 1 } else { 0 };
            unsafe {
                let hr = DwmSetWindowAttribute(
                    raw_hwnd,
                    20,
                    &enabled as *const i32 as *const _,
                    std::mem::size_of::<i32>() as u32,
                );
                if hr != 0 {
                    let _ = DwmSetWindowAttribute(
                        raw_hwnd,
                        19,
                        &enabled as *const i32 as *const _,
                        std::mem::size_of::<i32>() as u32,
                    );
                }
            }
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn create_or_focus_main_window(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let _guard = state.window_lock.lock().unwrap();
    let is_dark = state.dark_mode.load(Ordering::SeqCst);

    if let Some(win) = app.get_webview_window("main") {
        apply_dark_titlebar(&win, is_dark);
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    let Some(win_cfg) = app.config().app.windows.first().cloned() else {
        return;
    };
    let theme = if is_dark { Theme::Dark } else { Theme::Light };
    let bg = if is_dark {
        Color(12, 12, 14, 255)
    } else {
        Color(247, 247, 248, 255)
    };

    let builder = match WebviewWindowBuilder::from_config(app, &win_cfg) {
        Ok(b) => b,
        Err(_) => return,
    };

    if let Ok(win) = builder
        .visible(false)
        .theme(Some(theme))
        .background_color(bg)
        .build()
    {
        apply_dark_titlebar(&win, is_dark);
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn setup_tray(app: &AppHandle) -> bool {
    let Ok(open_item) = MenuItem::with_id(app, "tray_open", "打开主界面", true, None::<&str>) else {
        return false;
    };
    let Ok(quit_item) = MenuItem::with_id(app, "tray_quit", "彻底退出", true, None::<&str>) else {
        return false;
    };
    let Ok(menu) = Menu::with_items(app, &[&open_item, &quit_item]) else {
        return false;
    };

    let mut builder = TrayIconBuilder::with_id("studyhub-tray")
        .tooltip("Joel Study Hub")
        .menu(&menu)
        .show_menu_on_left_click(false);

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder = builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_open" => {
                create_or_focus_main_window(app);
            }
            "tray_quit" => {
                allow_app_exit(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                create_or_focus_main_window(tray.app_handle());
            }
            _ => {}
        });

    builder.build(app).is_ok()
}

fn emit_storage_event(app: &AppHandle, event: StorageChangeEvent) {
    let _ = app.emit("studyhub:event", event);
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn restart_watcher(
    app: &AppHandle,
    storage: &Arc<Mutex<StudyHubStorage>>,
    watcher_slot: &Mutex<Option<RecommendedWatcher>>,
) {
    let (quizzes_dir, flashcards_dir, inbox_dir, dict_dir) = {
        let guard = storage.lock().unwrap();
        guard.watch_dirs()
    };

    let app_handle = app.clone();
    let storage_ref = Arc::clone(storage);
    let last_quiz_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(10)));
    let last_flashcard_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(10)));
    let last_dict_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(10)));

    let quizzes_watch = quizzes_dir.clone();
    let flashcards_watch = flashcards_dir.clone();
    let inbox_watch = inbox_dir.clone();
    let dict_watch = dict_dir.clone();

    let watcher_res = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        let Ok(event) = res else {
            return;
        };
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        for path in event.paths {
            handle_fs_event(
                &path,
                &quizzes_dir,
                &flashcards_dir,
                &inbox_dir,
                &dict_dir,
                &storage_ref,
                &app_handle,
                &last_quiz_emit,
                &last_flashcard_emit,
                &last_dict_emit,
            );
        }
    });

    if let Ok(mut watcher) = watcher_res {
        let _ = watcher.watch(&quizzes_watch, RecursiveMode::NonRecursive);
        let _ = watcher.watch(&flashcards_watch, RecursiveMode::NonRecursive);
        let _ = watcher.watch(&inbox_watch, RecursiveMode::NonRecursive);
        let _ = watcher.watch(&dict_watch, RecursiveMode::NonRecursive);
        let mut slot = watcher_slot.lock().unwrap();
        *slot = Some(watcher);
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[allow(clippy::too_many_arguments)]
fn handle_fs_event(
    path: &Path,
    quizzes_dir: &Path,
    flashcards_dir: &Path,
    inbox_dir: &Path,
    dict_dir: &Path,
    storage: &Arc<Mutex<StudyHubStorage>>,
    app: &AppHandle,
    last_quiz_emit: &Arc<Mutex<Instant>>,
    last_flashcard_emit: &Arc<Mutex<Instant>>,
    last_dict_emit: &Arc<Mutex<Instant>>,
) {
    let lower = path.to_string_lossy().to_lowercase();
    if lower.contains(".tmp.") {
        return;
    }

    if path.starts_with(inbox_dir) && lower.ends_with(".json") && path.exists() {
        // 轻微等待外部 Agent 完成写入落盘
        std::thread::sleep(Duration::from_millis(120));
        let evt = {
            let mut guard = storage.lock().unwrap();
            guard.process_single_inbox_file(path)
        };
        if let Some(e) = evt {
            emit_storage_event(app, e);
        }
    } else if path.starts_with(quizzes_dir) && lower.ends_with(".json") {
        let mut last = last_quiz_emit.lock().unwrap();
        if last.elapsed() >= Duration::from_millis(250) {
            *last = Instant::now();
            if let Ok(mut guard) = storage.lock() {
                guard.touch_synced();
            }
            emit_storage_event(
                app,
                StorageChangeEvent {
                    event_type: "quizzes_updated".to_string(),
                    message: Some("检测到测验文件更新".to_string()),
                    added_count: None,
                },
            );
        }
    } else if path.starts_with(flashcards_dir) && lower.ends_with(".json") {
        let mut last = last_flashcard_emit.lock().unwrap();
        if last.elapsed() >= Duration::from_millis(250) {
            *last = Instant::now();
            if let Ok(mut guard) = storage.lock() {
                guard.touch_synced();
            }
            emit_storage_event(
                app,
                StorageChangeEvent {
                    event_type: "flashcards_updated".to_string(),
                    message: Some("检测到闪卡文件更新".to_string()),
                    added_count: None,
                },
            );
        }
    } else if path.starts_with(dict_dir) && (lower.ends_with(".csv") || lower.ends_with(".json")) {
        let mut last = last_dict_emit.lock().unwrap();
        if last.elapsed() >= Duration::from_millis(400) {
            *last = Instant::now();
            if let Ok(mut guard) = storage.lock() {
                guard.load_external_dictionary();
            }
            emit_storage_event(
                app,
                StorageChangeEvent {
                    event_type: "dict_updated".to_string(),
                    message: Some("离线词典已重载".to_string()),
                    added_count: None,
                },
            );
        }
    }
}

// ==================== Tauri Commands ====================

#[tauri::command]
fn get_status(state: State<'_, AppState>) -> FolderStatus {
    state.storage.lock().unwrap().get_status()
}

#[tauri::command]
fn set_data_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    data_dir: String,
) -> Result<FolderStatus, String> {
    let status = state.storage.lock().unwrap().set_data_dir(&data_dir)?;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    restart_watcher(&app, &state.storage, &state.watcher);
    let _ = &state;
    emit_storage_event(
        &app,
        StorageChangeEvent {
            event_type: "vocab_updated".to_string(),
            message: Some("已切换数据目录".to_string()),
            added_count: None,
        },
    );
    emit_storage_event(
        &app,
        StorageChangeEvent {
            event_type: "quizzes_updated".to_string(),
            message: None,
            added_count: None,
        },
    );
    emit_storage_event(
        &app,
        StorageChangeEvent {
            event_type: "flashcards_updated".to_string(),
            message: None,
            added_count: None,
        },
    );
    Ok(status)
}

#[tauri::command]
async fn pick_data_dir(app: AppHandle) -> Result<PickDataDirResponse, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let state = app.state::<AppState>();
        let status = state.storage.lock().unwrap().get_status();
        return Ok(PickDataDirResponse {
            canceled: true,
            status: Some(status),
        });
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let current_dir = {
            let state = app.state::<AppState>();
            let guard = state.storage.lock().unwrap();
            guard.data_dir().to_path_buf()
        };
        let app_clone = app.clone();
        let picked = tauri::async_runtime::spawn_blocking(move || {
            app_clone
                .dialog()
                .file()
                .set_title("选择 StudyHub 数据文件夹")
                .set_directory(&current_dir)
                .blocking_pick_folder()
        })
        .await
        .map_err(|e| format!("打开系统文件夹选择框失败: {e}"))?;

        let state = app.state::<AppState>();
        let Some(file_path) = picked else {
            let status = state.storage.lock().unwrap().get_status();
            return Ok(PickDataDirResponse {
                canceled: true,
                status: Some(status),
            });
        };

        let selected_path = file_path
            .into_path()
            .map_err(|e| format!("解析文件夹路径失败: {e}"))?;
        let status = state
            .storage
            .lock()
            .unwrap()
            .set_data_dir(&selected_path.to_string_lossy())?;
        restart_watcher(&app, &state.storage, &state.watcher);

        Ok(PickDataDirResponse {
            canceled: false,
            status: Some(status),
        })
    }
}

#[tauri::command]
fn open_data_dir(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    let dir = state
        .storage
        .lock()
        .unwrap()
        .data_dir()
        .to_string_lossy()
        .to_string();
    match app.opener().open_path(dir, None::<&str>) {
        Ok(_) => ActionResult {
            ok: true,
            error: None,
        },
        Err(err) => ActionResult {
            ok: false,
            error: Some(err.to_string()),
        },
    }
}

#[tauri::command]
fn get_vocab(state: State<'_, AppState>) -> VocabFile {
    state.storage.lock().unwrap().read_vocab_file()
}

#[tauri::command]
fn add_vocab(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: AddVocabInput,
) -> Result<AddVocabResponse, String> {
    let res = state.storage.lock().unwrap().add_vocab(&payload)?;
    emit_storage_event(
        &app,
        StorageChangeEvent {
            event_type: "vocab_updated".to_string(),
            message: None,
            added_count: None,
        },
    );
    Ok(res)
}

#[tauri::command]
fn update_vocab(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    patch: UpdateVocabPatch,
) -> Result<VocabFile, String> {
    let updated = state.storage.lock().unwrap().update_vocab(&id, &patch)?;
    emit_storage_event(
        &app,
        StorageChangeEvent {
            event_type: "vocab_updated".to_string(),
            message: None,
            added_count: None,
        },
    );
    Ok(updated)
}

#[tauri::command]
fn delete_vocab(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<VocabFile, String> {
    let updated = state.storage.lock().unwrap().delete_vocab(&id)?;
    emit_storage_event(
        &app,
        StorageChangeEvent {
            event_type: "vocab_updated".to_string(),
            message: None,
            added_count: None,
        },
    );
    Ok(updated)
}

#[tauri::command]
fn record_review(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    remembered: bool,
) -> Result<VocabFile, String> {
    let updated = state
        .storage
        .lock()
        .unwrap()
        .record_review(&id, remembered)?;
    emit_storage_event(
        &app,
        StorageChangeEvent {
            event_type: "vocab_updated".to_string(),
            message: None,
            added_count: None,
        },
    );
    Ok(updated)
}

#[tauri::command]
fn export_markdown(state: State<'_, AppState>) -> Result<ExportMarkdownResponse, String> {
    let (markdown, path) = state.storage.lock().unwrap().export_markdown(None)?;
    Ok(ExportMarkdownResponse { markdown, path })
}

#[tauri::command]
fn import_inbox(
    app: AppHandle,
    state: State<'_, AppState>,
    filename: String,
    data: VocabInboxFile,
) -> Result<ImportInboxResponse, String> {
    let (added_count, vocab, evt) = state
        .storage
        .lock()
        .unwrap()
        .drop_inbox_file(&filename, &data)?;
    if let Some(e) = evt {
        emit_storage_event(&app, e);
    }
    Ok(ImportInboxResponse { added_count, vocab })
}

#[tauri::command]
fn get_quizzes(state: State<'_, AppState>) -> QuizzesResponse {
    QuizzesResponse {
        quizzes: state.storage.lock().unwrap().list_quizzes(),
    }
}

#[tauri::command]
fn get_flashcards(state: State<'_, AppState>) -> FlashcardsResponse {
    FlashcardsResponse {
        decks: state.storage.lock().unwrap().list_flashcards(),
    }
}

#[tauri::command]
fn import_quiz(
    app: AppHandle,
    state: State<'_, AppState>,
    filename: String,
    quiz: QuizFile,
) -> Result<ImportQuizResponse, String> {
    let (saved, quizzes, evt) = state
        .storage
        .lock()
        .unwrap()
        .import_quiz(&filename, quiz)?;
    emit_storage_event(&app, evt);
    Ok(ImportQuizResponse {
        quiz: saved,
        quizzes,
    })
}

#[tauri::command]
fn get_results(state: State<'_, AppState>) -> ResultsResponse {
    ResultsResponse {
        results: state.storage.lock().unwrap().list_results(),
    }
}

#[tauri::command]
fn save_result(
    app: AppHandle,
    state: State<'_, AppState>,
    filename: String,
    result: QuizResultFile,
) -> Result<SaveResultResponse, String> {
    let (saved, evt) = state
        .storage
        .lock()
        .unwrap()
        .save_quiz_result(&filename, result)?;
    emit_storage_event(&app, evt);
    Ok(SaveResultResponse { result: saved })
}

#[tauri::command]
fn lookup_word_cmd(
    state: State<'_, AppState>,
    surface: String,
    options: Option<LookupOptionsInput>,
) -> LookupResult {
    let opts = options.unwrap_or_default();
    state.storage.lock().unwrap().lookup(&surface, &opts)
}

#[tauri::command]
fn import_dict_csv(
    app: AppHandle,
    state: State<'_, AppState>,
    filename: String,
    content: String,
) -> Result<FolderStatus, String> {
    let (status, evt) = state
        .storage
        .lock()
        .unwrap()
        .save_external_dict_csv(&filename, &content)?;
    emit_storage_event(&app, evt);
    Ok(status)
}

#[tauri::command]
fn get_translation_status(state: State<'_, AppState>) -> TranslationApiStatus {
    let guard = state.storage.lock().unwrap();
    translator::get_translation_status(guard.config_path(), Some(guard.data_dir()))
}

#[tauri::command]
fn save_translation_config(
    state: State<'_, AppState>,
    input: SaveTranslationConfigInput,
) -> Result<TranslationApiStatus, String> {
    let guard = state.storage.lock().unwrap();
    translator::save_translation_config(guard.config_path(), Some(guard.data_dir()), input)
}

#[tauri::command]
fn select_translation_profile(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<TranslationApiStatus, String> {
    let guard = state.storage.lock().unwrap();
    translator::select_translation_profile(guard.config_path(), Some(guard.data_dir()), &profile_id)
}

#[tauri::command]
fn delete_translation_profile(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<TranslationApiStatus, String> {
    let guard = state.storage.lock().unwrap();
    translator::delete_translation_profile(guard.config_path(), Some(guard.data_dir()), &profile_id)
}

#[tauri::command]
async fn fetch_translation_models(
    app: AppHandle,
    input: Option<FetchModelsInput>,
) -> Result<FetchModelsResult, String> {
    let (config_path, data_dir) = {
        let state = app.state::<AppState>();
        let guard = state.storage.lock().unwrap();
        (guard.config_path().to_path_buf(), guard.data_dir().to_path_buf())
    };
    translator::fetch_available_models(&config_path, Some(&data_dir), input.unwrap_or_default())
        .await
}

#[tauri::command]
async fn translate_word_cmd(
    app: AppHandle,
    input: TranslateWordInput,
) -> Result<LookupResult, String> {
    let (config_path, data_dir) = {
        let state = app.state::<AppState>();
        let guard = state.storage.lock().unwrap();
        (guard.config_path().to_path_buf(), guard.data_dir().to_path_buf())
    };
    translator::translate_word_with_api(&config_path, Some(&data_dir), input).await
}

#[tauri::command]
async fn analyze_page_text_cmd(
    app: AppHandle,
    input: AnalyzePageInput,
) -> Result<AnalyzePageResult, String> {
    let (config_path, data_dir) = {
        let state = app.state::<AppState>();
        let guard = state.storage.lock().unwrap();
        (guard.config_path().to_path_buf(), guard.data_dir().to_path_buf())
    };
    translator::analyze_page_text_with_api(&config_path, Some(&data_dir), input).await
}

#[tauri::command]
async fn generate_synonym_card_cmd(
    app: AppHandle,
    input: crate::models::GenerateSynonymCardInput,
) -> Result<crate::models::VocabSynonymCardCache, String> {
    let (config_path, data_dir) = {
        let state = app.state::<AppState>();
        let guard = state.storage.lock().unwrap();
        (guard.config_path().to_path_buf(), guard.data_dir().to_path_buf())
    };
    translator::generate_synonym_card_with_api(&config_path, Some(&data_dir), input).await
}

#[tauri::command]
async fn fetch_tts_audio(input: TtsAudioInput) -> Result<TtsAudioResult, String> {
    tts::fetch_tts_audio(input).await
}

// ==================== GitHub Releases 零密钥应用内升级 Commands ====================

#[tauri::command]
fn get_update_state(state: State<'_, AppState>) -> AppUpdateState {
    state.updater.get_state()
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> Result<AppUpdateState, String> {
    let updater = {
        let state = app.state::<AppState>();
        Arc::clone(&state.updater)
    };
    Ok(updater.check_for_updates(&app).await)
}

#[tauri::command]
async fn download_update(app: AppHandle) -> Result<AppUpdateState, String> {
    let updater = {
        let state = app.state::<AppState>();
        Arc::clone(&state.updater)
    };
    Ok(updater.download_update(&app).await)
}

#[tauri::command]
fn quit_and_install(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    state.updater.quit_and_install(&app)
}

#[tauri::command]
fn open_releases_page(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    let url = state.updater.get_state().repo_url;
    let Some(url) = url else {
        return ActionResult {
            ok: false,
            error: Some("未配置 GitHub Releases 仓库地址".to_string()),
        };
    };
    if !url.starts_with("https://github.com/") {
        return ActionResult {
            ok: false,
            error: Some("无效的 GitHub Releases 地址".to_string()),
        };
    }
    match app.opener().open_url(url, None::<&str>) {
        Ok(_) => ActionResult {
            ok: true,
            error: None,
        },
        Err(err) => ActionResult {
            ok: false,
            error: Some(err.to_string()),
        },
    }
}

#[tauri::command]
fn open_update_download_url(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    let st = state.updater.get_state();
    let url = st.download_url.or(st.repo_url);
    let Some(url) = url else {
        return ActionResult {
            ok: false,
            error: Some("未找到安装包下载地址".to_string()),
        };
    };
    if !url.starts_with("https://github.com/") {
        return ActionResult {
            ok: false,
            error: Some("无效的 GitHub 下载地址".to_string()),
        };
    }
    match app.opener().open_url(url, None::<&str>) {
        Ok(_) => ActionResult {
            ok: true,
            error: None,
        },
        Err(err) => ActionResult {
            ok: false,
            error: Some(err.to_string()),
        },
    }
}

// ==================== Desktop ↔ Mobile LAN QR Sync Commands ====================

#[tauri::command]
fn start_sync_server(
    app: AppHandle,
    state: State<'_, AppState>,
    input: Option<StartSyncServerInput>,
) -> Result<SyncServerInfo, String> {
    let version = app.package_info().version.to_string();
    state.sync_server.start(
        Some(app),
        Arc::clone(&state.storage),
        version,
        input.unwrap_or_default(),
    )
}

#[tauri::command]
fn stop_sync_server(app: AppHandle, state: State<'_, AppState>) -> SyncServerInfo {
    state.sync_server.stop(Some(&app))
}

#[tauri::command]
fn get_sync_server_status(state: State<'_, AppState>) -> SyncServerInfo {
    state.sync_server.get_status()
}

#[tauri::command]
fn update_sync_server_options(
    state: State<'_, AppState>,
    input: StartSyncServerInput,
) -> SyncServerInfo {
    state.sync_server.update_options(input)
}

#[tauri::command]
async fn probe_sync_peer(input: ProbeSyncPeerInput) -> Result<SyncPeerInfo, String> {
    sync::probe_sync_peer_impl(input).await
}

#[tauri::command]
async fn sync_with_peer(
    app: AppHandle,
    input: SyncWithPeerInput,
) -> Result<SyncExchangeReport, String> {
    let storage = {
        let state = app.state::<AppState>();
        Arc::clone(&state.storage)
    };
    let version = app.package_info().version.to_string();
    sync::sync_with_peer_impl(Some(&app), &storage, &version, input).await
}

#[tauri::command]
async fn export_sync_package_file(
    app: AppHandle,
    input: Option<ExportSyncPackageInput>,
) -> Result<ExportSyncPackageFileResult, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, input);
        return Err("手机端请使用导出分享功能".to_string());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let input = input.unwrap_or_default();
        let version = app.package_info().version.to_string();
        let (filename, gz_bytes, summary) = {
            let state = app.state::<AppState>();
            let guard = state.storage.lock().unwrap();
            sync::build_sync_package_gz(
                &guard,
                &version,
                input.include_translation_config.unwrap_or(true),
                input.preferences_json,
            )?
        };

        let size_bytes = gz_bytes.len();
        let default_dir = dirs::desktop_dir()
            .or_else(dirs::download_dir)
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        let dialog_app = app.clone();
        let dialog_filename = filename.clone();

        let picked = tauri::async_runtime::spawn_blocking(move || {
            dialog_app
                .dialog()
                .file()
                .set_title("导出 StudyHub 同步包")
                .set_file_name(&dialog_filename)
                .set_directory(&default_dir)
                .add_filter("StudyHub 同步包", &["gz"])
                .blocking_save_file()
        })
        .await
        .map_err(|e| format!("打开导出文件对话框失败: {e}"))?;

        let Some(file_path) = picked else {
            return Ok(ExportSyncPackageFileResult {
                canceled: true,
                path: None,
                filename,
                size_bytes,
                summary,
            });
        };

        let save_path = file_path
            .into_path()
            .map_err(|e| format!("解析导出文件路径失败: {e}"))?;
        let tmp_path = save_path.with_extension("studyhub.gz.tmp");
        std::fs::write(&tmp_path, &gz_bytes)
            .map_err(|e| format!("写入同步包文件失败: {e}"))?;
        if save_path.exists() {
            let _ = std::fs::remove_file(&save_path);
        }
        std::fs::rename(&tmp_path, &save_path)
            .map_err(|e| format!("保存同步包文件失败: {e}"))?;

        Ok(ExportSyncPackageFileResult {
            canceled: false,
            path: Some(save_path.to_string_lossy().to_string()),
            filename,
            size_bytes,
            summary,
        })
    }
}

#[tauri::command]
async fn export_sync_package_base64(
    app: AppHandle,
    input: Option<ExportSyncPackageInput>,
) -> Result<ExportSyncPackageBytesResult, String> {
    let input = input.unwrap_or_default();
    let version = app.package_info().version.to_string();
    let storage = Arc::clone(&app.state::<AppState>().storage);
    tauri::async_runtime::spawn_blocking(move || {
        let (filename, gz_bytes, summary) = {
            let guard = storage.lock().unwrap();
            sync::build_sync_package_gz(
                &guard,
                &version,
                input.include_translation_config.unwrap_or(true),
                input.preferences_json,
            )?
        };
        let size_bytes = gz_bytes.len();
        let base64 = tts::encode_base64(&gz_bytes);
        Ok(ExportSyncPackageBytesResult {
            filename,
            base64,
            size_bytes,
            summary,
        })
    })
    .await
    .map_err(|e| format!("后台生成同步包失败: {e}"))?
}

#[tauri::command]
async fn import_sync_package_base64(
    app: AppHandle,
    input: ImportSyncPackageInput,
) -> Result<SyncExchangeReport, String> {
    let storage = Arc::clone(&app.state::<AppState>().storage);
    tauri::async_runtime::spawn_blocking(move || {
        let raw = sync::decode_base64(&input.base64)?;
        sync::import_sync_package_bytes(Some(&app), &storage, &raw, &input.mode)
    })
    .await
    .map_err(|e| format!("后台导入同步包失败: {e}"))?
}

#[tauri::command]
fn get_translation_cache(state: State<'_, AppState>) -> serde_json::Value {
    state.storage.lock().unwrap().read_translation_cache()
}

#[tauri::command]
fn save_translation_cache(
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<ActionResult, String> {
    state
        .storage
        .lock()
        .unwrap()
        .write_translation_cache(&payload)?;
    Ok(ActionResult {
        ok: true,
        error: None,
    })
}

#[tauri::command]
fn lookup_translation_cache_keys(
    state: State<'_, AppState>,
    keys: Vec<String>,
) -> HashMap<String, serde_json::Value> {
    state
        .storage
        .lock()
        .unwrap()
        .lookup_translation_cache_keys(keys)
}

#[tauri::command]
fn upsert_translation_cache_entries(
    state: State<'_, AppState>,
    entries: HashMap<String, serde_json::Value>,
) -> Result<usize, String> {
    state
        .storage
        .lock()
        .unwrap()
        .upsert_translation_cache_entries(entries)
}

#[tauri::command]
fn delete_translation_cache_keys(
    state: State<'_, AppState>,
    keys: Vec<String>,
) -> Result<usize, String> {
    state
        .storage
        .lock()
        .unwrap()
        .delete_translation_cache_keys(keys)
}

#[tauri::command]
fn delete_translation_cache_by_word(
    state: State<'_, AppState>,
    word_key: String,
) -> Result<usize, String> {
    state
        .storage
        .lock()
        .unwrap()
        .delete_translation_cache_by_word(word_key)
}

#[tauri::command]
fn get_translation_cache_aliases(state: State<'_, AppState>) -> Vec<TranslationAlias> {
    state.storage.lock().unwrap().get_translation_cache_aliases()
}

#[tauri::command]
fn get_quiz_progress(state: State<'_, AppState>) -> serde_json::Value {
    state.storage.lock().unwrap().read_quiz_progress()
}

#[tauri::command]
fn save_quiz_progress(
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<ActionResult, String> {
    state
        .storage
        .lock()
        .unwrap()
        .write_quiz_progress(&payload)?;
    Ok(ActionResult {
        ok: true,
        error: None,
    })
}

#[tauri::command]
fn get_page_analysis_cache(state: State<'_, AppState>) -> serde_json::Value {
    state.storage.lock().unwrap().read_page_analysis_cache()
}

#[tauri::command]
fn save_page_analysis_cache(
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<ActionResult, String> {
    state
        .storage
        .lock()
        .unwrap()
        .write_page_analysis_cache(&payload)?;
    Ok(ActionResult {
        ok: true,
        error: None,
    })
}

#[tauri::command]
fn get_page_analysis_cache_entries(
    state: State<'_, AppState>,
    keys: Vec<String>,
) -> HashMap<String, serde_json::Value> {
    state
        .storage
        .lock()
        .unwrap()
        .get_page_analysis_cache_entries(keys)
}

#[tauri::command]
fn upsert_page_analysis_cache_entries(
    state: State<'_, AppState>,
    entries: HashMap<String, serde_json::Value>,
) -> Result<usize, String> {
    state
        .storage
        .lock()
        .unwrap()
        .upsert_page_analysis_cache_entries(entries)
}

#[tauri::command]
fn delete_page_analysis_cache_entry(
    state: State<'_, AppState>,
    key: String,
) -> Result<bool, String> {
    state
        .storage
        .lock()
        .unwrap()
        .delete_page_analysis_cache_entry(key)
}

#[tauri::command]
fn get_speaking_bank(state: State<'_, AppState>) -> serde_json::Value {
    state.storage.lock().unwrap().read_speaking_bank()
}

#[tauri::command]
fn save_speaking_bank(
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<ActionResult, String> {
    state.storage.lock().unwrap().write_speaking_bank(&payload)?;
    Ok(ActionResult {
        ok: true,
        error: None,
    })
}

#[tauri::command]
async fn coach_speaking_cmd(
    app: AppHandle,
    input: crate::models::SpeakingCoachInput,
) -> Result<crate::models::SpeakingCoachEvaluation, String> {
    let (config_path, data_dir) = {
        let state = app.state::<AppState>();
        let guard = state.storage.lock().unwrap();
        (guard.config_path().to_path_buf(), guard.data_dir().to_path_buf())
    };
    translator::coach_speaking_with_api(&config_path, Some(&data_dir), input).await
}

#[tauri::command]
async fn generate_speaking_drills_cmd(
    app: AppHandle,
    input: crate::models::GenerateSpeakingDrillsInput,
) -> Result<crate::models::GenerateSpeakingDrillsResult, String> {
    let (config_path, data_dir) = {
        let state = app.state::<AppState>();
        let guard = state.storage.lock().unwrap();
        (guard.config_path().to_path_buf(), guard.data_dir().to_path_buf())
    };
    translator::generate_speaking_drills_with_api(&config_path, Some(&data_dir), input).await
}

#[tauri::command]
async fn check_grammar_sentence_cmd(
    app: AppHandle,
    input: crate::models::CheckGrammarSentenceInput,
) -> Result<crate::models::CheckGrammarSentenceResult, String> {
    let (config_path, data_dir) = {
        let state = app.state::<AppState>();
        let guard = state.storage.lock().unwrap();
        (guard.config_path().to_path_buf(), guard.data_dir().to_path_buf())
    };
    translator::check_grammar_sentence_with_api(&config_path, Some(&data_dir), input).await
}

#[tauri::command]
async fn generate_grammar_drills_cmd(
    app: AppHandle,
    input: crate::models::GenerateGrammarDrillsInput,
) -> Result<crate::models::GenerateGrammarDrillsResult, String> {
    let (config_path, data_dir) = {
        let state = app.state::<AppState>();
        let guard = state.storage.lock().unwrap();
        (guard.config_path().to_path_buf(), guard.data_dir().to_path_buf())
    };
    translator::generate_grammar_drills_with_api(&config_path, Some(&data_dir), input).await
}

#[tauri::command]
fn set_window_theme(
    app: AppHandle,
    state: State<'_, AppState>,
    theme: String,
) -> Result<(), String> {
    let is_dark = parse_theme_is_dark(&theme)?;
    state.dark_mode.store(is_dark, Ordering::SeqCst);
    {
        let guard = state.storage.lock().unwrap();
        persist_theme_to_config(guard.config_path(), is_dark)?;
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Some(win) = app.get_webview_window("main") {
        apply_dark_titlebar(&win, is_dark);
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = app;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    let _single_instance_guard = match SingleInstanceGuard::acquire() {
        Ok(Some(guard)) => Some(guard),
        Ok(None) => {
            if !has_tray_launch_flag(std::env::args()) {
                signal_existing_instance_wake();
            }
            return;
        }
        Err(_) => None,
    };

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());

    builder
        .setup(|app| {
            let version = app.package_info().version.to_string();
            let app_data_dir = app.path().app_data_dir().ok();
            let app_config_dir = app.path().app_config_dir().ok();
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                tts::set_audio_cache_dir(cache_dir.join("audio_cache"));
            }
            let storage = Arc::new(Mutex::new(StudyHubStorage::new_with_app_paths(
                app_data_dir,
                app_config_dir,
            )));
            let initial_dark = {
                let guard = storage.lock().unwrap();
                read_theme_is_dark(guard.config_path())
            };
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let watcher = Mutex::new(None);
            let version_for_sync = version.clone();
            let updater = Arc::new(UpdaterManager::new(version));
            let sync_server = Arc::new(SyncServerManager::new());

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let has_tray = setup_tray(app.handle());

            #[cfg(windows)]
            let wake_shutdown = Arc::new(AtomicBool::new(false));
            #[cfg(windows)]
            let wake_event = create_wake_event();
            #[cfg(windows)]
            let wake_event_for_thread = wake_event.clone();
            #[cfg(windows)]
            let wake_shutdown_for_thread = Arc::clone(&wake_shutdown);

            app.manage(AppState {
                storage: Arc::clone(&storage),
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                watcher,
                updater,
                sync_server: Arc::clone(&sync_server),
                dark_mode: AtomicBool::new(initial_dark),
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                window_lock: Mutex::new(()),
                allow_exit: AtomicBool::new(false),
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                has_tray: AtomicBool::new(has_tray),
                #[cfg(windows)]
                wake_shutdown,
                #[cfg(windows)]
                wake_event,
            });

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                let state = app.state::<AppState>();
                restart_watcher(app.handle(), &state.storage, &state.watcher);
                let _ = sync_server.start(
                    Some(app.handle().clone()),
                    storage,
                    version_for_sync,
                    StartSyncServerInput::default(),
                );
            }

            #[cfg(windows)]
            if let Some(ev) = wake_event_for_thread {
                spawn_wake_listener(app.handle().clone(), ev, wake_shutdown_for_thread);
            }

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                let start_in_tray = has_tray_launch_flag(std::env::args());
                if !start_in_tray || !has_tray {
                    create_or_focus_main_window(app.handle());
                }
            }

            #[cfg(any(target_os = "android", target_os = "ios"))]
            let _ = version_for_sync;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_status,
            set_data_dir,
            pick_data_dir,
            open_data_dir,
            get_vocab,
            add_vocab,
            update_vocab,
            delete_vocab,
            record_review,
            export_markdown,
            import_inbox,
            get_quizzes,
            get_flashcards,
            import_quiz,
            get_results,
            save_result,
            lookup_word_cmd,
            import_dict_csv,
            get_translation_status,
            save_translation_config,
            select_translation_profile,
            delete_translation_profile,
            fetch_translation_models,
            translate_word_cmd,
            analyze_page_text_cmd,
            generate_synonym_card_cmd,
            fetch_tts_audio,
            get_update_state,
            check_for_updates,
            download_update,
            quit_and_install,
            open_releases_page,
            open_update_download_url,
            start_sync_server,
            stop_sync_server,
            get_sync_server_status,
            update_sync_server_options,
            probe_sync_peer,
            sync_with_peer,
            export_sync_package_file,
            export_sync_package_base64,
            import_sync_package_base64,
            get_translation_cache,
            save_translation_cache,
            lookup_translation_cache_keys,
            upsert_translation_cache_entries,
            delete_translation_cache_keys,
            delete_translation_cache_by_word,
            get_translation_cache_aliases,
            get_quiz_progress,
            save_quiz_progress,
            get_page_analysis_cache,
            save_page_analysis_cache,
            get_page_analysis_cache_entries,
            upsert_page_analysis_cache_entries,
            delete_page_analysis_cache_entry,
            get_speaking_bank,
            save_speaking_bank,
            coach_speaking_cmd,
            generate_speaking_drills_cmd,
            check_grammar_sentence_cmd,
            generate_grammar_drills_cmd,
            set_window_theme
        ])
        .build(tauri::generate_context!())
        .expect("error while building StudyHub Tauri application")
        .run(|app_handle, event| {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    if code.is_none()
                        && !state.allow_exit.load(Ordering::SeqCst)
                        && state.has_tray.load(Ordering::SeqCst)
                    {
                        api.prevent_exit();
                        return;
                    }
                    #[cfg(windows)]
                    shutdown_wake_listener(&state);
                }
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            let _ = (app_handle, event);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_launch_flags_are_detected() {
        assert!(has_tray_launch_flag(["studyhub.exe", "--tray"]));
        assert!(has_tray_launch_flag(["studyhub.exe", "--minimized"]));
        assert!(has_tray_launch_flag(["studyhub.exe", "--background"]));
        assert!(!has_tray_launch_flag(["studyhub.exe"]));
        assert!(!has_tray_launch_flag(["studyhub.exe", "--foo"]));
        assert!(!has_tray_launch_flag(Vec::<&str>::new()));
    }

    #[test]
    fn theme_config_persistence_preserves_existing_fields() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("studyhub-config.json");

        assert!(!read_theme_is_dark(&cfg_path));
        assert_eq!(parse_theme_is_dark("dark"), Ok(true));
        assert_eq!(parse_theme_is_dark("Light"), Ok(false));
        assert!(parse_theme_is_dark("sepia").is_err());

        std::fs::write(
            &cfg_path,
            r#"{"dataDir":"C:\\Temp\\StudyHub","sync":{"deviceId":"abc"},"translation":{"provider":"openai"}}"#,
        )
        .unwrap();

        persist_theme_to_config(&cfg_path, true).unwrap();
        assert!(read_theme_is_dark(&cfg_path));

        let raw: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(raw["dataDir"], "C:\\Temp\\StudyHub");
        assert_eq!(raw["sync"]["deviceId"], "abc");
        assert_eq!(raw["translation"]["provider"], "openai");
        assert_eq!(raw["theme"], "dark");

        persist_theme_to_config(&cfg_path, false).unwrap();
        assert!(!read_theme_is_dark(&cfg_path));

        let raw_light: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(raw_light["dataDir"], "C:\\Temp\\StudyHub");
        assert_eq!(raw_light["theme"], "light");
    }
}
