import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Camera,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileArchive,
  Image as ImageIcon,
  Laptop,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Upload,
  Wifi,
  X,
} from 'lucide-react';
import type {
  AppPreferences,
  SyncExchangeReport,
  SyncMode,
  SyncPeerHint,
  SyncPeerInfo,
  SyncServerInfo,
} from '../types/studyhub';
import { studyhubApi } from '../api/studyhubApi';
import { extractErrorMessage } from '../lib/errors';
import { decodeQrFromFile, decodeQrFromSource } from '../lib/qrScanner';
import {
  buildCandidateSyncTargets,
  buildSyncUrlForIp,
  normalizeBaseUrl,
  parseSyncInput,
} from '../lib/syncLogic';

const LAST_SYNC_HOST_KEY = 'studyhub_last_sync_host_v1';
const LAST_SYNC_CODE_KEY = 'studyhub_last_sync_code_v1';
const LAST_SYNC_CANDIDATES_KEY = 'studyhub_last_sync_candidates_v1';

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    const slice = bytes.subarray(i, i + 0x8000);
    chunks.push(String.fromCharCode.apply(null, Array.from(slice)));
  }
  return btoa(chunks.join(''));
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

interface SyncModalProps {
  open: boolean;
  isMobile: boolean;
  initialTab?: 'lan' | 'file';
  preferences: AppPreferences;
  onClose: () => void;
  onSyncSuccess: (report: SyncExchangeReport) => void;
}

export const SyncModal: React.FC<SyncModalProps> = ({
  open,
  isMobile,
  initialTab = 'lan',
  preferences,
  onClose,
  onSyncSuccess,
}) => {
  // Desktop host state
  const [serverInfo, setServerInfo] = useState<SyncServerInfo | null>(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [serverError, setServerError] = useState('');
  const [selectedIp, setSelectedIp] = useState('');
  const [includeTranslationConfig, setIncludeTranslationConfig] = useState(true);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copiedField, setCopiedField] = useState<'code' | 'addr' | null>(null);

  // Mobile client state
  const [syncMode, setSyncMode] = useState<SyncMode>('merge');
  const [manualHost, setManualHost] = useState(() => {
    try {
      return localStorage.getItem(LAST_SYNC_HOST_KEY) || '';
    } catch {
      return '';
    }
  });
  const [manualCode, setManualCode] = useState(() => {
    try {
      return localStorage.getItem(LAST_SYNC_CODE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [savedCandidates, setSavedCandidates] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(LAST_SYNC_CANDIDATES_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  });
  const [syncing, setSyncing] = useState(false);
  const [syncStage, setSyncStage] = useState('');
  const [clientError, setClientError] = useState('');
  const [clientReport, setClientReport] = useState<SyncExchangeReport | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [decodingPhoto, setDecodingPhoto] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const albumInputRef = useRef<HTMLInputElement | null>(null);

  const [syncTab, setSyncTab] = useState<'lan' | 'file'>(initialTab);
  const [packageBusy, setPackageBusy] = useState(false);
  const [packageExportMsg, setPackageExportMsg] = useState('');
  const [packageError, setPackageError] = useState('');
  const [packageReport, setPackageReport] = useState<SyncExchangeReport | null>(null);
  const packageInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setSyncTab(initialTab);
      setPackageError('');
      setPackageExportMsg('');
    }
  }, [open, initialTab]);

  const stopCamera = useCallback(() => {
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current);
      scanTimerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore track stop error
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraOpen(false);
    setCameraStarting(false);
  }, []);

  useEffect(() => {
    if (!open || syncTab !== 'lan') {
      stopCamera();
    }
    return () => {
      stopCamera();
    };
  }, [open, syncTab, stopCamera]);

  // Desktop: always-on LAN gateway while app is running (like Magpie); closing modal keeps gateway alive
  useEffect(() => {
    if (!open || isMobile) return;
    let cancelled = false;
    setServerLoading(true);
    setServerError('');

    void studyhubApi
      .startSyncServer({
        includeTranslationConfig,
        preferencesJson: preferences,
      })
      .then((info) => {
        if (cancelled) return;
        setServerInfo(info);
        setSelectedIp((prev) => prev || info.primaryIp);
      })
      .catch((err) => {
        if (!cancelled) {
          setServerError(extractErrorMessage(err, '启动局域网同步服务失败'));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setServerLoading(false);
        }
      });

    const unlisten = studyhubApi.subscribeSyncStatus((nextInfo) => {
      if (!cancelled) {
        setServerInfo(nextInfo);
      }
    });

    return () => {
      cancelled = true;
      unlisten();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isMobile]);

  // Sync updated preferences / config option to running desktop server
  useEffect(() => {
    if (!open || isMobile || !serverInfo?.running) return;
    void studyhubApi
      .updateSyncServerOptions({
        includeTranslationConfig,
        preferencesJson: preferences,
      })
      .then((info) => setServerInfo(info))
      .catch(() => {});
  }, [open, isMobile, serverInfo?.running, includeTranslationConfig, preferences]);

  const activeSyncUrl = useMemo(() => {
    if (!serverInfo?.running) return '';
    const ip = selectedIp || serverInfo.primaryIp;
    return buildSyncUrlForIp(ip, serverInfo.port, serverInfo.token);
  }, [serverInfo, selectedIp]);

  // Render QR code PNG data URL whenever URL changes
  useEffect(() => {
    if (!activeSyncUrl) {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(activeSyncUrl, {
      width: 240,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#ffffff' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [activeSyncUrl]);

  // Escape to close
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !syncing) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, syncing, onClose]);

  const persistPeerConnectionInfo = useCallback(
    (primaryUrl: string, pairOrToken?: string, hint?: SyncPeerHint | null) => {
      const targetUrl = normalizeBaseUrl(hint?.baseUrl || primaryUrl);
      const nextCode = (hint?.pairCode || pairOrToken || '').trim();
      const candidates = buildCandidateSyncTargets(
        targetUrl,
        hint?.candidateUrls || savedCandidates,
      );
      try {
        if (targetUrl) {
          localStorage.setItem(LAST_SYNC_HOST_KEY, targetUrl);
          setManualHost(targetUrl);
        }
        if (/^\d{6}$/.test(nextCode)) {
          localStorage.setItem(LAST_SYNC_CODE_KEY, nextCode);
          setManualCode(nextCode);
        }
        if (candidates.length > 0) {
          localStorage.setItem(LAST_SYNC_CANDIDATES_KEY, JSON.stringify(candidates));
          setSavedCandidates(candidates);
        }
      } catch {
        // ignore storage quota
      }
    },
    [savedCandidates],
  );

  const syncViaWebViewFetch = useCallback(
    async (
      targetUrl: string,
      secret: string,
      mode: SyncMode,
      prefs: AppPreferences,
    ): Promise<SyncExchangeReport> => {
      const fetchWithTimeout = async (url: string, init: RequestInit, timeoutMs: number) => {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), timeoutMs);
        try {
          return await window.fetch(url, { ...init, signal: controller.signal });
        } finally {
          window.clearTimeout(timer);
        }
      };

      const pingResp = await fetchWithTimeout(
        `${targetUrl}/api/sync/ping?token=${encodeURIComponent(secret)}`,
        { method: 'GET' },
        8000,
      );
      if (pingResp.status === 401) {
        throw new Error('AUTH_401: 配对码或同步令牌不正确，请重新扫码或核对电脑端配对码');
      }
      if (!pingResp.ok) {
        throw new Error(`电脑端返回 HTTP ${pingResp.status}`);
      }
      const peer = (await pingResp.json()) as SyncPeerInfo;
      setSyncStage(
        `已通过系统网络栈连接 ${peer.deviceName}（${peer.quizCount} 测验 · ${peer.vocabCount} 生词），正在同步全部资料…`,
      );

      let reqBody: Blob | undefined;
      if (mode !== 'pull_only') {
        const exported = await studyhubApi.exportSyncPackageBase64({
          includeTranslationConfig: false,
          preferencesJson: prefs,
        });
        const bytes = base64ToUint8Array(exported.base64);
        reqBody = new Blob([bytes.slice().buffer], { type: 'application/gzip' });
      }

      const exResp = await fetchWithTimeout(
        `${targetUrl}/api/sync/exchange-package?token=${encodeURIComponent(secret)}&mode=${mode}`,
        {
          method: 'POST',
          body: reqBody,
        },
        45000,
      );
      if (exResp.status === 401) {
        throw new Error('AUTH_401: 配对码或同步令牌已失效，请重新扫码或核对电脑端配对码');
      }
      if (!exResp.ok) {
        throw new Error(`同步传输失败 (HTTP ${exResp.status})`);
      }

      const buf = await exResp.arrayBuffer();
      const base64 = arrayBufferToBase64(buf);
      return await studyhubApi.importSyncPackageBase64({
        base64,
        mode,
      });
    },
    [],
  );

  const runPeerSync = useCallback(
    async (rawTarget: string, pairCodeInput?: string) => {
      const parsed = parseSyncInput(rawTarget, pairCodeInput);
      if ('error' in parsed) {
        setClientError(parsed.error);
        return;
      }

      const secret = parsed.token || parsed.pairCode || '';
      const targets = buildCandidateSyncTargets(parsed.url, savedCandidates);

      setClientError('');
      setClientReport(null);
      setSyncing(true);
      setSyncStage(`正在连接电脑端 (${targets[0] || parsed.url})…`);
      let lastRustErr = '';
      let lastFetchErr = '';

      try {
        for (const targetUrl of targets) {
          setSyncStage(`正在尝试连接 ${targetUrl}…`);
          try {
            const peer = await studyhubApi.probeSyncPeer({
              url: targetUrl,
              token: parsed.token,
              pairCode: parsed.pairCode,
            });
            setSyncStage(
              `已连接 ${peer.deviceName}（${peer.quizCount} 测验 · ${peer.flashcardCount} 闪卡 · ${peer.vocabCount} 生词），正在同步全部资料…`,
            );

            const report = await studyhubApi.syncWithPeer({
              url: targetUrl,
              token: parsed.token,
              pairCode: parsed.pairCode,
              mode: syncMode,
              preferencesJson: preferences,
            });
            persistPeerConnectionInfo(targetUrl, parsed.pairCode, report.syncPeerHint);
            setClientReport(report);
            onSyncSuccess(report);
            return;
          } catch (rustErr) {
            const rustMsg = extractErrorMessage(rustErr, '连接电脑端失败');
            if (rustMsg.includes('配对码或同步令牌')) {
              setClientError(rustMsg);
              return;
            }
            lastRustErr = rustMsg;
          }

          // Fallback: Android WebView native network stack (fetch)
          try {
            const report = await syncViaWebViewFetch(
              targetUrl,
              secret,
              syncMode,
              preferences,
            );
            persistPeerConnectionInfo(targetUrl, parsed.pairCode, report.syncPeerHint);
            setClientReport(report);
            onSyncSuccess(report);
            return;
          } catch (fetchErr) {
            const fetchMsg = extractErrorMessage(fetchErr, '系统网络请求失败');
            if (fetchMsg.startsWith('AUTH_401:')) {
              setClientError(fetchMsg.replace(/^AUTH_401:\s*/, ''));
              return;
            }
            lastFetchErr = fetchMsg;
          }
        }

        setClientError(
          `无法连接电脑端：Rust 通道（${lastRustErr || '超时'}）；WebView 通道（${lastFetchErr || '失败'}）。请确认同一 Wi-Fi 且电脑端已运行 StudyHub，或改用下方「文件包同步」。`,
        );
      } finally {
        setSyncing(false);
        setSyncStage('');
      }
    },
    [
      syncMode,
      preferences,
      savedCandidates,
      persistPeerConnectionInfo,
      syncViaWebViewFetch,
      onSyncSuccess,
    ],
  );

  // Attach MediaStream after <video> mounts and poll frames until a QR code decodes
  useEffect(() => {
    if (!cameraOpen || !streamRef.current || !videoRef.current) return;
    const video = videoRef.current;
    video.srcObject = streamRef.current;
    void video.play().catch(() => {});

    let inFlight = false;
    let active = true;
    scanTimerRef.current = window.setInterval(() => {
      if (!active || inFlight) return;
      if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return;
      inFlight = true;
      void decodeQrFromSource(video)
        .then((decoded) => {
          if (active && decoded) {
            active = false;
            stopCamera();
            void runPeerSync(decoded);
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    }, 180);

    return () => {
      active = false;
      if (scanTimerRef.current !== null) {
        window.clearInterval(scanTimerRef.current);
        scanTimerRef.current = null;
      }
    };
  }, [cameraOpen, stopCamera, runPeerSync]);

  if (!open) return null;

  const copyText = (text: string, field: 'code' | 'addr') => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedField(field);
      window.setTimeout(() => setCopiedField(null), 1500);
    });
  };

  const startLiveCameraScan = async () => {
    setClientError('');
    if (cameraOpen) {
      stopCamera();
      return;
    }
    const getUserMedia = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
    if (!getUserMedia) {
      setClientError('当前系统 WebView 不支持实时相机预览，请点击下方「拍照识码」或手动输入配对码');
      return;
    }

    setCameraStarting(true);
    try {
      let stream: MediaStream;
      try {
        stream = await getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
      } catch (err) {
        const name = (err as { name?: string })?.name || '';
        if (name === 'OverconstrainedError' || name === 'NotFoundError') {
          stream = await getUserMedia({ video: true, audio: false });
        } else {
          throw err;
        }
      }
      streamRef.current = stream;
      setCameraOpen(true);
    } catch (err) {
      stopCamera();
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setClientError('未获得相机权限，请在系统设置中允许 StudyHub 使用相机，或点击下方「拍照识码」');
      } else {
        setClientError(
          extractErrorMessage(err, '无法启动实时扫码，请点击下方「拍照识码」或手动输入地址与配对码'),
        );
      }
    } finally {
      setCameraStarting(false);
    }
  };

  const handleQrFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setClientError('');
    setDecodingPhoto(true);
    try {
      const decoded = await decodeQrFromFile(file);
      if (decoded) {
        await runPeerSync(decoded);
      } else {
        setClientError('未在照片中识别到二维码，请拉近对准电脑二维码重拍，或直接输入下方地址与配对码');
      }
    } catch (err) {
      setClientError(extractErrorMessage(err, '识别二维码照片失败，请重试或手动输入配对码'));
    } finally {
      setDecodingPhoto(false);
    }
  };

  const handleRefreshLanServer = async () => {
    if (isMobile || serverLoading) return;
    setServerLoading(true);
    setServerError('');
    try {
      await studyhubApi.stopSyncServer().catch(() => {});
      const info = await studyhubApi.startSyncServer({
        includeTranslationConfig,
        preferencesJson: preferences,
      });
      setServerInfo(info);
      setSelectedIp(info.primaryIp);
    } catch (err) {
      setServerError(extractErrorMessage(err, '刷新局域网 IP 失败'));
    } finally {
      setServerLoading(false);
    }
  };

  const handleRotateSyncCredentials = async () => {
    if (isMobile || serverLoading) return;
    setServerLoading(true);
    setServerError('');
    try {
      const info = await studyhubApi.startSyncServer({
        includeTranslationConfig,
        preferencesJson: preferences,
        rotateCredentials: true,
      });
      setServerInfo(info);
      setSelectedIp(info.primaryIp);
    } catch (err) {
      setServerError(extractErrorMessage(err, '重置配对密钥失败'));
    } finally {
      setServerLoading(false);
    }
  };

  const handleToggleServerPaused = async () => {
    if (isMobile || serverLoading) return;
    setServerLoading(true);
    setServerError('');
    try {
      if (serverInfo?.running) {
        const stopped = await studyhubApi.stopSyncServer();
        setServerInfo(stopped);
      } else {
        const started = await studyhubApi.startSyncServer({
          includeTranslationConfig,
          preferencesJson: preferences,
        });
        setServerInfo(started);
        setSelectedIp(started.primaryIp);
      }
    } catch (err) {
      setServerError(extractErrorMessage(err, '切换网关状态失败'));
    } finally {
      setServerLoading(false);
    }
  };

  const handleExportSyncPackage = async () => {
    setPackageError('');
    setPackageExportMsg('');
    setPackageBusy(true);
    try {
      if (!isMobile) {
        const res = await studyhubApi.exportSyncPackageFile({
          includeTranslationConfig,
          preferencesJson: preferences,
        });
        if (!res.canceled) {
          const kb = Math.max(1, Math.round(res.sizeBytes / 1024));
          setPackageExportMsg(
            `已导出 ${res.path || res.filename}（${kb} KB，${res.summary}）。请将该文件发到手机微信/QQ 或用数据线拷贝到手机，在手机 StudyHub 点击「选择同步包导入」即可。`,
          );
        }
      } else {
        const res = await studyhubApi.exportSyncPackageBase64({
          includeTranslationConfig,
          preferencesJson: preferences,
        });
        const bytes = base64ToUint8Array(res.base64);
        const kb = Math.max(1, Math.round(res.sizeBytes / 1024));
        const file = new File([bytes.slice().buffer], res.filename, { type: 'application/gzip' });
        const nav = navigator as Navigator & {
          canShare?: (data?: ShareData) => boolean;
        };
        if (typeof nav.share === 'function' && nav.canShare?.({ files: [file] })) {
          try {
            await nav.share({
              files: [file],
              title: 'StudyHub 同步包',
            });
            setPackageExportMsg(`已分享 ${res.filename}（${kb} KB，${res.summary}）`);
            return;
          } catch (err) {
            if ((err as { name?: string })?.name === 'AbortError') {
              return;
            }
          }
        }
        const blobUrl = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = res.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
        setPackageExportMsg(`已生成下载 ${res.filename}（${kb} KB，${res.summary}）`);
      }
    } catch (err) {
      setPackageError(extractErrorMessage(err, '导出同步包失败'));
    } finally {
      setPackageBusy(false);
    }
  };

  const handleImportSyncPackage = async (file: File | undefined) => {
    if (!file) return;
    setPackageError('');
    setPackageReport(null);
    setPackageBusy(true);
    try {
      const buf = await file.arrayBuffer();
      const base64 = arrayBufferToBase64(buf);
      const report = await studyhubApi.importSyncPackageBase64({
        base64,
        mode: syncMode,
      });
      if (report.syncPeerHint) {
        persistPeerConnectionInfo(
          report.syncPeerHint.baseUrl,
          report.syncPeerHint.pairCode,
          report.syncPeerHint,
        );
      }
      setPackageReport(report);
      onSyncSuccess(report);
    } catch (err) {
      setPackageError(extractErrorMessage(err, '导入同步包失败，请确认选择了 .studyhub.gz 文件'));
    } finally {
      setPackageBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isMobile ? '从电脑扫码同步' : '手机扫码同步'}
      className="fixed inset-0 z-[90] flex items-end justify-center bg-slate-950/60 p-0 backdrop-blur-xs sm:items-center sm:p-4"
      onClick={() => {
        if (!syncing) onClose();
      }}
    >
      <div
        className="w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-t-2xl border border-slate-200 bg-white p-5 shadow-2xl sm:rounded-2xl sm:p-6 dark:border-slate-700 dark:bg-[#131C31]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-4 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-600 text-white dark:bg-blue-500">
              {isMobile ? <Camera className="h-5 w-5" /> : <Smartphone className="h-5 w-5" />}
            </div>
            <div>
              <h2 className="text-lg font-bold text-slate-900 dark:text-slate-50">
                {syncTab === 'file'
                  ? isMobile
                    ? '导入 / 同步全部资料'
                    : '文件包同步全部资料'
                  : isMobile
                    ? '从电脑扫码同步'
                    : '手机扫码同步全部资料'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                测验、闪卡、词库与复习进度、离线词典、AI 缓存及设置
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={syncing || packageBusy}
            onClick={onClose}
            aria-label="关闭同步窗口"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2 rounded-xl bg-slate-100 p-1 dark:bg-slate-800/80">
          <button
            type="button"
            disabled={syncing || packageBusy}
            onClick={() => setSyncTab('lan')}
            className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
              syncTab === 'lan'
                ? 'bg-white text-blue-700 shadow-xs dark:bg-slate-700 dark:text-blue-300'
                : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            <Wifi className="h-3.5 w-3.5" />
            <span>局域网扫码</span>
          </button>
          <button
            type="button"
            disabled={syncing || packageBusy}
            onClick={() => setSyncTab('file')}
            className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
              syncTab === 'file'
                ? 'bg-white text-blue-700 shadow-xs dark:bg-slate-700 dark:text-blue-300'
                : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            <FileArchive className="h-3.5 w-3.5" />
            <span>文件包同步（无视隔离）</span>
          </button>
        </div>

        {syncTab === 'file' ? (
          <div className="mt-5 space-y-4">
            <input
              ref={packageInputRef}
              type="file"
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                void handleImportSyncPackage(file);
              }}
            />

            {isMobile ? (
              <>
                <div className="space-y-3 rounded-xl border border-blue-200 bg-blue-50/70 p-4 dark:border-blue-800/60 dark:bg-blue-950/30">
                  <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    导入电脑同步包 (.studyhub.gz)
                  </div>
                  <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                    选择电脑导出的 <span className="font-mono">.studyhub.gz</span> 文件（微信/QQ/下载目录均可），一键导入全部测验、闪卡、词库、词典与设置。
                  </p>
                  <div className="grid grid-cols-2 gap-2 rounded-xl bg-white/80 p-1 dark:bg-slate-800/80">
                    <button
                      type="button"
                      disabled={packageBusy}
                      onClick={() => setSyncMode('merge')}
                      className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                        syncMode === 'merge'
                          ? 'bg-blue-600 text-white shadow-xs dark:bg-blue-500'
                          : 'text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      双向智能合并（推荐）
                    </button>
                    <button
                      type="button"
                      disabled={packageBusy}
                      onClick={() => setSyncMode('pull_only')}
                      className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                        syncMode === 'pull_only'
                          ? 'bg-blue-600 text-white shadow-xs dark:bg-blue-500'
                          : 'text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      以同步包为准覆盖本机
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={packageBusy}
                    onClick={() => packageInputRef.current?.click()}
                    className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3.5 text-base font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-60 dark:bg-blue-500 dark:hover:bg-blue-600"
                  >
                    {packageBusy ? (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    ) : (
                      <Upload className="h-5 w-5" />
                    )}
                    <span>{packageBusy ? '正在导入处理…' : '选择 .studyhub.gz 文件立即导入'}</span>
                  </button>
                </div>

                {packageError && (
                  <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300">
                    {packageError}
                  </div>
                )}

                {packageReport && (
                  <div className="space-y-1.5 rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-100">
                    <div className="flex items-center gap-1.5 text-sm font-bold text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-4 w-4" />
                      <span>导入成功（来自 {packageReport.peerDevice}）</span>
                    </div>
                    <p>{packageReport.summary}</p>
                    <p className="text-[11px] text-emerald-700/90 dark:text-emerald-300/90">
                      翻译缓存 {packageReport.translationCacheEntries} 条 · 页面预译 {packageReport.pageAnalysisEntries} 块 · 离线词典更新 {packageReport.dictFilesSynced} 个
                    </p>
                  </div>
                )}

                <details className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-700 dark:bg-slate-900/40">
                  <summary className="cursor-pointer select-none text-xs font-semibold text-slate-700 dark:text-slate-200">
                    需要把手机进度发回电脑？点击展开「导出手机同步包」
                  </summary>
                  <div className="mt-3 space-y-3">
                    <label className="flex cursor-pointer items-center justify-between rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-900">
                      <span className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
                        <ShieldCheck className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                        <span>同时包含 AI 翻译接口配置与密钥</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={includeTranslationConfig}
                        onChange={(e) => setIncludeTranslationConfig(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={packageBusy}
                      onClick={() => void handleExportSyncPackage()}
                      className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-100 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
                    >
                      {packageBusy ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Download className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                      )}
                      <span>{packageBusy ? '正在处理…' : '导出本机同步包 (.studyhub.gz)'}</span>
                    </button>
                    {packageExportMsg && (
                      <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-relaxed text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200">
                        {packageExportMsg}
                      </div>
                    )}
                  </div>
                </details>
              </>
            ) : (
              <>
                <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-700 dark:bg-slate-900/40">
                  <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    1. 导出本机同步包
                  </div>
                  <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                    不依赖 Wi-Fi 局域网互通，生成单个 <span className="font-mono">.studyhub.gz</span> 压缩包（含全部测验、闪卡、词库与复习进度、成绩、离线词典、AI 缓存及设置），通过微信文件传输助手或数据线发送到另一台设备即可。
                  </p>
                  <label className="flex cursor-pointer items-center justify-between rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs dark:border-slate-700 dark:bg-slate-900">
                    <span className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
                      <ShieldCheck className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                      <span>同时包含 AI 翻译接口配置与密钥</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={includeTranslationConfig}
                      onChange={(e) => setIncludeTranslationConfig(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={packageBusy}
                    onClick={() => void handleExportSyncPackage()}
                    className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-blue-700 disabled:opacity-60 dark:bg-blue-500 dark:hover:bg-blue-600"
                  >
                    {packageBusy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Download className="h-4 w-4" />
                    )}
                    <span>{packageBusy ? '正在处理…' : '一键导出同步包 (.studyhub.gz)'}</span>
                  </button>
                  {packageExportMsg && (
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-relaxed text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200">
                      {packageExportMsg}
                    </div>
                  )}
                </div>

                <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-700 dark:bg-slate-900/40">
                  <div className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    2. 导入同步包到本机
                  </div>
                  <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-200/70 p-1 dark:bg-slate-800/80">
                    <button
                      type="button"
                      disabled={packageBusy}
                      onClick={() => setSyncMode('merge')}
                      className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                        syncMode === 'merge'
                          ? 'bg-white text-blue-700 shadow-xs dark:bg-slate-700 dark:text-blue-300'
                          : 'text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      双向智能合并（推荐）
                    </button>
                    <button
                      type="button"
                      disabled={packageBusy}
                      onClick={() => setSyncMode('pull_only')}
                      className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                        syncMode === 'pull_only'
                          ? 'bg-white text-blue-700 shadow-xs dark:bg-slate-700 dark:text-blue-300'
                          : 'text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      以同步包为准覆盖本机
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={packageBusy}
                    onClick={() => packageInputRef.current?.click()}
                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-100 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
                  >
                    {packageBusy ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Upload className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                    )}
                    <span>选择同步包导入 (.studyhub.gz)</span>
                  </button>
                </div>

                {packageError && (
                  <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300">
                    {packageError}
                  </div>
                )}

                {packageReport && (
                  <div className="space-y-1.5 rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-100">
                    <div className="flex items-center gap-1.5 text-sm font-bold text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-4 w-4" />
                      <span>导入成功（来自 {packageReport.peerDevice}）</span>
                    </div>
                    <p>{packageReport.summary}</p>
                    <p className="text-[11px] text-emerald-700/90 dark:text-emerald-300/90">
                      翻译缓存 {packageReport.translationCacheEntries} 条 · 页面预译 {packageReport.pageAnalysisEntries} 块 · 离线词典更新 {packageReport.dictFilesSynced} 个
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        ) : !isMobile ? (
          <div className="mt-5 space-y-4">
            {serverLoading ? (
              <div className="flex flex-col items-center justify-center gap-3 py-12 text-sm text-slate-500 dark:text-slate-400">
                <Loader2 className="h-7 w-7 animate-spin text-blue-600" />
                <span>正在启动局域网同步服务并生成二维码…</span>
              </div>
            ) : serverError ? (
              <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300">
                {serverError}
              </div>
            ) : serverInfo?.running ? (
              <>
                <div className="flex flex-col items-center rounded-2xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-700/80 dark:bg-slate-900/50">
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt="StudyHub 局域网同步二维码"
                      className="h-52 w-52 rounded-xl border border-slate-200 bg-white p-2 shadow-xs"
                    />
                  ) : (
                    <div className="flex h-52 w-52 items-center justify-center rounded-xl bg-white text-xs text-slate-400">
                      正在绘制二维码…
                    </div>
                  )}
                  <p className="mt-3 text-center text-xs text-slate-600 dark:text-slate-300">
                    在手机端打开 <strong>StudyHub → 扫码同步</strong> 扫描上方二维码
                  </p>
                </div>

                {serverInfo.candidateIps.length > 1 && (
                  <label className="block space-y-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
                    <span>切换局域网网卡 IP（如手机无法连上可换一个）</span>
                    <select
                      value={selectedIp || serverInfo.primaryIp}
                      onChange={(e) => setSelectedIp(e.target.value)}
                      className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                    >
                      {serverInfo.candidateIps.map((item) => (
                        <option key={item.ip} value={item.ip}>
                          {item.ip} ({item.name}){item.recommended ? ' · 推荐' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 dark:border-slate-700 dark:bg-slate-900/50">
                    <div className="min-w-0">
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">局域网地址</div>
                      <div className="truncate font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {selectedIp || serverInfo.primaryIp}:{serverInfo.port}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        copyText(`${selectedIp || serverInfo.primaryIp}:${serverInfo.port}`, 'addr')
                      }
                      className="ml-2 shrink-0 rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800"
                      title="复制地址"
                    >
                      {copiedField === 'addr' ? (
                        <Check className="h-4 w-4 text-emerald-600" />
                      ) : (
                        <Copy className="h-4 w-4" />
                      )}
                    </button>
                  </div>

                  <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 dark:border-slate-700 dark:bg-slate-900/50">
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">6 位配对码</div>
                      <div className="font-mono text-base font-bold tracking-widest text-blue-600 dark:text-blue-400">
                        {serverInfo.pairCode}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyText(serverInfo.pairCode, 'code')}
                      className="ml-2 shrink-0 rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 dark:text-slate-400 dark:hover:bg-slate-800"
                      title="复制配对码"
                    >
                      {copiedField === 'code' ? (
                        <Check className="h-4 w-4 text-emerald-600" />
                      ) : (
                        <Copy className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                <label className="flex cursor-pointer items-center justify-between rounded-xl border border-slate-200 px-3.5 py-2.5 text-sm dark:border-slate-700">
                  <span className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
                    <ShieldCheck className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                    <span>同时同步 AI 翻译接口配置与密钥</span>
                  </span>
                  <input
                    type="checkbox"
                    checked={includeTranslationConfig}
                    onChange={(e) => setIncludeTranslationConfig(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                </label>

                {serverInfo.syncedCount > 0 && serverInfo.lastSummary ? (
                  <div className="flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-sm text-emerald-800 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold">同步完成（累计 {serverInfo.syncedCount} 次）</div>
                      <div className="mt-0.5 text-xs">{serverInfo.lastSummary}</div>
                    </div>
                  </div>
                ) : null}

                <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50/70 px-3.5 py-2.5 text-xs text-blue-800 dark:border-blue-800/60 dark:bg-blue-950/30 dark:text-blue-200">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Wifi className="h-4 w-4 shrink-0 animate-pulse" />
                      <span className="font-semibold">
                        局域网同步网关已常驻运行（类似 Magpie）
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={serverLoading}
                        onClick={() => void handleRefreshLanServer()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-blue-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:border-blue-700 dark:bg-slate-900 dark:text-blue-300"
                      >
                        <RefreshCw className="h-3 w-3" />
                        <span>刷新 IP</span>
                      </button>
                      <button
                        type="button"
                        disabled={serverLoading}
                        onClick={() => void handleRotateSyncCredentials()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-blue-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:border-blue-700 dark:bg-slate-900 dark:text-blue-300"
                      >
                        <span>重置密钥</span>
                      </button>
                      <button
                        type="button"
                        disabled={serverLoading}
                        onClick={() => void handleToggleServerPaused()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                      >
                        <span>暂停网关</span>
                      </button>
                    </div>
                  </div>
                  <p className="text-[11px] text-blue-700/90 dark:text-blue-300/90">
                    只要电脑端 StudyHub 开着，端口 <span className="font-mono">{serverInfo.port}</span> 和固定配对码就持续可用，手机端记住一次地址后可随时一键直连。
                  </p>
                </div>
              </>
            ) : (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-200">
                <span>局域网同步网关已暂停</span>
                <button
                  type="button"
                  disabled={serverLoading}
                  onClick={() => void handleToggleServerPaused()}
                  className="rounded-lg bg-blue-600 px-3 py-1.5 font-semibold text-white hover:bg-blue-700 dark:bg-blue-500"
                >
                  开启网关
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="mt-5 space-y-4">
            {manualHost.trim() && manualCode.trim() && (
              <div className="space-y-2 rounded-xl border border-blue-200 bg-blue-50/70 p-3.5 dark:border-blue-800/60 dark:bg-blue-950/30">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-blue-900 dark:text-blue-100">
                    已记住电脑网关
                  </span>
                  <span className="truncate font-mono text-[11px] text-blue-700 dark:text-blue-300">
                    {manualHost}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={syncing}
                  onClick={() => void runPeerSync(manualHost, manualCode)}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-blue-700 disabled:opacity-60 dark:bg-blue-500 dark:hover:bg-blue-600"
                >
                  {syncing ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <RefreshCw className="h-4 w-4" />
                  )}
                  <span>{syncing ? '正在同步…' : '一键 Wi-Fi 同步（免扫码）'}</span>
                </button>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-100 p-1 dark:bg-slate-800/80">
              <button
                type="button"
                disabled={syncing}
                onClick={() => setSyncMode('merge')}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                  syncMode === 'merge'
                    ? 'bg-white text-blue-700 shadow-xs dark:bg-slate-700 dark:text-blue-300'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                双向智能合并（推荐）
              </button>
              <button
                type="button"
                disabled={syncing}
                onClick={() => setSyncMode('pull_only')}
                className={`rounded-lg px-3 py-2 text-xs font-semibold transition-colors ${
                  syncMode === 'pull_only'
                    ? 'bg-white text-blue-700 shadow-xs dark:bg-slate-700 dark:text-blue-300'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                以电脑为准覆盖手机
              </button>
            </div>

            {cameraOpen ? (
              <div className="space-y-2.5 rounded-2xl border border-blue-200 bg-slate-950 p-3 dark:border-blue-800/60">
                <div className="relative overflow-hidden rounded-xl bg-black">
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    autoPlay
                    className="aspect-square w-full object-cover"
                  />
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <div className="h-48 w-48 rounded-2xl border-2 border-blue-400/90 shadow-[0_0_0_9999px_rgba(2,6,23,0.45)]" />
                  </div>
                </div>
                <p className="text-center text-xs text-slate-200">
                  请将电脑屏幕上的二维码放入框内
                </p>
                <button
                  type="button"
                  onClick={stopCamera}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800"
                >
                  <X className="h-4 w-4" />
                  <span>取消扫码</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={syncing || cameraStarting || decodingPhoto}
                onClick={() => void startLiveCameraScan()}
                className="flex w-full items-center justify-center gap-2.5 rounded-xl bg-blue-600 px-4 py-3.5 text-base font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-60 dark:bg-blue-500 dark:hover:bg-blue-600"
              >
                {syncing || cameraStarting ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : (
                  <Camera className="h-5 w-5" />
                )}
                <span>
                  {syncing
                    ? '正在同步…'
                    : cameraStarting
                      ? '正在打开相机…'
                      : '打开相机扫码同步'}
                </span>
              </button>
            )}

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={syncing || decodingPhoto}
                onClick={() => {
                  stopCamera();
                  photoInputRef.current?.click();
                }}
                className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {decodingPhoto ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Camera className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                )}
                <span>拍照识码</span>
              </button>
              <button
                type="button"
                disabled={syncing || decodingPhoto}
                onClick={() => {
                  stopCamera();
                  albumInputRef.current?.click();
                }}
                className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <ImageIcon className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                <span>相册选图</span>
              </button>
            </div>

            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                void handleQrFileSelected(file);
              }}
            />
            <input
              ref={albumInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                void handleQrFileSelected(file);
              }}
            />

            {syncing && syncStage && (
              <div className="rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2.5 text-xs text-blue-800 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-200">
                {syncStage}
              </div>
            )}

            {clientError && (
              <div className="space-y-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300">
                <p>{clientError}</p>
                <button
                  type="button"
                  onClick={() => setSyncTab('file')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-red-700 dark:bg-red-500"
                >
                  <FileArchive className="h-3.5 w-3.5" />
                  <span>路由器隔离连不上？改用「文件包同步」→</span>
                </button>
              </div>
            )}

            {clientReport && (
              <div className="space-y-1.5 rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-100">
                <div className="flex items-center gap-1.5 text-sm font-bold text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-4 w-4" />
                  <span>同步成功（来自 {clientReport.peerDevice}）</span>
                </div>
                <p>{clientReport.summary}</p>
                <p className="text-[11px] text-emerald-700/90 dark:text-emerald-300/90">
                  翻译缓存 {clientReport.translationCacheEntries} 条 · 页面预译 {clientReport.pageAnalysisEntries} 块 · 离线词典更新 {clientReport.dictFilesSynced} 个
                </p>
              </div>
            )}

            <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-700 dark:bg-slate-900/40">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                <Laptop className="h-3.5 w-3.5 text-slate-500" />
                <span>手动输入电脑地址与配对码（备用）</span>
              </div>
              <input
                type="text"
                value={manualHost}
                onChange={(e) => setManualHost(e.target.value)}
                placeholder="例如 192.168.1.25:54321"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              />
              <div className="flex gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="6 位配对码"
                  className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-sm tracking-widest text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
                <button
                  type="button"
                  disabled={syncing}
                  onClick={() => void runPeerSync(manualHost, manualCode)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>立即同步</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
