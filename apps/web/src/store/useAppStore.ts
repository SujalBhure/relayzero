import { create } from 'zustand'
import {
  ChunkBitmap,
  deriveDiscoveryId,
  formatBytes,
  formatRate,
  generateFileId,
  generateJoinCode,
  generatePersistentDeviceIdentity,
  parseJoinTarget,
  type FileOffer,
  type RelayModeSetting,
  type SignalingServerMessage,
  type TextOffer
} from '@relayzero/protocol'
import {
  discoverLanSenders,
  fetchServerLanUrls,
  normalizeRelayWsUrl,
  RelaySocketClient,
  resolveDefaultRelayUrl
} from '../transport/relayClient'
import { TransferSessionController } from '../transport/peerSession'
import { bundleAndDownloadZip } from '../storage/fileSink'
import type {
  AppTab,
  ConnectedPeerView,
  IncomingInvite,
  PairedDevice,
  ReceiveFileView,
  RelaySettingsState,
  SelectedSendFile,
  SelectedSendText,
  ThemeMode,
  ToastNotice
} from '../types'

const STORAGE_IDENTITY = 'relayzero.identity.v1'
const STORAGE_DEVICE_NAME = 'relayzero.deviceName.v1'
const STORAGE_PAIRED = 'relayzero.pairedDevices.v1'
const STORAGE_SETTINGS = 'relayzero.settings.v1'
const STORAGE_THEME = 'relayzero.theme.v1'
const CONNECT_SEARCH_TIMEOUT_MS = 15000

function detectPlatformName(): string {
  if (window.relayZeroDesktop?.isDesktop) {
    return window.relayZeroDesktop.platform === 'darwin'
      ? 'macOS Desktop'
      : window.relayZeroDesktop.platform === 'win32'
        ? 'Windows Desktop'
        : 'Linux Desktop'
  }
  if (window.relayZeroAndroid?.isAndroidApp?.()) {
    return 'Android App'
  }
  const ua = navigator.userAgent.toLowerCase()
  if (ua.includes('android')) return 'Android Web'
  if (ua.includes('iphone') || ua.includes('ipad')) return 'iOS Web'
  if (ua.includes('mac')) return 'macOS Web'
  if (ua.includes('win')) return 'Windows Web'
  if (ua.includes('linux')) return 'Linux Web'
  return 'Web Browser'
}

function defaultDeviceName(): string {
  try {
    const saved = localStorage.getItem(STORAGE_DEVICE_NAME)
    if (saved) return saved
  } catch {
    // ignore
  }
  return `${detectPlatformName().split(' ')[0]} Device`
}

function readJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeJsonStorage(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // ignore quota errors
  }
}

function getEffectiveRelayUrl(settings: RelaySettingsState): string {
  if (settings.mode === 'custom' && settings.customUrl) {
    return normalizeRelayWsUrl(settings.customUrl) ?? settings.defaultUrl
  }
  return settings.defaultUrl
}

const initialDefaultUrl = resolveDefaultRelayUrl()
const savedSettings = readJsonStorage<Partial<RelaySettingsState>>(STORAGE_SETTINGS, {})
const initialSettings: RelaySettingsState = {
  mode: savedSettings.mode ?? 'auto',
  customUrl: savedSettings.customUrl ?? '',
  defaultUrl: initialDefaultUrl,
  autoDownloadToFolder: savedSettings.autoDownloadToFolder ?? true,
  downloadFolderPath: savedSettings.downloadFolderPath ?? null,
  embedRelayEnabled: savedSettings.embedRelayEnabled ?? true,
  embedRelayPort: savedSettings.embedRelayPort ?? 8787,
  runInBackgroundTray: savedSettings.runInBackgroundTray ?? true
}

let sharedRelaySocket: RelaySocketClient | null = null
let sessionRelaySocket: RelaySocketClient | null = null
let activeController: TransferSessionController | null = null
let receiveSearchTimer: ReturnType<typeof setTimeout> | null = null
let activeWakeLock: { release: () => Promise<void> } | null = null
let appInitPromise: Promise<void> | null = null
const completedBlobs = new Map<string, { path: string; blob: Blob }>()

function ensureRelaySocket(url: string): RelaySocketClient {
  if (!sharedRelaySocket) {
    sharedRelaySocket = new RelaySocketClient(url)
  } else {
    sharedRelaySocket.setUrl(url)
  }
  return sharedRelaySocket
}

function clearReceiveTimeout(): void {
  if (receiveSearchTimer) {
    clearTimeout(receiveSearchTimer)
    receiveSearchTimer = null
  }
}

/**
 * Probes candidate relay WebSocket URLs in parallel and returns the best reachable one:
 * - Prefers an endpoint whose room already contains an active sender
 * - Falls back to the fastest reachable WebSocket endpoint
 */
async function selectBestRelayUrl(
  candidates: string[],
  discoveryId: string
): Promise<string | null> {
  const unique = Array.from(new Set(candidates.filter(Boolean)))
  if (unique.length === 0) return null
  if (unique.length === 1) return unique[0]!

  const probeOne = (
    wsUrl: string
  ): Promise<{ url: string; reachable: boolean; hasSender: boolean }> =>
    new Promise((resolve) => {
      let settled = false
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null
      const done = (reachable: boolean, hasSender: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (fallbackTimer) clearTimeout(fallbackTimer)
        try {
          ws.close()
        } catch {
          // ignore
        }
        resolve({ url: wsUrl, reachable, hasSender })
      }

      const ws = new WebSocket(wsUrl)
      const timer = setTimeout(() => done(false, false), 3000)

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'check-room', discoveryId }))
        ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
      }

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return
        try {
          const msg = JSON.parse(ev.data) as SignalingServerMessage
          if (msg.type === 'room-status') {
            done(true, msg.hasSender)
          } else if (msg.type === 'pong' && !fallbackTimer) {
            fallbackTimer = setTimeout(() => done(true, false), 250)
          }
        } catch {
          // ignore
        }
      }

      ws.onerror = () => done(false, false)
      ws.onclose = () => done(false, false)
    })

  const results = await Promise.all(unique.map((u) => probeOne(u)))
  const withSender = results.find((r) => r.hasSender)
  if (withSender) return withSender.url
  const reachable = results.find((r) => r.reachable)
  return reachable ? reachable.url : null
}

async function setBackgroundKeepAlive(active: boolean, title: string, detail: string): Promise<void> {
  if (window.relayZeroDesktop?.isDesktop) {
    await window.relayZeroDesktop.setTransferActive(active, active ? `${title} · ${detail}` : undefined)
  }
  if (window.relayZeroAndroid?.isAndroidApp?.()) {
    window.relayZeroAndroid.setTransferActive(active, title, detail)
  }

  if (active) {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> }
    }
    if (!activeWakeLock && nav.wakeLock?.request) {
      try {
        activeWakeLock = await nav.wakeLock.request('screen')
      } catch {
        // WakeLock optional if window is not visible
      }
    }
  } else if (activeWakeLock) {
    try {
      await activeWakeLock.release()
    } catch {
      // ignore
    }
    activeWakeLock = null
  }
}

export interface AppStoreState {
  activeTab: AppTab
  theme: ThemeMode
  devicePubKeyHex: string
  deviceName: string
  platform: string
  relayConnected: boolean
  lanShareOrigins: string[]
  selectedLanOrigin: string | null
  pairedDevices: PairedDevice[]
  incomingInvite: IncomingInvite | null
  pendingPairRequest: {
    peerSessionId: string
    devicePubKeyHex: string
    deviceName: string
    platform: string
  } | null
  toasts: ToastNotice[]
  settings: RelaySettingsState

  // Send state
  sendFiles: SelectedSendFile[]
  sendTexts: SelectedSendText[]
  sendPhase: 'selecting' | 'sharing'
  sendJoinCode: string
  sendPeers: ConnectedPeerView[]
  sendError: string | null
  invitingDeviceKey: string | null

  // Receive state
  receiveCodeInput: string
  receivePhase: 'idle' | 'connecting' | 'connected' | 'ended'
  receiveStatusText: string
  receiveError: string | null
  receivePeerSessionId: string | null
  receiveTransferId: string | null
  receivePeer: ConnectedPeerView | null
  receiveFiles: ReceiveFileView[]
  receiveTexts: TextOffer[]
  receiveZipBusy: boolean

  // Actions
  init: () => Promise<void>
  setTab: (tab: AppTab) => void
  setTheme: (theme: ThemeMode) => void
  setDeviceName: (name: string) => void
  setSelectedLanOrigin: (origin: string) => void
  updateSettings: (patch: Partial<RelaySettingsState>) => Promise<void>
  pushToast: (toast: Omit<ToastNotice, 'id'>) => void
  dismissToast: (id: string) => void

  // Send actions
  addSendFiles: (files: File[]) => void
  addNativeFiles: (items: Array<{ path: string; relativePath?: string; name: string; size: number }>) => void
  addAndroidUriFiles: (items: Array<{ uri: string; name: string; size: number; mimeType?: string }>) => void
  addSendText: (content: string) => void
  removeSendFile: (id: string) => void
  removeSendText: (id: string) => void
  clearSendDraft: () => void
  startShareSession: () => Promise<void>
  endShareSession: () => Promise<void>
  invitePairedDevice: (devicePubKeyHex: string) => Promise<void>

  // Receive actions
  setReceiveCodeInput: (code: string) => void
  joinReceiveSession: (rawCode: string) => Promise<void>
  endReceiveSession: () => Promise<void>
  downloadFile: (fileId: string, preferSavePicker?: boolean) => Promise<void>
  downloadAllFiles: () => Promise<void>
  downloadAllAsZip: () => Promise<void>
  pauseDownload: (fileId: string) => Promise<void>
  resumeDownload: (fileId: string) => Promise<void>

  // Pairing & invite actions
  pairConnectedPeer: (peerSessionId?: string) => Promise<void>
  acceptPendingPair: () => Promise<void>
  dismissPendingPair: () => void
  toggleDeviceAutoAccept: (devicePubKeyHex: string) => void
  renamePairedDevice: (devicePubKeyHex: string, nextName: string) => void
  removePairedDevice: (devicePubKeyHex: string) => void
  acceptIncomingInvite: () => Promise<void>
  declineIncomingInvite: () => void
}

export const useAppStore = create<AppStoreState>((set, get) => ({
  activeTab: 'send',
  theme: (readJsonStorage<ThemeMode | null>(STORAGE_THEME, null) ?? 'system') as ThemeMode,
  devicePubKeyHex: '',
  deviceName: defaultDeviceName(),
  platform: detectPlatformName(),
  relayConnected: false,
  lanShareOrigins: [],
  selectedLanOrigin: null,
  pairedDevices: readJsonStorage<PairedDevice[]>(STORAGE_PAIRED, []),
  incomingInvite: null,
  pendingPairRequest: null,
  toasts: [],
  settings: initialSettings,

  sendFiles: [],
  sendTexts: [],
  sendPhase: 'selecting',
  sendJoinCode: '',
  sendPeers: [],
  sendError: null,
  invitingDeviceKey: null,

  receiveCodeInput: '',
  receivePhase: 'idle',
  receiveStatusText: '',
  receiveError: null,
  receivePeerSessionId: null,
  receiveTransferId: null,
  receivePeer: null,
  receiveFiles: [],
  receiveTexts: [],
  receiveZipBusy: false,

  init: async () => {
    if (appInitPromise) return appInitPromise
    appInitPromise = (async () => {
      let identity = readJsonStorage<{ devicePubKeyHex: string } | null>(STORAGE_IDENTITY, null)
    if (!identity?.devicePubKeyHex) {
      identity = await generatePersistentDeviceIdentity()
      writeJsonStorage(STORAGE_IDENTITY, identity)
    }
    set({ devicePubKeyHex: identity.devicePubKeyHex })

    if (window.relayZeroDesktop?.isDesktop) {
      const folder =
        get().settings.downloadFolderPath ||
        (await window.relayZeroDesktop.getDefaultDownloadFolder())
      const relayInfo = await window.relayZeroDesktop.getEmbeddedRelayInfo()
      await window.relayZeroDesktop.setBackgroundTray(get().settings.runInBackgroundTray)
      const nextSettings: RelaySettingsState = {
        ...get().settings,
        downloadFolderPath: folder,
        defaultUrl: relayInfo.url ?? get().settings.defaultUrl,
        embedRelayEnabled: relayInfo.running,
        embedRelayPort: relayInfo.port
      }
      set({
        settings: nextSettings,
        lanShareOrigins: relayInfo.lanUrls,
        selectedLanOrigin: relayInfo.lanUrls[0] ?? null
      })

      window.relayZeroDesktop.onDeepLink((url) => {
        const parsed = parseJoinTarget(url)
        if (parsed) {
          set({ activeTab: 'receive', receiveCodeInput: url })
          void get().joinReceiveSession(url)
        }
      })
    }

    if (window.relayZeroAndroid?.isAndroidApp?.()) {
      try {
        const lanUrls = JSON.parse(window.relayZeroAndroid.getLanUrlsJson()) as string[]
        set({ lanShareOrigins: lanUrls, selectedLanOrigin: lanUrls[0] ?? null })
      } catch {
        // ignore
      }
      window.relayZeroAndroid.onFilesPicked = (items) => {
        if (Array.isArray(items) && items.length > 0) {
          get().addAndroidUriFiles(items)
        }
      }
    }

    const connectPresence = async () => {
      const state = get()
      const effUrl = getEffectiveRelayUrl(state.settings)
      const ws = ensureRelaySocket(effUrl)
      ws.onOpen(() => {
        set({ relayConnected: true })
        const cur = get()
        if (cur.devicePubKeyHex) {
          ws.sendJson({
            type: 'register-device',
            devicePubKeyHex: cur.devicePubKeyHex,
            deviceName: cur.deviceName,
            platform: cur.platform
          })
          ws.sendJson({
            type: 'watch-devices',
            devicePubKeys: cur.pairedDevices.map((d) => d.devicePubKeyHex)
          })
        }
        if (cur.lanShareOrigins.length === 0) {
          void fetchServerLanUrls(effUrl).then((urls) => {
            if (urls.length > 0) {
              set({ lanShareOrigins: urls, selectedLanOrigin: urls[0] ?? null })
            }
          })
        }
      })
      ws.onClose(() => set({ relayConnected: false }))
      ws.onJson((msg) => {
        if (msg.type === 'device-presence') {
          const onlineSet = new Set(msg.online)
          set((s) => ({
            pairedDevices: s.pairedDevices.map((d) => ({
              ...d,
              online: onlineSet.has(d.devicePubKeyHex)
            }))
          }))
        } else if (msg.type === 'device-invite') {
          const paired = get().pairedDevices.find(
            (d) => d.devicePubKeyHex === msg.fromDevicePubKeyHex
          )
          const invite: IncomingInvite = {
            fromDevicePubKeyHex: msg.fromDevicePubKeyHex,
            fromDeviceName: paired?.deviceName ?? msg.fromDeviceName,
            fromPlatform: msg.fromPlatform,
            joinCode: msg.joinCode,
            fileCount: msg.fileCount,
            textCount: msg.textCount,
            totalBytes: msg.totalBytes
          }
          if (paired?.autoAccept) {
            set({ incomingInvite: invite, activeTab: 'receive', receiveCodeInput: invite.joinCode })
            void get().acceptIncomingInvite()
          } else {
            set({ incomingInvite: invite })
          }
        }
      })

      try {
        await ws.ensureConnected()
      } catch {
        // Offline / server not yet running
      }
    }

    await connectPresence()

    const handleHashJoin = () => {
      const target = parseJoinTarget(window.location.href)
      if (target) {
        const fullInput = window.location.href
        window.history.replaceState(null, '', window.location.pathname)
        set({ activeTab: 'receive', receiveCodeInput: fullInput })
        void get().joinReceiveSession(fullInput)
      }
    }
      handleHashJoin()
      window.addEventListener('hashchange', handleHashJoin)
    })()
    return appInitPromise
  },

  setTab: (tab) => set({ activeTab: tab }),

  setTheme: (theme) => {
    writeJsonStorage(STORAGE_THEME, theme)
    set({ theme })
  },

  setDeviceName: (name) => {
    const clean = name.trim() || 'RelayZero Device'
    try {
      localStorage.setItem(STORAGE_DEVICE_NAME, clean)
    } catch {
      // ignore
    }
    set({ deviceName: clean })
    const ws = sharedRelaySocket
    if (ws?.isOpen() && get().devicePubKeyHex) {
      ws.sendJson({
        type: 'register-device',
        devicePubKeyHex: get().devicePubKeyHex,
        deviceName: clean,
        platform: get().platform
      })
    }
  },

  setSelectedLanOrigin: (origin) => set({ selectedLanOrigin: origin }),

  updateSettings: async (patch) => {
    const next = { ...get().settings, ...patch }
    if (patch.embedRelayEnabled !== undefined && window.relayZeroDesktop?.isDesktop) {
      const info = await window.relayZeroDesktop.toggleEmbeddedRelay(
        patch.embedRelayEnabled,
        next.embedRelayPort
      )
      next.embedRelayEnabled = info.running
      next.embedRelayPort = info.port
      if (info.url) next.defaultUrl = info.url
      set({ lanShareOrigins: info.lanUrls, selectedLanOrigin: info.lanUrls[0] ?? null })
    }
    if (patch.runInBackgroundTray !== undefined && window.relayZeroDesktop?.isDesktop) {
      await window.relayZeroDesktop.setBackgroundTray(patch.runInBackgroundTray)
    }
    writeJsonStorage(STORAGE_SETTINGS, next)
    set({ settings: next })

    const ws = ensureRelaySocket(getEffectiveRelayUrl(next))
    try {
      await ws.ensureConnected()
    } catch {
      // ignore
    }
  },

  pushToast: (toast) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    set((s) => ({ toasts: [...s.toasts, { ...toast, id }] }))
    setTimeout(() => {
      get().dismissToast(id)
    }, 4000)
  },

  dismissToast: (id) =>
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  addSendFiles: (files) => {
    const items: SelectedSendFile[] = files.map((file) => ({
      id: generateFileId(),
      file,
      name: file.name,
      relativePath:
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream'
    }))
    set((s) => ({ sendFiles: [...s.sendFiles, ...items] }))
  },

  addNativeFiles: (items) => {
    const mapped: SelectedSendFile[] = items.map((item) => ({
      id: generateFileId(),
      nativePath: item.path,
      name: item.name,
      relativePath: item.relativePath || item.name,
      size: item.size,
      mimeType: 'application/octet-stream'
    }))
    set((s) => ({ sendFiles: [...s.sendFiles, ...mapped] }))
  },

  addAndroidUriFiles: (items) => {
    const mapped: SelectedSendFile[] = items.map((item) => ({
      id: generateFileId(),
      contentUri: item.uri,
      name: item.name,
      relativePath: item.name,
      size: item.size,
      mimeType: item.mimeType || 'application/octet-stream'
    }))
    set((s) => ({ sendFiles: [...s.sendFiles, ...mapped] }))
  },

  addSendText: (content) => {
    const trimmed = content.trim()
    if (!trimmed) return
    set((s) => ({
      sendTexts: [
        ...s.sendTexts,
        { id: generateFileId(), content: trimmed, createdAt: Date.now() }
      ]
    }))
  },

  removeSendFile: (id) =>
    set((s) => ({ sendFiles: s.sendFiles.filter((f) => f.id !== id) })),

  removeSendText: (id) =>
    set((s) => ({ sendTexts: s.sendTexts.filter((t) => t.id !== id) })),

  clearSendDraft: () => set({ sendFiles: [], sendTexts: [] }),

  startShareSession: async () => {
    const state = get()
    if (state.sendFiles.length === 0 && state.sendTexts.length === 0) return
    if (activeController) {
      await activeController.close()
      activeController = null
    }

    const joinCode = generateJoinCode()
    const ws = ensureRelaySocket(getEffectiveRelayUrl(state.settings))
    const totalBytes = state.sendFiles.reduce((sum, f) => sum + f.size, 0)

    set({ sendPhase: 'sharing', sendJoinCode: joinCode, sendPeers: [], sendError: null })
    await setBackgroundKeepAlive(
      true,
      'RelayZero Sending in Background',
      `${state.sendFiles.length} file(s) · ${formatBytes(totalBytes)}`
    )

    try {
      const controller = await TransferSessionController.create({
        joinCode,
        role: 'sender',
        relay: ws,
        relayMode: state.settings.mode,
        deviceName: state.deviceName,
        platform: state.platform,
        devicePubKeyHex: state.devicePubKeyHex,
        events: {
          onPeerUpdated: (peer) => {
            set((s) => {
              const exists = s.sendPeers.some((p) => p.sessionId === peer.sessionId)
              return {
                sendPeers: exists
                  ? s.sendPeers.map((p) => (p.sessionId === peer.sessionId ? peer : p))
                  : [...s.sendPeers, peer]
              }
            })
            if (peer.speedBps > 0) {
              void setBackgroundKeepAlive(
                true,
                'RelayZero Sending in Background',
                `${peer.activeFileName ?? 'Transferring'} · ${formatRate(peer.speedBps)}`
              )
            }
          },
          onPeerRemoved: (peerSessionId) => {
            set((s) => ({
              sendPeers: s.sendPeers.filter((p) => p.sessionId !== peerSessionId)
            }))
          },
          onManifestReceived: () => {},
          onFileProgress: () => {},
          onFileCompleted: () => {},
          onFileFailed: (_id, reason) => {
            set({ sendError: reason })
            get().pushToast({ title: 'Transfer issue', detail: reason, variant: 'error' })
          },
          onPairRequest: (peerSessionId, devicePubKeyHex, deviceName, platform) => {
            set({ pendingPairRequest: { peerSessionId, devicePubKeyHex, deviceName, platform } })
          },
          onPairAccepted: (devicePubKeyHex, deviceName, platform) => {
            addOrUpdatePairedDevice(set, get, { devicePubKeyHex, deviceName, platform })
            get().pushToast({ title: `Paired with ${deviceName}`, variant: 'success' })
          },
          onSessionEnded: () => {},
          onError: (message) => {
            set({ sendError: message })
            get().pushToast({ title: 'Session error', detail: message, variant: 'error' })
          }
        }
      })

      activeController = controller
      const textOffers: TextOffer[] = state.sendTexts.map((t) => ({
        id: t.id,
        content: t.content,
        createdAt: t.createdAt
      }))
      controller.setSendPayload(state.sendFiles, textOffers)
    } catch (err) {
      await setBackgroundKeepAlive(false, '', '')
      set({ sendPhase: 'selecting', sendJoinCode: '', sendPeers: [] })
      get().pushToast({
        title: 'Could not start session',
        detail: err instanceof Error ? err.message : 'Relay unreachable',
        variant: 'error'
      })
    }
  },

  endShareSession: async () => {
    if (activeController) {
      await activeController.close()
      activeController = null
    }
    await setBackgroundKeepAlive(false, '', '')
    set({ sendPhase: 'selecting', sendJoinCode: '', sendPeers: [], sendError: null })
  },

  invitePairedDevice: async (devicePubKeyHex) => {
    const state = get()
    if (!state.sendJoinCode || !sharedRelaySocket?.isOpen()) return
    set({ invitingDeviceKey: devicePubKeyHex })
    const totalBytes = state.sendFiles.reduce((sum, f) => sum + f.size, 0)
    sharedRelaySocket.sendJson({
      type: 'send-invite',
      toDevicePubKeyHex: devicePubKeyHex,
      fromDevicePubKeyHex: state.devicePubKeyHex,
      fromDeviceName: state.deviceName,
      fromPlatform: state.platform,
      joinCode: state.sendJoinCode,
      fileCount: state.sendFiles.length,
      textCount: state.sendTexts.length,
      totalBytes
    })
    get().pushToast({ title: 'Instant invite sent', variant: 'success' })
    setTimeout(() => set({ invitingDeviceKey: null }), 1500)
  },

  setReceiveCodeInput: (code) => set({ receiveCodeInput: code, receiveError: null }),

  joinReceiveSession: async (rawCode) => {
    const parsed = parseJoinTarget(rawCode)
    if (!parsed) {
      set({ receiveError: 'Enter a valid 64-character join code or share link.' })
      return
    }

    clearReceiveTimeout()
    if (activeController) {
      await activeController.close()
      activeController = null
    }
    if (sessionRelaySocket) {
      sessionRelaySocket.disconnect()
      sessionRelaySocket = null
    }
    completedBlobs.clear()

    const state = get()
    const localDefaultUrl = getEffectiveRelayUrl(state.settings)

    set({
      receivePhase: 'connecting',
      receiveStatusText: 'Discovering sender on LAN & relay endpoints…',
      receiveError: null,
      receiveFiles: [],
      receiveTexts: [],
      receivePeer: null,
      receivePeerSessionId: null,
      receiveTransferId: null
    })
    await setBackgroundKeepAlive(true, 'RelayZero Receiving in Background', 'Connecting…')

    try {
      const discoveryId = await deriveDiscoveryId(parsed.joinCode)
      const udpLanUrls = await discoverLanSenders(localDefaultUrl, discoveryId)
      const isLocalLoopback =
        /^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(localDefaultUrl)
      const candidates = [
        ...parsed.relayUrls,
        ...udpLanUrls,
        ...(!isLocalLoopback || (parsed.relayUrls.length === 0 && udpLanUrls.length === 0)
          ? [localDefaultUrl]
          : [])
      ]

      const chosenUrl = await selectBestRelayUrl(candidates, discoveryId)
      if (!chosenUrl) {
        const triedText = Array.from(new Set(candidates)).join(', ')
        throw new Error(
          `Could not reach sender on (${triedText}). Ensure both devices are on the same Wi-Fi and port 8787 is allowed in Windows Firewall, or configure the same custom relay URL in Settings.`
        )
      }

      set({
        receiveStatusText: `Connected to ${chosenUrl} — waiting for sender handshake…`
      })

      const ws = new RelaySocketClient(chosenUrl)
      sessionRelaySocket = ws

      receiveSearchTimer = setTimeout(() => {
        if (get().receivePhase === 'connecting') {
          void get().endReceiveSession().then(() => {
            set({
              receivePhase: 'idle',
              receiveStatusText: '',
              receiveError: `Timed out waiting for sender on ${chosenUrl}. Check that the sender is still sharing, both devices are on the same Wi-Fi, and port 8787 is allowed through firewall.`
            })
          })
        }
      }, CONNECT_SEARCH_TIMEOUT_MS)

      const controller = await TransferSessionController.create({
        joinCode: parsed.joinCode,
        role: 'receiver',
        relay: ws,
        relayMode: state.settings.mode,
        deviceName: state.deviceName,
        platform: state.platform,
        devicePubKeyHex: state.devicePubKeyHex,
        events: {
          onPeerUpdated: (peer) => {
            set({
              receivePeer: peer,
              receiveStatusText: peer.authenticated
                ? `Authenticated with ${peer.deviceName} — fetching file list…`
                : `Found ${peer.deviceName} — completing E2E encryption handshake…`
            })
          },
          onPeerRemoved: () => {
            clearReceiveTimeout()
            set((s) => ({
              receivePhase: s.receiveFiles.length > 0 ? 'ended' : 'idle',
              receiveStatusText: '',
              receiveError:
                s.receiveFiles.length === 0 ? 'Sender disconnected before sharing files.' : null
            }))
            void setBackgroundKeepAlive(false, '', '')
          },
          onManifestReceived: (peerSessionId, transferId, files, texts) => {
            clearReceiveTimeout()
            set({
              receivePhase: 'connected',
              receiveStatusText: '',
              receivePeerSessionId: peerSessionId,
              receiveTransferId: transferId,
              receiveTexts: texts,
              receiveFiles: files.map((offer) => ({
                offer,
                status: 'idle',
                receivedBytes: 0,
                speedBps: 0,
                bitmap: new ChunkBitmap(offer.totalChunks)
              }))
            })
          },
          onFileProgress: (fileId, receivedBytes, speedBps) => {
            set((s) => ({
              receiveFiles: s.receiveFiles.map((rf) =>
                rf.offer.id === fileId ? { ...rf, receivedBytes, speedBps } : rf
              )
            }))
            void setBackgroundKeepAlive(
              true,
              'RelayZero Receiving in Background',
              `${formatBytes(receivedBytes)} · ${formatRate(speedBps)}`
            )
          },
          onFileCompleted: (fileId, savedPath, blob) => {
            const match = get().receiveFiles.find((f) => f.offer.id === fileId)
            if (blob && match) {
              completedBlobs.set(fileId, {
                path: match.offer.relativePath || match.offer.name,
                blob
              })
            }
            set((s) => ({
              receiveFiles: s.receiveFiles.map((rf) =>
                rf.offer.id === fileId
                  ? {
                      ...rf,
                      status: 'completed',
                      receivedBytes: rf.offer.size,
                      speedBps: 0,
                      savedPath
                    }
                  : rf
              )
            }))
            const stillBusy = get().receiveFiles.some((f) => f.status === 'downloading')
            if (!stillBusy) {
              void setBackgroundKeepAlive(false, '', '')
            }
          },
          onFileFailed: (fileId, reason) => {
            set((s) => ({
              receiveFiles: s.receiveFiles.map((rf) =>
                rf.offer.id === fileId ? { ...rf, status: 'failed', error: reason } : rf
              )
            }))
          },
          onPairRequest: (peerSessionId, devicePubKeyHex, deviceName, platform) => {
            set({ pendingPairRequest: { peerSessionId, devicePubKeyHex, deviceName, platform } })
          },
          onPairAccepted: (devicePubKeyHex, deviceName, platform) => {
            addOrUpdatePairedDevice(set, get, { devicePubKeyHex, deviceName, platform })
            get().pushToast({ title: `Paired with ${deviceName}`, variant: 'success' })
          },
          onSessionEnded: (reason) => {
            clearReceiveTimeout()
            set({ receivePhase: 'ended', receiveStatusText: '' })
            void setBackgroundKeepAlive(false, '', '')
            get().pushToast({ title: reason })
          },
          onError: (message) => {
            clearReceiveTimeout()
            set({ receiveError: message })
          }
        }
      })

      activeController = controller
    } catch (err) {
      clearReceiveTimeout()
      await setBackgroundKeepAlive(false, '', '')
      set({
        receivePhase: 'idle',
        receiveStatusText: '',
        receiveError: err instanceof Error ? err.message : 'Could not connect to relay server'
      })
    }
  },

  endReceiveSession: async () => {
    clearReceiveTimeout()
    if (activeController) {
      await activeController.close()
      activeController = null
    }
    if (sessionRelaySocket) {
      sessionRelaySocket.disconnect()
      sessionRelaySocket = null
    }
    await setBackgroundKeepAlive(false, '', '')
    completedBlobs.clear()
    set({
      receivePhase: 'idle',
      receiveStatusText: '',
      receiveError: null,
      receiveFiles: [],
      receiveTexts: [],
      receivePeer: null,
      receivePeerSessionId: null,
      receiveTransferId: null
    })
  },

  downloadFile: async (fileId, preferSavePicker = false) => {
    const state = get()
    const item = state.receiveFiles.find((f) => f.offer.id === fileId)
    if (!item || !activeController || !state.receivePeerSessionId || !state.receiveTransferId) return

    set((s) => ({
      receiveFiles: s.receiveFiles.map((f) =>
        f.offer.id === fileId ? { ...f, status: 'downloading', error: undefined } : f
      )
    }))
    await setBackgroundKeepAlive(true, 'RelayZero Receiving in Background', item.offer.name)

    try {
      await activeController.requestDownload({
        peerSessionId: state.receivePeerSessionId,
        transferId: state.receiveTransferId,
        offer: item.offer,
        autoSaveFolder: state.settings.autoDownloadToFolder
          ? state.settings.downloadFolderPath
          : null,
        preferSavePicker
      })
    } catch (err) {
      set((s) => ({
        receiveFiles: s.receiveFiles.map((f) =>
          f.offer.id === fileId
            ? {
                ...f,
                status: 'failed',
                error: err instanceof Error ? err.message : 'Download failed'
              }
            : f
        )
      }))
    }
  },

  downloadAllFiles: async () => {
    const state = get()
    if (!activeController || !state.receivePeerSessionId || !state.receiveTransferId) return

    let directoryHandle: FileSystemDirectoryHandle | null = null
    const win = window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: string }) => Promise<FileSystemDirectoryHandle>
    }
    if (
      !window.relayZeroDesktop?.isDesktop &&
      !window.relayZeroAndroid?.isAndroidApp?.() &&
      typeof win.showDirectoryPicker === 'function'
    ) {
      try {
        directoryHandle = await win.showDirectoryPicker({ mode: 'readwrite' })
      } catch {
        // Fallback to standard downloads
      }
    }

    await setBackgroundKeepAlive(
      true,
      'RelayZero Receiving in Background',
      `${state.receiveFiles.length} file(s)`
    )

    const pending = state.receiveFiles.filter((f) => f.status === 'idle' || f.status === 'failed')
    const waitUntilSlotFree = async () => {
      while (activeController && get().receivePhase === 'connected') {
        const activeCount = get().receiveFiles.filter((f) => f.status === 'downloading').length
        if (activeCount < 2) break
        await new Promise((r) => setTimeout(r, 80))
      }
    }

    for (const item of pending) {
      if (!activeController || get().receivePhase !== 'connected') break
      await waitUntilSlotFree()
      if (!activeController || get().receivePhase !== 'connected') break

      set((s) => ({
        receiveFiles: s.receiveFiles.map((f) =>
          f.offer.id === item.offer.id ? { ...f, status: 'downloading', error: undefined } : f
        )
      }))
      try {
        await activeController.requestDownload({
          peerSessionId: state.receivePeerSessionId,
          transferId: state.receiveTransferId,
          offer: item.offer,
          autoSaveFolder: state.settings.autoDownloadToFolder
            ? state.settings.downloadFolderPath
            : null,
          directoryHandle
        })
      } catch (err) {
        set((s) => ({
          receiveFiles: s.receiveFiles.map((f) =>
            f.offer.id === item.offer.id
              ? {
                  ...f,
                  status: 'failed',
                  error: err instanceof Error ? err.message : 'Download failed'
                }
              : f
          )
        }))
      }
    }
  },

  downloadAllAsZip: async () => {
    const entries = Array.from(completedBlobs.values())
    if (entries.length === 0) {
      get().pushToast({
        title: 'Download files first',
        detail: 'Complete file downloads in browser memory before bundling as ZIP.',
        variant: 'info'
      })
      return
    }
    set({ receiveZipBusy: true })
    try {
      await bundleAndDownloadZip(entries, `relayzero-${entries.length}-files.zip`)
    } finally {
      set({ receiveZipBusy: false })
    }
  },

  pauseDownload: async (fileId) => {
    if (!activeController) return
    await activeController.pauseDownload(fileId)
    set((s) => ({
      receiveFiles: s.receiveFiles.map((f) =>
        f.offer.id === fileId ? { ...f, status: 'paused', speedBps: 0 } : f
      )
    }))
  },

  resumeDownload: async (fileId) => {
    await get().downloadFile(fileId, false)
  },

  pairConnectedPeer: async (peerSessionId) => {
    if (!activeController) return
    await activeController.sendPairRequest(peerSessionId)
    get().pushToast({ title: 'Pair request sent', variant: 'info' })
  },

  acceptPendingPair: async () => {
    const req = get().pendingPairRequest
    if (!req || !activeController) return
    await activeController.sendPairAccept(req.peerSessionId)
    addOrUpdatePairedDevice(set, get, {
      devicePubKeyHex: req.devicePubKeyHex,
      deviceName: req.deviceName,
      platform: req.platform
    })
    set({ pendingPairRequest: null })
    get().pushToast({ title: `Paired with ${req.deviceName}`, variant: 'success' })
  },

  dismissPendingPair: () => set({ pendingPairRequest: null }),

  toggleDeviceAutoAccept: (devicePubKeyHex) => {
    const next = get().pairedDevices.map((d) =>
      d.devicePubKeyHex === devicePubKeyHex ? { ...d, autoAccept: !d.autoAccept } : d
    )
    writeJsonStorage(STORAGE_PAIRED, next)
    set({ pairedDevices: next })
  },

  renamePairedDevice: (devicePubKeyHex, nextName) => {
    const clean = nextName.trim()
    if (!clean) return
    const next = get().pairedDevices.map((d) =>
      d.devicePubKeyHex === devicePubKeyHex ? { ...d, deviceName: clean } : d
    )
    writeJsonStorage(STORAGE_PAIRED, next)
    set({ pairedDevices: next })
  },

  removePairedDevice: (devicePubKeyHex) => {
    const next = get().pairedDevices.filter((d) => d.devicePubKeyHex !== devicePubKeyHex)
    writeJsonStorage(STORAGE_PAIRED, next)
    set({ pairedDevices: next })
  },

  acceptIncomingInvite: async () => {
    const inv = get().incomingInvite
    if (!inv) return
    set({ incomingInvite: null, activeTab: 'receive', receiveCodeInput: inv.joinCode })
    await get().joinReceiveSession(inv.joinCode)
  },

  declineIncomingInvite: () => set({ incomingInvite: null })
}))

function addOrUpdatePairedDevice(
  set: (fn: (s: AppStoreState) => Partial<AppStoreState>) => void,
  get: () => AppStoreState,
  peer: { devicePubKeyHex: string; deviceName: string; platform: string }
): void {
  const existing = get().pairedDevices
  const found = existing.some((d) => d.devicePubKeyHex === peer.devicePubKeyHex)
  const next = found
    ? existing.map((d) =>
        d.devicePubKeyHex === peer.devicePubKeyHex
          ? { ...d, deviceName: peer.deviceName, platform: peer.platform, online: true }
          : d
      )
    : [
        ...existing,
        {
          devicePubKeyHex: peer.devicePubKeyHex,
          deviceName: peer.deviceName,
          platform: peer.platform,
          pairedAt: Date.now(),
          autoAccept: false,
          online: true
        }
      ]
  writeJsonStorage(STORAGE_PAIRED, next)
  set(() => ({ pairedDevices: next }))

  if (sharedRelaySocket?.isOpen()) {
    sharedRelaySocket.sendJson({
      type: 'watch-devices',
      devicePubKeys: next.map((d) => d.devicePubKeyHex)
    })
  }
}
