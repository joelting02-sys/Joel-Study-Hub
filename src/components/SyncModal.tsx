import React, { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import {
  Camera,
  Check,
  CheckCircle2,
  Copy,
  Laptop,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wifi,
  X,
} from 'lucide-react';
import type {
  AppPreferences,
  SyncExchangeReport,
  SyncMode,
  SyncServerInfo,
} from '../types/studyhub';
import { studyhubApi } from '../api/studyhubApi';
import { extractErrorMessage } from '../lib/errors';
import { buildSyncUrlForIp, parseSyncInput } from '../lib/syncLogic';

const LAST_SYNC_HOST_KEY = 'studyhub_last_sync_host_v1';

interface SyncModalProps {
  open: boolean;
  isMobile: boolean;
  preferences: AppPreferences;
  onClose: () => void;
  onSyncSuccess: (report: SyncExchangeReport) => void;
}

export const SyncModal: React.FC<SyncModalProps> = ({
  open,
  isMobile,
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
  const [manualCode, setManualCode] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [syncStage, setSyncStage] = useState('');
  const [clientError, setClientError] = useState('');
  const [clientReport, setClientReport] = useState<SyncExchangeReport | null>(null);

  // Desktop: start LAN HTTP server while modal is open, stop immediately on close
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
      void studyhubApi.stopSyncServer().catch(() => {});
      setServerInfo(null);
      setQrDataUrl('');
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

  if (!open) return null;

  const copyText = (text: string, field: 'code' | 'addr') => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedField(field);
      window.setTimeout(() => setCopiedField(null), 1500);
    });
  };

  const runPeerSync = async (rawTarget: string, pairCodeInput?: string) => {
    const parsed = parseSyncInput(rawTarget, pairCodeInput);
    if ('error' in parsed) {
      setClientError(parsed.error);
      return;
    }

    setClientError('');
    setClientReport(null);
    setSyncing(true);
    setSyncStage('正在连接电脑端…');
    try {
      try {
        const hostOnly = parsed.url.replace(/^https?:\/\//, '');
        localStorage.setItem(LAST_SYNC_HOST_KEY, hostOnly);
        setManualHost(hostOnly);
      } catch {
        // ignore storage quota
      }

      const peer = await studyhubApi.probeSyncPeer({
        url: parsed.url,
        token: parsed.token,
        pairCode: parsed.pairCode,
      });
      setSyncStage(
        `已连接 ${peer.deviceName}（${peer.quizCount} 测验 · ${peer.flashcardCount} 闪卡 · ${peer.vocabCount} 生词），正在同步全部资料…`,
      );

      const report = await studyhubApi.syncWithPeer({
        url: parsed.url,
        token: parsed.token,
        pairCode: parsed.pairCode,
        mode: syncMode,
        preferencesJson: preferences,
      });
      setClientReport(report);
      onSyncSuccess(report);
    } catch (err) {
      setClientError(extractErrorMessage(err, '同步失败，请确认手机和电脑处于同一 Wi-Fi'));
    } finally {
      setSyncing(false);
      setSyncStage('');
    }
  };

  const handleScanQr = async () => {
    setClientError('');
    try {
      const scanner = await import('@tauri-apps/plugin-barcode-scanner');
      let perm = await scanner.checkPermissions();
      if (perm !== 'granted') {
        perm = await scanner.requestPermissions();
      }
      if (perm !== 'granted') {
        setClientError('需要授予相机权限才能扫码，或请使用下方「手动输入地址与配对码」');
        return;
      }
      const scanned = await scanner.scan({
        windowed: false,
        formats: [scanner.Format.QRCode],
      });
      if (scanned?.content) {
        await runPeerSync(scanned.content);
      }
    } catch (err) {
      const msg = extractErrorMessage(err, '扫码已取消或当前设备不支持相机扫码');
      if (!msg.toLowerCase().includes('cancel')) {
        setClientError(msg);
      }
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
                {isMobile ? '从电脑扫码同步' : '手机扫码同步全部资料'}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                测验、闪卡、词库与复习进度、离线词典、AI 缓存及设置
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={syncing}
            onClick={onClose}
            aria-label="关闭同步窗口"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {!isMobile ? (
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
                    <div>
                      <div className="font-semibold">同步完成（累计 {serverInfo.syncedCount} 次）</div>
                      <div className="mt-0.5 text-xs">{serverInfo.lastSummary}</div>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 rounded-xl border border-blue-200 bg-blue-50/70 px-3.5 py-2.5 text-xs text-blue-800 dark:border-blue-800/60 dark:bg-blue-950/30 dark:text-blue-200">
                    <Wifi className="h-4 w-4 shrink-0 animate-pulse" />
                    <span>
                      等待手机连接中… 请确保手机与电脑在同一 Wi-Fi（关闭本窗口后端口自动释放）。
                    </span>
                  </div>
                )}
              </>
            ) : null}
          </div>
        ) : (
          <div className="mt-5 space-y-4">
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

            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleScanQr()}
              className="flex w-full items-center justify-center gap-2.5 rounded-xl bg-blue-600 px-4 py-3.5 text-base font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-60 dark:bg-blue-500 dark:hover:bg-blue-600"
            >
              {syncing ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <Camera className="h-5 w-5" />
              )}
              <span>{syncing ? '正在同步…' : '打开相机扫码同步'}</span>
            </button>

            {syncing && syncStage && (
              <div className="rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2.5 text-xs text-blue-800 dark:border-blue-800/60 dark:bg-blue-950/40 dark:text-blue-200">
                {syncStage}
              </div>
            )}

            {clientError && (
              <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-300">
                {clientError}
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
