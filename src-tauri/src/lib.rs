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
    TranslationApiStatus, TtsAudioInput, TtsAudioResult, UpdateVocabPatch, VocabFile,
    VocabInboxFile,
};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::path::Path;
use std::sync::{Arc, Mutex};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::time::{Duration, Instant};
use storage::StudyHubStorage;
use sync::SyncServerManager;
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use updater::UpdaterManager;

struct AppState {
    storage: Arc<Mutex<StudyHubStorage>>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    watcher: Mutex<Option<RecommendedWatcher>>,
    updater: Arc<UpdaterManager>,
    sync_server: Arc<SyncServerManager>,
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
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
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let watcher = Mutex::new(None);
            let version_for_sync = version.clone();
            let updater = Arc::new(UpdaterManager::new(version));
            let sync_server = Arc::new(SyncServerManager::new());

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            restart_watcher(app.handle(), &storage, &watcher);

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                let storage_for_sync = Arc::clone(&storage);
                let server_for_sync = Arc::clone(&sync_server);
                let _ = server_for_sync.start(
                    Some(app.handle().clone()),
                    storage_for_sync,
                    version_for_sync,
                    StartSyncServerInput::default(),
                );
            }

            app.manage(AppState {
                storage,
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                watcher,
                updater,
                sync_server,
            });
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
            get_quiz_progress,
            save_quiz_progress,
            get_page_analysis_cache,
            save_page_analysis_cache,
            get_speaking_bank,
            save_speaking_bank,
            coach_speaking_cmd,
            generate_speaking_drills_cmd,
            check_grammar_sentence_cmd,
            generate_grammar_drills_cmd
        ])
        .run(tauri::generate_context!())
        .expect("error while running StudyHub Tauri application");
}
