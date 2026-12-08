import { useRef, useState } from 'react'
import {
  Check,
  Copy,
  FileText,
  FolderUp,
  Link2,
  MonitorSmartphone,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  UserPlus,
  Wifi,
  X
} from 'lucide-react'
import { formatBytes, formatRate } from '@relayzero/protocol'
import { useAppStore } from '../store/useAppStore'
import { copyTextSafely } from '../transport/relayClient'
import { QrMatrix } from './QrMatrix'

async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const out: File[] = []
  const items = Array.from(dataTransfer.items ?? [])
  const hasEntries = items.some((item) => typeof item.webkitGetAsEntry === 'function')

  if (!hasEntries) {
    return Array.from(dataTransfer.files ?? [])
  }

  async function walkEntry(entry: FileSystemEntry, prefix: string): Promise<void> {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => {
        ;(entry as FileSystemFileEntry).file(resolve, reject)
      })
      const rel = prefix ? `${prefix}/${file.name}` : file.name
      Object.defineProperty(file, 'webkitRelativePath', { value: rel, configurable: true })
      out.push(file)
      return
    }
    if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader()
      const readAll = async (): Promise<FileSystemEntry[]> => {
        const all: FileSystemEntry[] = []
        while (true) {
          const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
            reader.readEntries(resolve, reject)
          )
          if (batch.length === 0) break
          all.push(...batch)
        }
        return all
      }
      const children = await readAll()
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
      for (const child of children) {
        await walkEntry(child, nextPrefix)
      }
    }
  }

  for (const item of items) {
    const entry = item.webkitGetAsEntry?.()
    if (entry) await walkEntry(entry, '')
  }

  if (out.length === 0 && dataTransfer.files.length > 0) {
    return Array.from(dataTransfer.files)
  }
  return out
}

export function SendView() {
  const {
    sendFiles,
    sendTexts,
    sendPhase,
    sendJoinCode,
    sendPeers,
    sendError,
    lanShareOrigins,
    selectedLanOrigin,
    pairedDevices,
    invitingDeviceKey,
    addSendFiles,
    addNativeFiles,
    addSendText,
    removeSendFile,
    removeSendText,
    clearSendDraft,
    startShareSession,
    endShareSession,
    setSelectedLanOrigin,
    invitePairedDevice,
    pairConnectedPeer,
    pushToast
  } = useAppStore()

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const [dragging, setDragging] = useState(false)
  const [textDraft, setTextDraft] = useState('')
  const [copiedKey, setCopiedKey] = useState<'code' | 'link' | null>(null)

  const totalBytes = sendFiles.reduce((sum, f) => sum + f.size, 0)
  const hasPayload = sendFiles.length > 0 || sendTexts.length > 0

  const handlePickFiles = async () => {
    if (window.relayZeroDesktop?.isDesktop) {
      const picked = await window.relayZeroDesktop.pickFiles()
      if (picked.length > 0) addNativeFiles(picked)
      return
    }
    if (window.relayZeroAndroid?.isAndroidApp?.()) {
      window.relayZeroAndroid.pickFiles()
      return
    }
    fileInputRef.current?.click()
  }

  const handlePickFolder = async () => {
    if (window.relayZeroDesktop?.isDesktop) {
      const picked = await window.relayZeroDesktop.pickFolder()
      if (picked.length > 0) addNativeFiles(picked)
      return
    }
    folderInputRef.current?.click()
  }

  const copyValue = async (kind: 'code' | 'link', value: string) => {
    const ok = await copyTextSafely(value)
    if (!ok) {
      pushToast({ title: 'Copy blocked', detail: 'Copy manually from the box.', variant: 'error' })
      return
    }
    setCopiedKey(kind)
    setTimeout(() => setCopiedKey((cur) => (cur === kind ? null : cur)), 1800)
  }

  const preferredOrigin =
    selectedLanOrigin ??
    lanShareOrigins[0] ??
    (typeof window !== 'undefined' && window.location.protocol.startsWith('http')
      ? window.location.origin
      : 'http://localhost:8787')
  const fallbackOrigins = lanShareOrigins.filter((o) => o !== preferredOrigin).slice(0, 2)
  const webShareUrl =
    fallbackOrigins.length > 0
      ? `${preferredOrigin}/?r=${encodeURIComponent(fallbackOrigins.join(','))}#${sendJoinCode}`
      : `${preferredOrigin}/#${sendJoinCode}`

  if (sendPhase === 'sharing') {
    const onlinePaired = pairedDevices.filter((d) => d.online)

    return (
      <div className='space-y-5'>
        <div className='flex flex-wrap items-center justify-between gap-3'>
          <div>
            <h1 className='text-xl font-semibold tracking-tight'>Share active</h1>
            <p className='mt-0.5 text-sm text-slate-500 dark:text-slate-400'>
              Keep this window open until recipients finish downloading. No size cap on Direct or Relay.
            </p>
          </div>
          <button
            type='button'
            onClick={() => void endShareSession()}
            className='rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 active:scale-[0.98] dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
          >
            End session
          </button>
        </div>

        {sendError && (
          <div className='rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-medium text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300'>
            Transfer issue: {sendError}
          </div>
        )}

        <div className='grid gap-5 md:grid-cols-[224px_minmax(0,1fr)]'>
          <div className='flex flex-col items-center justify-center rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#121722]'>
            <QrMatrix value={webShareUrl} size={184} />
            <span className='mt-2.5 text-[11px] font-medium text-slate-500 dark:text-slate-400'>
              Scan with phone or tablet
            </span>
          </div>

          <div className='flex flex-col justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#121722]'>
            <div className='space-y-3'>
              <div>
                <div className='flex items-center justify-between'>
                  <label className='text-xs font-medium text-slate-500 dark:text-slate-400'>
                    One-time 64-char join code
                  </label>
                  <span className='inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400'>
                    <ShieldCheck className='h-3.5 w-3.5' />
                    E2E Encrypted
                  </span>
                </div>
                <div className='mt-1.5 flex items-center gap-2'>
                  <code className='min-w-0 flex-1 truncate rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-800 dark:border-slate-700 dark:bg-[#0b0e14] dark:text-slate-200'>
                    {sendJoinCode}
                  </code>
                  <button
                    type='button'
                    onClick={() => void copyValue('code', sendJoinCode)}
                    className='inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white transition hover:bg-blue-700 active:scale-[0.98]'
                  >
                    {copiedKey === 'code' ? <Check className='h-3.5 w-3.5' /> : <Copy className='h-3.5 w-3.5' />}
                    {copiedKey === 'code' ? 'Copied' : 'Copy code'}
                  </button>
                </div>
              </div>

              <div>
                <div className='flex items-center justify-between'>
                  <label className='text-xs font-medium text-slate-500 dark:text-slate-400'>
                    Browser share link
                  </label>
                  <span className='inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'>
                    <Sparkles className='h-3 w-3' />
                    Unlimited web link (Free)
                  </span>
                </div>
                <div className='mt-1.5 flex items-center gap-2'>
                  <input
                    readOnly
                    value={webShareUrl}
                    className='min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-700 dark:border-slate-700 dark:bg-[#0b0e14] dark:text-slate-300'
                  />
                  <button
                    type='button'
                    onClick={() => void copyValue('link', webShareUrl)}
                    className='inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 active:scale-[0.98] dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
                  >
                    {copiedKey === 'link' ? <Check className='h-3.5 w-3.5 text-emerald-600' /> : <Link2 className='h-3.5 w-3.5' />}
                    {copiedKey === 'link' ? 'Copied link' : 'Copy link'}
                  </button>
                </div>
                {lanShareOrigins.length > 0 && (
                  <div className='mt-2 space-y-1 text-[11px] text-slate-500 dark:text-slate-400'>
                    <div className='flex flex-wrap items-center gap-1.5'>
                      <span>LAN host:</span>
                      {lanShareOrigins.map((origin) => (
                        <button
                          key={origin}
                          type='button'
                          onClick={() => setSelectedLanOrigin(origin)}
                          className={`rounded-md px-2 py-0.5 font-mono transition ${
                            preferredOrigin === origin
                              ? 'bg-blue-600 text-white'
                              : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
                          }`}
                        >
                          {origin.replace(/^https?:\/\//, '')}
                        </button>
                      ))}
                    </div>
                    <p>
                      Both devices must be on the same Wi-Fi (allow TCP port 8787 in Windows Firewall if prompted) or use the same custom relay URL in Settings.
                    </p>
                  </div>
                )}
              </div>
            </div>

            <div className='flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400'>
              <span className='tabular-nums'>
                Sharing {sendFiles.length} {sendFiles.length === 1 ? 'file' : 'files'}
                {sendTexts.length > 0 ? ` + ${sendTexts.length} text` : ''} ({formatBytes(totalBytes)})
              </span>
              <span className='inline-flex items-center gap-1.5'>
                <span className='h-2 w-2 rounded-full bg-emerald-500' />
                Waiting for peers ({sendPeers.length} connected)
              </span>
            </div>
          </div>
        </div>

        {/* Connected receivers & online paired devices */}
        <div className='grid gap-4 md:grid-cols-2'>
          <div className='rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#121722]'>
            <h2 className='text-sm font-semibold'>Connected receivers</h2>
            {sendPeers.length === 0 ? (
              <p className='mt-3 text-xs text-slate-500 dark:text-slate-400'>
                No receiver connected yet. Share the link, QR code, or 64-character join code.
              </p>
            ) : (
              <ul className='mt-3 divide-y divide-slate-100 dark:divide-slate-800'>
                {sendPeers.map((peer) => {
                  const alreadyPaired =
                    peer.devicePubKeyHex &&
                    pairedDevices.some((d) => d.devicePubKeyHex === peer.devicePubKeyHex)
                  return (
                    <li key={peer.sessionId} className='flex items-center justify-between gap-3 py-2.5'>
                      <div className='min-w-0'>
                        <div className='flex items-center gap-2'>
                          <span className='truncate text-sm font-medium'>{peer.deviceName}</span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                              peer.connectionMode === 'direct-webrtc'
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                                : 'bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                            }`}
                          >
                            <Wifi className='h-3 w-3' />
                            {peer.connectionMode === 'direct-webrtc' ? 'Direct P2P' : 'Encrypted Relay'}
                          </span>
                        </div>
                        <p className='mt-0.5 truncate text-xs text-slate-500 tabular-nums dark:text-slate-400'>
                          {peer.activeFileName
                            ? `Sending ${peer.activeFileName} · ${formatBytes(peer.transferredBytes)} / ${formatBytes(totalBytes)} · ${formatRate(peer.speedBps)}`
                            : peer.transferredBytes > 0
                              ? `${formatBytes(peer.transferredBytes)} / ${formatBytes(totalBytes)} sent`
                              : peer.authenticated
                                ? 'Authenticated & ready'
                                : 'Completing E2E handshake…'}
                        </p>
                      </div>
                      {peer.devicePubKeyHex && !alreadyPaired && (
                        <button
                          type='button'
                          onClick={() => void pairConnectedPeer(peer.sessionId)}
                          className='inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
                        >
                          <UserPlus className='h-3.5 w-3.5' />
                          Pair
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <div className='rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#121722]'>
            <h2 className='text-sm font-semibold'>Online paired devices</h2>
            {onlinePaired.length === 0 ? (
              <p className='mt-3 text-xs text-slate-500 dark:text-slate-400'>
                Pair devices during a transfer to send instant one-click invites next time.
              </p>
            ) : (
              <ul className='mt-3 divide-y divide-slate-100 dark:divide-slate-800'>
                {onlinePaired.map((dev) => (
                  <li key={dev.devicePubKeyHex} className='flex items-center justify-between gap-3 py-2.5'>
                    <div className='flex min-w-0 items-center gap-2.5'>
                      <MonitorSmartphone className='h-4 w-4 shrink-0 text-slate-500' />
                      <div className='min-w-0'>
                        <p className='truncate text-sm font-medium'>{dev.deviceName}</p>
                        <p className='text-xs text-slate-500 dark:text-slate-400'>{dev.platform}</p>
                      </div>
                    </div>
                    <button
                      type='button'
                      disabled={invitingDeviceKey === dev.devicePubKeyHex}
                      onClick={() => void invitePairedDevice(dev.devicePubKeyHex)}
                      className='inline-flex shrink-0 items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700 disabled:opacity-60'
                    >
                      {invitingDeviceKey === dev.devicePubKeyHex ? 'Invited' : 'Invite'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className='space-y-5'>
      <div className='flex flex-wrap items-end justify-between gap-3'>
        <div>
          <h1 className='text-xl font-semibold tracking-tight'>Send files &amp; text</h1>
          <p className='mt-0.5 text-sm text-slate-500 dark:text-slate-400'>
            End-to-end encrypted transfers with zero size cap and unthrottled speed on both P2P and relay.
          </p>
        </div>
      </div>

      {/* Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          void collectDroppedFiles(e.dataTransfer).then((files) => {
            if (files.length > 0) addSendFiles(files)
          })
        }}
        className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-10 text-center transition ${
          dragging
            ? 'border-blue-500 bg-blue-50/70 dark:border-blue-400 dark:bg-blue-950/30'
            : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-[#121722]'
        }`}
      >
        <div className='flex h-11 w-11 items-center justify-center rounded-full bg-blue-50 text-blue-600 dark:bg-blue-950/60 dark:text-blue-400'>
          <Upload className='h-5 w-5' />
        </div>
        <p className='mt-3 text-sm font-medium'>Drop files or folders here to start</p>
        <p className='mt-1 text-xs text-slate-500 dark:text-slate-400'>
          Stream any size directly between devices — 100 MB photos or 500 GB archives.
        </p>

        <div className='mt-5 flex flex-wrap items-center justify-center gap-2.5'>
          <input
            ref={fileInputRef}
            type='file'
            multiple
            className='hidden'
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              if (files.length > 0) addSendFiles(files)
              e.target.value = ''
            }}
          />
          <input
            ref={folderInputRef}
            type='file'
            multiple
            webkitdirectory=''
            className='hidden'
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              if (files.length > 0) addSendFiles(files)
              e.target.value = ''
            }}
          />
          <button
            type='button'
            onClick={() => void handlePickFiles()}
            className='inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-blue-700 active:scale-[0.98]'
          >
            <Plus className='h-3.5 w-3.5' />
            Choose files
          </button>
          <button
            type='button'
            onClick={() => void handlePickFolder()}
            className='inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 active:scale-[0.98] dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
          >
            <FolderUp className='h-3.5 w-3.5' />
            Choose folder
          </button>
        </div>
      </div>

      {/* Text snippet composer */}
      <div className='rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#121722]'>
        <label htmlFor='text-snippet-input' className='text-xs font-medium text-slate-600 dark:text-slate-300'>
          Add encrypted text snippet (optional)
        </label>
        <div className='mt-2 flex gap-2'>
          <input
            id='text-snippet-input'
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && textDraft.trim()) {
                addSendText(textDraft)
                setTextDraft('')
              }
            }}
            placeholder='Paste a secret, API key, URL, or note to send alongside files…'
            className='min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-[#0b0e14] dark:text-slate-100'
          />
          <button
            type='button'
            disabled={!textDraft.trim()}
            onClick={() => {
              addSendText(textDraft)
              setTextDraft('')
              pushToast({ title: 'Text snippet added' })
            }}
            className='rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
          >
            Add text
          </button>
        </div>
      </div>

      {/* Queue summary */}
      {hasPayload && (
        <div className='rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#121722]'>
          <div className='flex items-center justify-between border-b border-slate-100 px-4 py-3 dark:border-slate-800'>
            <div className='text-sm font-medium tabular-nums'>
              {sendFiles.length} {sendFiles.length === 1 ? 'file' : 'files'}
              {sendTexts.length > 0 ? ` · ${sendTexts.length} text` : ''} · {formatBytes(totalBytes)}
            </div>
            <div className='flex items-center gap-2'>
              <button
                type='button'
                onClick={clearSendDraft}
                className='inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200'
              >
                <Trash2 className='h-3.5 w-3.5' />
                Clear
              </button>
              <button
                type='button'
                onClick={() => void startShareSession()}
                className='inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-700 active:scale-[0.98]'
              >
                <Send className='h-3.5 w-3.5' />
                Generate link &amp; send
              </button>
            </div>
          </div>

          <ul className='max-h-64 divide-y divide-slate-100 overflow-y-auto px-4 dark:divide-slate-800'>
            {sendFiles.map((f) => (
              <li key={f.id} className='flex items-center justify-between gap-3 py-2.5'>
                <div className='min-w-0'>
                  <p className='truncate text-sm font-medium'>{f.relativePath || f.name}</p>
                  <p className='text-xs text-slate-500 tabular-nums dark:text-slate-400'>
                    {formatBytes(f.size)}
                  </p>
                </div>
                <button
                  type='button'
                  aria-label={`Remove ${f.name}`}
                  onClick={() => removeSendFile(f.id)}
                  className='rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200'
                >
                  <X className='h-4 w-4' />
                </button>
              </li>
            ))}
            {sendTexts.map((txt) => (
              <li key={txt.id} className='flex items-center justify-between gap-3 py-2.5'>
                <div className='flex min-w-0 items-center gap-2.5'>
                  <FileText className='h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400' />
                  <p className='truncate text-sm text-slate-700 dark:text-slate-200'>{txt.content}</p>
                </div>
                <button
                  type='button'
                  aria-label='Remove text snippet'
                  onClick={() => removeSendText(txt.id)}
                  className='rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200'
                >
                  <X className='h-4 w-4' />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
