import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  powerSaveBlocker,
  shell,
  Tray
} from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listLocalLanIpv4s, RelayZeroServer } from '@relayzero/server'

// Disable Chromium background throttling so transfers run at full 1 Gbps even when minimized/occluded
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

const entryDir =
  typeof __dirname !== 'undefined'
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url))

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let embeddedRelay: RelayZeroServer | null = null
let embeddedPort = 8787
let powerBlockerId: number | null = null
let transferActive = false
let backgroundTrayEnabled = true
let isQuitting = false

const approvedReadPaths = new Set<string>()
const openReaders = new Map<string, fsp.FileHandle>()
const readerRefCounts = new Map<string, number>()
const openWriters = new Map<string, { handle: fsp.FileHandle; targetPath: string }>()

function resolveWebDist(): string {
  const candidates = [
    path.resolve(entryDir, '../web-dist'),
    path.resolve(entryDir, '../../web/dist'),
    path.resolve(entryDir, '../../../apps/web/dist')
  ]
  return candidates.find((c) => fs.existsSync(path.join(c, 'index.html'))) ?? candidates[0]!
}

function resolveIconPath(): string {
  const candidates = [
    path.resolve(entryDir, '../build/icon.png'),
    path.resolve(entryDir, '../../build/icon.png')
  ]
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0]!
}

function relayInfoSnapshot() {
  const lanIps = listLocalLanIpv4s()
  return {
    running: embeddedRelay !== null,
    port: embeddedPort,
    url: embeddedRelay ? `ws://127.0.0.1:${embeddedPort}` : null,
    lanUrls: embeddedRelay ? lanIps.map((ip) => `http://${ip}:${embeddedPort}`) : []
  }
}

async function startEmbeddedRelay(port = 8787) {
  if (embeddedRelay) return relayInfoSnapshot()
  const server = new RelayZeroServer({ webDistDir: resolveWebDist(), enableUdpDiscovery: true })
  try {
    const bound = await server.listen(port, '0.0.0.0')
    embeddedRelay = server
    embeddedPort = bound.port
  } catch {
    const bound = await server.listen(0, '0.0.0.0')
    embeddedRelay = server
    embeddedPort = bound.port
  }
  return relayInfoSnapshot()
}

async function stopEmbeddedRelay() {
  if (embeddedRelay) {
    await embeddedRelay.close()
    embeddedRelay = null
  }
  return relayInfoSnapshot()
}

async function scanDirectoryRecursive(
  rootDir: string,
  basePrefix: string
): Promise<Array<{ path: string; relativePath: string; name: string; size: number }>> {
  const results: Array<{ path: string; relativePath: string; name: string; size: number }> = []
  const entries = await fsp.readdir(rootDir, { withFileTypes: true })
  for (const entry of entries) {
    const abs = path.join(rootDir, entry.name)
    const rel = path.posix.join(basePrefix, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await scanDirectoryRecursive(abs, rel)))
    } else if (entry.isFile()) {
      const stat = await fsp.stat(abs)
      approvedReadPaths.add(path.resolve(abs))
      results.push({ path: abs, relativePath: rel, name: entry.name, size: stat.size })
    }
  }
  return results
}

function sanitizeRelativePath(rel: string): string {
  const normalized = path.posix.normalize(rel.replace(/\\/g, '/')).replace(/^(\.\.\/)+/, '')
  const segments = normalized
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[<>:"|?*\0]/g, '_'))
  return segments.length > 0 ? path.join(...segments) : 'download'
}

function showMainWindow(): void {
  if (!mainWindow) {
    createWindow()
    return
  }
  if (!mainWindow.isVisible()) mainWindow.show()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
}

function updateTrayMenu(statusText = 'Ready · Unlimited & 1 Gbps+'): void {
  if (!tray) return
  tray.setToolTip(`RelayZero — ${statusText}`)
  const menu = Menu.buildFromTemplate([
    { label: `RelayZero (${statusText})`, enabled: false },
    { type: 'separator' },
    { label: 'Open RelayZero', click: () => showMainWindow() },
    {
      label: 'Quit RelayZero',
      click: () => {
        isQuitting = true
        app.quit()
      }
    }
  ])
  tray.setContextMenu(menu)
}

function ensureTray(): void {
  if (tray) return
  const iconPath = resolveIconPath()
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createEmpty()
  tray = new Tray(icon)
  tray.on('double-click', () => showMainWindow())
  updateTrayMenu()
}

function createWindow(): void {
  const webDist = resolveWebDist()
  const iconPath = resolveIconPath()
  mainWindow = new BrowserWindow({
    width: 1060,
    height: 780,
    minWidth: 720,
    minHeight: 560,
    title: 'RelayZero',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(entryDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  })

  mainWindow.setMenuBarVisibility(false)

  mainWindow.on('close', (ev) => {
    if (!isQuitting && (transferActive || backgroundTrayEnabled)) {
      ev.preventDefault()
      mainWindow?.hide()
      if (tray && process.platform === 'win32') {
        tray.displayBalloon({
          title: 'RelayZero running in background',
          content: transferActive
            ? 'Your transfer continues at full speed in the background.'
            : 'RelayZero is ready in the system tray.'
        })
      }
    }
  })

  if (process.env.RELAYZERO_DEV_URL) {
    void mainWindow.loadURL(process.env.RELAYZERO_DEV_URL)
  } else {
    void mainWindow.loadFile(path.join(webDist, 'index.html'))
  }
}

app.setAsDefaultProtocolClient('relayzero')

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    showMainWindow()
    const deep = argv.find((a) => a.startsWith('relayzero://'))
    if (deep && mainWindow) {
      mainWindow.webContents.send('rz:deep-link', deep)
    }
  })

  app.whenReady().then(async () => {
    await startEmbeddedRelay(8787)
    ensureTray()
    createWindow()

    app.on('activate', () => {
      showMainWindow()
    })
  })
}

app.on('before-quit', () => {
  isQuitting = true
  if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
    powerSaveBlocker.stop(powerBlockerId)
  }
  void stopEmbeddedRelay()
  for (const reader of openReaders.values()) {
    void reader.close().catch(() => {})
  }
  openReaders.clear()
  for (const writer of openWriters.values()) {
    void writer.handle.close().catch(() => {})
  }
  openWriters.clear()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !backgroundTrayEnabled && !transferActive) {
    app.quit()
  }
})

ipcMain.handle('rz:pick-files', async () => {
  if (!mainWindow) return []
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections']
  })
  if (res.canceled) return []
  const out: Array<{ path: string; name: string; size: number }> = []
  for (const filePath of res.filePaths) {
    const stat = await fsp.stat(filePath)
    if (stat.isFile()) {
      approvedReadPaths.add(path.resolve(filePath))
      out.push({ path: filePath, name: path.basename(filePath), size: stat.size })
    }
  }
  return out
})

ipcMain.handle('rz:pick-folder', async () => {
  if (!mainWindow) return []
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  })
  if (res.canceled || res.filePaths.length === 0) return []
  const folderPath = res.filePaths[0]!
  return scanDirectoryRecursive(folderPath, path.basename(folderPath))
})

ipcMain.handle('rz:pick-download-folder', async () => {
  if (!mainWindow) return null
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory']
  })
  return res.canceled ? null : res.filePaths[0] ?? null
})

ipcMain.handle('rz:default-download-folder', () => {
  return path.join(app.getPath('downloads'), 'RelayZero')
})

ipcMain.handle(
  'rz:read-file-slice',
  async (_ev, { filePath, start, end }: { filePath: string; start: number; end: number }) => {
    const resolved = path.resolve(filePath)
    if (!approvedReadPaths.has(resolved)) {
      throw new Error('Refused reading unapproved file path')
    }
    let fh = openReaders.get(resolved)
    if (!fh) {
      fh = await fsp.open(resolved, 'r')
      if (openReaders.size >= 32) {
        for (const [candidateKey, candidateHandle] of openReaders.entries()) {
          if ((readerRefCounts.get(candidateKey) ?? 0) === 0) {
            openReaders.delete(candidateKey)
            void candidateHandle.close().catch(() => {})
            break
          }
        }
      }
      openReaders.set(resolved, fh)
    }

    readerRefCounts.set(resolved, (readerRefCounts.get(resolved) ?? 0) + 1)
    try {
      const len = Math.max(0, end - start)
      const buf = Buffer.allocUnsafe(len)
      let totalRead = 0
      while (totalRead < len) {
        const { bytesRead } = await fh.read(buf, totalRead, len - totalRead, start + totalRead)
        if (bytesRead <= 0) break
        totalRead += bytesRead
      }
      return new Uint8Array(buf.buffer, buf.byteOffset, totalRead)
    } finally {
      const next = (readerRefCounts.get(resolved) ?? 1) - 1
      if (next <= 0) {
        readerRefCounts.delete(resolved)
      } else {
        readerRefCounts.set(resolved, next)
      }
    }
  }
)

ipcMain.handle(
  'rz:open-write-file',
  async (
    _ev,
    {
      relativePath,
      baseDir
    }: { transferId: string; fileId: string; relativePath: string; baseDir: string | null }
  ) => {
    let targetDir = baseDir || path.join(app.getPath('downloads'), 'RelayZero')
    if (!baseDir && mainWindow) {
      const pick = await dialog.showOpenDialog(mainWindow, {
        title: 'Choose destination folder',
        properties: ['openDirectory', 'createDirectory']
      })
      if (!pick.canceled && pick.filePaths[0]) {
        targetDir = pick.filePaths[0]
      }
    }

    const safeRel = sanitizeRelativePath(relativePath)
    const resolvedRoot = path.resolve(targetDir)
    const targetPath = path.resolve(resolvedRoot, safeRel)
    const relCheck = path.relative(resolvedRoot, targetPath)
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error('Invalid destination path')
    }

    await fsp.mkdir(path.dirname(targetPath), { recursive: true })
    const handle = await fsp.open(targetPath, 'w+')
    const handleId = crypto.randomUUID()
    openWriters.set(handleId, { handle, targetPath })
    return { handleId, targetPath }
  }
)

ipcMain.handle(
  'rz:write-file-chunk',
  async (_ev, { handleId, offset, bytes }: { handleId: string; offset: number; bytes: Uint8Array }) => {
    const entry = openWriters.get(handleId)
    if (!entry) throw new Error('Invalid file write handle')
    let written = 0
    while (written < bytes.byteLength) {
      const res = await entry.handle.write(
        bytes,
        written,
        bytes.byteLength - written,
        offset + written
      )
      if (res.bytesWritten <= 0) {
        throw new Error('Failed writing chunk bytes to disk')
      }
      written += res.bytesWritten
    }
  }
)

ipcMain.handle(
  'rz:close-write-file',
  async (_ev, { handleId, abort }: { handleId: string; abort?: boolean }) => {
    const entry = openWriters.get(handleId)
    if (!entry) return
    openWriters.delete(handleId)
    await entry.handle.close().catch(() => {})
    if (abort) {
      await fsp.rm(entry.targetPath, { force: true }).catch(() => {})
    }
  }
)

ipcMain.handle('rz:show-in-folder', (_ev, filePath: string) => {
  shell.showItemInFolder(path.resolve(filePath))
})

ipcMain.handle('rz:open-external', (_ev, url: string) => {
  if (/^https?:\/\//i.test(url)) {
    return shell.openExternal(url)
  }
  return Promise.resolve()
})

ipcMain.handle('rz:relay-info', () => relayInfoSnapshot())

ipcMain.handle(
  'rz:relay-toggle',
  async (_ev, { enabled, port }: { enabled: boolean; port?: number }) => {
    if (enabled) return startEmbeddedRelay(port || 8787)
    return stopEmbeddedRelay()
  }
)

ipcMain.handle(
  'rz:transfer-active',
  (_ev, { active, summary }: { active: boolean; summary?: string }) => {
    transferActive = active
    if (active) {
      if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
        powerBlockerId = powerSaveBlocker.start('prevent-app-suspension')
      }
      updateTrayMenu(summary || 'Transferring at full speed')
    } else {
      if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
        powerSaveBlocker.stop(powerBlockerId)
        powerBlockerId = null
      }
      updateTrayMenu('Ready · Unlimited & 1 Gbps+')
    }
  }
)

ipcMain.handle('rz:background-tray', (_ev, { enabled }: { enabled: boolean }) => {
  backgroundTrayEnabled = enabled
})
