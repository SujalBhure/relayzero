import type {
  ChunkBitmap,
  ConnectionTransportMode,
  FileOffer,
  RelayModeSetting,
  TextOffer
} from '@relayzero/protocol'

export type AppTab = 'send' | 'receive' | 'devices' | 'settings'
export type ThemeMode = 'system' | 'light' | 'dark'

export interface SelectedSendFile {
  id: string
  file?: File
  nativePath?: string
  contentUri?: string
  name: string
  relativePath: string
  size: number
  mimeType: string
}

export interface SelectedSendText {
  id: string
  content: string
  createdAt: number
}

export interface PairedDevice {
  devicePubKeyHex: string
  deviceName: string
  platform: string
  pairedAt: number
  autoAccept: boolean
  online?: boolean
}

export interface IncomingInvite {
  fromDevicePubKeyHex: string
  fromDeviceName: string
  fromPlatform: string
  joinCode: string
  fileCount: number
  textCount: number
  totalBytes: number
}

export interface ConnectedPeerView {
  sessionId: string
  deviceName: string
  platform: string
  devicePubKeyHex?: string
  connectionMode: ConnectionTransportMode
  authenticated: boolean
  activeFileName?: string
  transferredBytes: number
  speedBps: number
}

export type FileTransferStatus = 'idle' | 'downloading' | 'paused' | 'completed' | 'failed'

export interface ReceiveFileView {
  offer: FileOffer
  status: FileTransferStatus
  receivedBytes: number
  speedBps: number
  bitmap: ChunkBitmap
  savedPath?: string
  error?: string
}

export interface ToastNotice {
  id: string
  title: string
  detail?: string
  variant?: 'info' | 'success' | 'error'
}

export interface RelaySettingsState {
  mode: RelayModeSetting
  customUrl: string
  defaultUrl: string
  autoDownloadToFolder: boolean
  downloadFolderPath: string | null
  embedRelayEnabled: boolean
  embedRelayPort: number
  runInBackgroundTray: boolean
}

export interface DesktopBridge {
  isDesktop: boolean
  platform: string
  pickFiles: () => Promise<Array<{ path: string; name: string; size: number }>>
  pickFolder: () => Promise<Array<{ path: string; relativePath: string; name: string; size: number }>>
  pickDownloadFolder: () => Promise<string | null>
  getDefaultDownloadFolder: () => Promise<string>
  readFileSlice: (filePath: string, start: number, end: number) => Promise<Uint8Array>
  openWriteFile: (
    transferId: string,
    fileId: string,
    relativePath: string,
    baseDir: string | null
  ) => Promise<{ handleId: string; targetPath: string }>
  writeFileChunk: (handleId: string, offset: number, bytes: Uint8Array) => Promise<void>
  closeWriteFile: (handleId: string, abort?: boolean) => Promise<void>
  showInFolder: (filePath: string) => Promise<void>
  openExternal: (url: string) => Promise<void>
  getEmbeddedRelayInfo: () => Promise<{
    running: boolean
    port: number
    url: string | null
    lanUrls: string[]
  }>
  toggleEmbeddedRelay: (
    enabled: boolean,
    port?: number
  ) => Promise<{ running: boolean; port: number; url: string | null; lanUrls: string[] }>
  setTransferActive: (active: boolean, summary?: string) => Promise<void>
  setBackgroundTray: (enabled: boolean) => Promise<void>
  onDeepLink: (cb: (url: string) => void) => () => void
}

export interface AndroidNativeBridge {
  isAndroidApp: () => boolean
  getLanUrlsJson: () => string
  pickFiles: () => void
  readUriSliceBase64: (uri: string, start: number, end: number) => string
  openWriteFile: (transferId: string, fileId: string, relativePath: string) => string
  writeFileChunkBase64: (handleId: string, offset: number, base64Data: string) => void
  closeWriteFile: (handleId: string, abort: boolean) => void
  setTransferActive: (active: boolean, title: string, detail: string) => void
  onFilesPicked?: (items: Array<{ uri: string; name: string; size: number; mimeType: string }>) => void
}

declare global {
  interface Window {
    relayZeroDesktop?: DesktopBridge
    relayZeroAndroid?: AndroidNativeBridge
  }
}

export type ReceiveTextItem = TextOffer
