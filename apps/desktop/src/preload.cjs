const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('relayZeroDesktop', {
  isDesktop: true,
  platform: process.platform,
  pickFiles: () => ipcRenderer.invoke('rz:pick-files'),
  pickFolder: () => ipcRenderer.invoke('rz:pick-folder'),
  pickDownloadFolder: () => ipcRenderer.invoke('rz:pick-download-folder'),
  getDefaultDownloadFolder: () => ipcRenderer.invoke('rz:default-download-folder'),
  readFileSlice: (filePath, start, end) =>
    ipcRenderer.invoke('rz:read-file-slice', { filePath, start, end }),
  openWriteFile: (transferId, fileId, relativePath, baseDir) =>
    ipcRenderer.invoke('rz:open-write-file', { transferId, fileId, relativePath, baseDir }),
  writeFileChunk: (handleId, offset, bytes) =>
    ipcRenderer.invoke('rz:write-file-chunk', { handleId, offset, bytes }),
  closeWriteFile: (handleId, abort) =>
    ipcRenderer.invoke('rz:close-write-file', { handleId, abort }),
  showInFolder: (filePath) => ipcRenderer.invoke('rz:show-in-folder', filePath),
  openExternal: (url) => ipcRenderer.invoke('rz:open-external', url),
  getEmbeddedRelayInfo: () => ipcRenderer.invoke('rz:relay-info'),
  toggleEmbeddedRelay: (enabled, port) =>
    ipcRenderer.invoke('rz:relay-toggle', { enabled, port }),
  setTransferActive: (active, summary) =>
    ipcRenderer.invoke('rz:transfer-active', { active, summary }),
  setBackgroundTray: (enabled) => ipcRenderer.invoke('rz:background-tray', { enabled }),
  onDeepLink: (cb) => {
    const handler = (_ev, url) => cb(url)
    ipcRenderer.on('rz:deep-link', handler)
    return () => ipcRenderer.removeListener('rz:deep-link', handler)
  }
})
