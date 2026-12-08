import { useState } from 'react'
import {
  Archive,
  ArrowRight,
  Check,
  ClipboardPaste,
  Copy,
  Download,
  FolderOpen,
  Pause,
  Play,
  QrCode,
  RotateCcw,
  ShieldCheck,
  UserPlus,
  Wifi
} from 'lucide-react'
import { formatBytes, formatEta, formatRate } from '@relayzero/protocol'
import { useAppStore } from '../store/useAppStore'
import { copyTextSafely } from '../transport/relayClient'
import { QrScannerModal } from './QrScannerModal'

export function ReceiveView() {
  const {
    receiveCodeInput,
    receivePhase,
    receiveStatusText,
    receiveError,
    receivePeer,
    receiveFiles,
    receiveTexts,
    receiveZipBusy,
    pairedDevices,
    setReceiveCodeInput,
    joinReceiveSession,
    endReceiveSession,
    downloadFile,
    downloadAllFiles,
    downloadAllAsZip,
    pauseDownload,
    resumeDownload,
    pairConnectedPeer,
    pushToast
  } = useAppStore()

  const [scannerOpen, setScannerOpen] = useState(false)
  const [copiedTextId, setCopiedTextId] = useState<string | null>(null)

  const totalBytes = receiveFiles.reduce((sum, f) => sum + f.offer.size, 0)
  const totalReceivedBytes = receiveFiles.reduce(
    (sum, f) => sum + (f.status === 'completed' ? f.offer.size : f.receivedBytes),
    0
  )
  const overallPct =
    totalBytes > 0
      ? Math.min(100, Math.round((totalReceivedBytes / totalBytes) * 100))
      : receiveFiles.length > 0 && receiveFiles.every((f) => f.status === 'completed')
        ? 100
        : 0
  const activeSpeedBps = receiveFiles.reduce(
    (sum, f) => sum + (f.status === 'downloading' ? f.speedBps : 0),
    0
  )
  const completedCount = receiveFiles.filter((f) => f.status === 'completed').length
  const anyDownloading = receiveFiles.some((f) => f.status === 'downloading')
  const anyPending = receiveFiles.some((f) => f.status === 'idle' || f.status === 'failed')

  const pasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) setReceiveCodeInput(text.trim())
    } catch {
      pushToast({ title: 'Clipboard read blocked', detail: 'Paste manually into the code field.' })
    }
  }

  if (receivePhase === 'connecting') {
    return (
      <div className='rounded-xl border border-slate-200 bg-white p-8 text-center dark:border-slate-800 dark:bg-[#121722]'>
        <div className='mx-auto h-8 w-8 animate-spin rounded-full border-2 border-slate-200 border-t-blue-600 dark:border-slate-700 dark:border-t-blue-400' />
        <h1 className='mt-4 text-lg font-semibold'>Connecting to sender…</h1>
        <p className='mt-1 font-mono text-xs text-slate-500 dark:text-slate-400'>
          {receiveStatusText || 'Verifying join code proof and locating sender…'}
        </p>
        {receiveError && (
          <p className='mt-3 text-xs font-medium text-red-600 dark:text-red-400'>{receiveError}</p>
        )}
        <button
          type='button'
          onClick={() => void endReceiveSession()}
          className='mt-5 rounded-lg border border-slate-200 px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'
        >
          Cancel
        </button>
      </div>
    )
  }

  if (receivePhase === 'connected' || receivePhase === 'ended') {
    const alreadyPaired =
      receivePeer?.devicePubKeyHex &&
      pairedDevices.some((d) => d.devicePubKeyHex === receivePeer.devicePubKeyHex)

    return (
      <div className='space-y-5'>
        <div className='flex flex-wrap items-center justify-between gap-3'>
          <div>
            <div className='flex flex-wrap items-center gap-2.5'>
              <h1 className='text-xl font-semibold tracking-tight'>
                {receivePhase === 'ended' ? 'Session ended' : 'Files ready to receive'}
              </h1>
              {receivePeer && receivePhase === 'connected' && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    receivePeer.connectionMode === 'direct-webrtc'
                      ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                      : 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                  }`}
                >
                  <Wifi className='h-3 w-3' />
                  {receivePeer.connectionMode === 'direct-webrtc'
                    ? 'Direct P2P · E2E'
                    : 'Encrypted Relay · Unlimited & Full Speed'}
                </span>
              )}
            </div>
            <p className='mt-0.5 text-sm text-slate-500 tabular-nums dark:text-slate-400'>
              {receiveFiles.length} {receiveFiles.length === 1 ? 'file' : 'files'}
              {totalReceivedBytes > 0
                ? ` · Downloaded ${formatBytes(totalReceivedBytes)} / ${formatBytes(totalBytes)} (${overallPct}%)`
                : ` (${formatBytes(totalBytes)})`}
              {anyDownloading && activeSpeedBps > 0 ? ` · ${formatRate(activeSpeedBps)}` : ''}
              {receiveTexts.length > 0 ? ` · ${receiveTexts.length} text snippet` : ''}
              {receivePeer ? ` · From ${receivePeer.deviceName}` : ''}
            </p>
            {(anyDownloading || (totalReceivedBytes > 0 && totalReceivedBytes < totalBytes)) && (
              <div className='mt-2 h-1.5 w-full max-w-md overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800'>
                <div
                  className='h-full rounded-full bg-blue-600 transition-all duration-200 dark:bg-blue-500'
                  style={{ width: `${overallPct}%` }}
                />
              </div>
            )}
          </div>

          <div className='flex flex-wrap items-center gap-2'>
            {receivePeer?.devicePubKeyHex && !alreadyPaired && receivePhase === 'connected' && (
              <button
                type='button'
                onClick={() => void pairConnectedPeer(receivePeer.sessionId)}
                className='inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
              >
                <UserPlus className='h-3.5 w-3.5' />
                Pair sender
              </button>
            )}
            <button
              type='button'
              onClick={() => void endReceiveSession()}
              className='rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
            >
              {receivePhase === 'ended' ? 'Back' : 'End session'}
            </button>
            {receivePhase === 'connected' && anyPending && (
              <button
                type='button'
                disabled={anyDownloading}
                onClick={() => void downloadAllFiles()}
                className='inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-blue-700 disabled:opacity-60'
              >
                <Download className='h-3.5 w-3.5' />
                Download all ({formatBytes(totalBytes)})
              </button>
            )}
            {!window.relayZeroDesktop?.isDesktop && completedCount > 1 && (
              <button
                type='button'
                disabled={receiveZipBusy}
                onClick={() => void downloadAllAsZip()}
                className='inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
              >
                <Archive className='h-3.5 w-3.5' />
                {receiveZipBusy ? 'Packing ZIP…' : 'Save as ZIP'}
              </button>
            )}
          </div>
        </div>

        {/* Text snippets */}
        {receiveTexts.length > 0 && (
          <div className='rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#121722]'>
            <h2 className='text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400'>
              Shared text snippets
            </h2>
            <div className='mt-2.5 space-y-2'>
              {receiveTexts.map((txt) => (
                <div
                  key={txt.id}
                  className='flex items-start justify-between gap-3 rounded-lg border border-slate-100 bg-slate-50 p-3 dark:border-slate-800 dark:bg-[#0b0e14]'
                >
                  <pre className='min-w-0 flex-1 whitespace-pre-wrap break-words font-sans text-sm text-slate-800 dark:text-slate-200'>
                    {txt.content}
                  </pre>
                  <button
                    type='button'
                    onClick={() => {
                      void copyTextSafely(txt.content).then((ok) => {
                        if (!ok) return
                        setCopiedTextId(txt.id)
                        setTimeout(
                          () => setCopiedTextId((cur) => (cur === txt.id ? null : cur)),
                          1500
                        )
                      })
                    }}
                    className='inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200'
                  >
                    {copiedTextId === txt.id ? (
                      <Check className='h-3.5 w-3.5 text-emerald-600' />
                    ) : (
                      <Copy className='h-3.5 w-3.5' />
                    )}
                    {copiedTextId === txt.id ? 'Copied' : 'Copy'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* File list */}
        <div className='rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#121722]'>
          <ul className='divide-y divide-slate-100 dark:divide-slate-800'>
            {receiveFiles.map((item) => {
              const pct =
                item.offer.size > 0
                  ? Math.min(100, Math.round((item.receivedBytes / item.offer.size) * 100))
                  : item.status === 'completed'
                    ? 100
                    : 0
              const remaining = Math.max(0, item.offer.size - item.receivedBytes)

              return (
                <li key={item.offer.id} className='p-4'>
                  <div className='flex flex-wrap items-center justify-between gap-3'>
                    <div className='min-w-0 flex-1'>
                      <p className='truncate text-sm font-medium'>
                        {item.offer.relativePath || item.offer.name}
                      </p>
                      <div className='mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums dark:text-slate-400'>
                        {item.status === 'downloading' ? (
                          <>
                            <span className='font-medium text-slate-700 dark:text-slate-200'>
                              {formatBytes(item.receivedBytes)} / {formatBytes(item.offer.size)}
                            </span>
                            <span>·</span>
                            <span>{pct}%</span>
                            <span>·</span>
                            <span>{formatRate(item.speedBps)}</span>
                            <span>·</span>
                            <span>ETA {formatEta(remaining, item.speedBps)}</span>
                          </>
                        ) : item.status === 'paused' ? (
                          <span>
                            Paused · {formatBytes(item.receivedBytes)} / {formatBytes(item.offer.size)} ({pct}%)
                          </span>
                        ) : item.status === 'completed' ? (
                          <>
                            <span>{formatBytes(item.offer.size)}</span>
                            <span className='font-medium text-emerald-600 dark:text-emerald-400'>
                              · Downloaded{item.savedPath ? ` (${item.savedPath})` : ''}
                            </span>
                          </>
                        ) : item.status === 'failed' ? (
                          <>
                            <span>
                              {item.receivedBytes > 0
                                ? `${formatBytes(item.receivedBytes)} / ${formatBytes(item.offer.size)}`
                                : formatBytes(item.offer.size)}
                            </span>
                            <span className='text-red-600 dark:text-red-400'>
                              · {item.error ?? 'Failed'}
                            </span>
                          </>
                        ) : (
                          <span>{formatBytes(item.offer.size)}</span>
                        )}
                      </div>
                    </div>

                    <div className='flex items-center gap-2'>
                      {item.status === 'idle' && receivePhase === 'connected' && (
                        <button
                          type='button'
                          onClick={() => void downloadFile(item.offer.id, true)}
                          className='inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700'
                        >
                          <Download className='h-3.5 w-3.5' />
                          Download
                        </button>
                      )}
                      {item.status === 'downloading' && (
                        <button
                          type='button'
                          onClick={() => void pauseDownload(item.offer.id)}
                          className='inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
                        >
                          <Pause className='h-3.5 w-3.5' />
                          Pause
                        </button>
                      )}
                      {item.status === 'paused' && receivePhase === 'connected' && (
                        <button
                          type='button'
                          onClick={() => void resumeDownload(item.offer.id)}
                          className='inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-blue-700'
                        >
                          <Play className='h-3.5 w-3.5' />
                          Resume
                        </button>
                      )}
                      {item.status === 'failed' && receivePhase === 'connected' && (
                        <button
                          type='button'
                          onClick={() => void resumeDownload(item.offer.id)}
                          className='inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
                        >
                          <RotateCcw className='h-3.5 w-3.5' />
                          Retry
                        </button>
                      )}
                      {item.status === 'completed' &&
                        item.savedPath &&
                        window.relayZeroDesktop?.isDesktop && (
                          <button
                            type='button'
                            onClick={() => void window.relayZeroDesktop?.showInFolder(item.savedPath!)}
                            className='inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
                          >
                            <FolderOpen className='h-3.5 w-3.5' />
                            Show file
                          </button>
                        )}
                    </div>
                  </div>

                  {(item.status === 'downloading' || item.status === 'paused') && (
                    <div className='mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800'>
                      <div
                        className='h-full rounded-full bg-blue-600 transition-all duration-200 dark:bg-blue-500'
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      </div>
    )
  }

  return (
    <div className='space-y-5'>
      <div>
        <h1 className='text-xl font-semibold tracking-tight'>Receive files</h1>
        <p className='mt-0.5 text-sm text-slate-500 dark:text-slate-400'>
          Paste a 64-character join code, a share link, or scan a sender&apos;s QR code. Zero 1 GB cap.
        </p>
      </div>

      <div className='rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-[#121722]'>
        <label htmlFor='join-code-input' className='block text-xs font-medium text-slate-600 dark:text-slate-300'>
          Connection code or share link
        </label>
        <div className='mt-2 flex flex-col gap-2 sm:flex-row'>
          <input
            id='join-code-input'
            value={receiveCodeInput}
            onChange={(e) => setReceiveCodeInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && receiveCodeInput.trim()) {
                void joinReceiveSession(receiveCodeInput)
              }
            }}
            placeholder='Paste 64-character hex code or https://.../#code'
            className='min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 font-mono text-xs text-slate-900 placeholder:font-sans placeholder:text-sm placeholder:text-slate-400 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#0b0e14] dark:text-slate-100'
          />
          <button
            type='button'
            onClick={() => void pasteFromClipboard()}
            className='inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
          >
            <ClipboardPaste className='h-3.5 w-3.5' />
            Paste
          </button>
          <button
            type='button'
            onClick={() => setScannerOpen(true)}
            className='inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
          >
            <QrCode className='h-3.5 w-3.5' />
            Scan QR
          </button>
          <button
            type='button'
            disabled={!receiveCodeInput.trim()}
            onClick={() => void joinReceiveSession(receiveCodeInput)}
            className='inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white transition hover:bg-blue-700 disabled:opacity-50'
          >
            Connect
            <ArrowRight className='h-3.5 w-3.5' />
          </button>
        </div>

        {receiveError && (
          <p className='mt-2.5 text-xs font-medium text-red-600 dark:text-red-400'>{receiveError}</p>
        )}

        <div className='mt-5 flex flex-wrap items-center gap-4 border-t border-slate-100 pt-4 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400'>
          <span className='inline-flex items-center gap-1.5'>
            <ShieldCheck className='h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400' />
            Mutual topic proof + AES-256-GCM
          </span>
          <span>Unlimited direct P2P &amp; relay size</span>
          <span>Full unthrottled relay throughput</span>
        </div>
      </div>

      <QrScannerModal
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onDetected={(code) => {
          setReceiveCodeInput(code)
          void joinReceiveSession(code)
        }}
      />
    </div>
  )
}
