import { Zip, ZipPassThrough } from 'fflate'
import type { FileOffer } from '@relayzero/protocol'

export interface ChunkSink {
  writeAt(offset: number, data: Uint8Array): Promise<void>
  finish(): Promise<{ savedPath?: string; blob?: Blob }>
  abort(): Promise<void>
}

interface FsWritableHandle {
  seek(position: number): Promise<void>
  write(data: BufferSource): Promise<void>
  close(): Promise<void>
  abort?(): Promise<void>
}

interface FsFileHandleLike {
  createWritable(opts?: { keepExistingData?: boolean }): Promise<FsWritableHandle>
}

interface FsDirHandleLike {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FsDirHandleLike>
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FsFileHandleLike>
}

function safeFileName(name: string): string {
  const leaf = name.split(/[/\\]/).pop() ?? 'download'
  return leaf.replace(/[\0<>:"|?*]/g, '_').trim() || 'download'
}

export function uint8ToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export async function createFileSink(params: {
  transferId: string
  offer: FileOffer
  autoSaveFolder: string | null
  directoryHandle?: FsDirHandleLike | null
  preferSavePicker?: boolean
}): Promise<ChunkSink> {
  const { transferId, offer, autoSaveFolder, directoryHandle, preferSavePicker } = params
  const desktop = window.relayZeroDesktop
  const android = window.relayZeroAndroid

  // 1. Electron Desktop native disk streaming (unlimited multi-GB files straight to disk)
  if (desktop?.isDesktop) {
    const { handleId, targetPath } = await desktop.openWriteFile(
      transferId,
      offer.id,
      offer.relativePath || offer.name,
      autoSaveFolder
    )
    return {
      async writeAt(offset, data) {
        await desktop.writeFileChunk(handleId, offset, data)
      },
      async finish() {
        await desktop.closeWriteFile(handleId, false)
        return { savedPath: targetPath }
      },
      async abort() {
        await desktop.closeWriteFile(handleId, true)
      }
    }
  }

  // 2. Native Android APK direct Download/RelayZero streaming
  if (android?.isAndroidApp?.()) {
    const meta = JSON.parse(
      android.openWriteFile(transferId, offer.id, offer.relativePath || offer.name)
    ) as { handleId: string; targetPath: string }
    return {
      async writeAt(offset, data) {
        android.writeFileChunkBase64(meta.handleId, offset, uint8ToBase64(data))
      },
      async finish() {
        android.closeWriteFile(meta.handleId, false)
        return { savedPath: meta.targetPath }
      },
      async abort() {
        android.closeWriteFile(meta.handleId, true)
      }
    }
  }

  // 3. Web File System Access API Directory Handle (multi-file / folder streaming to disk)
  if (directoryHandle) {
    const parts = (offer.relativePath || offer.name).split('/').filter(Boolean)
    const fileName = safeFileName(parts.pop() ?? offer.name)
    let currentDir = directoryHandle
    for (const part of parts) {
      currentDir = await currentDir.getDirectoryHandle(safeFileName(part), { create: true })
    }
    const fh = await currentDir.getFileHandle(fileName, { create: true })
    const writable = await fh.createWritable({ keepExistingData: true })
    return {
      async writeAt(offset, data) {
        await writable.seek(offset)
        const copy = new Uint8Array(data.byteLength)
        copy.set(data)
        await writable.write(copy)
      },
      async finish() {
        await writable.close()
        return { savedPath: offer.relativePath || offer.name }
      },
      async abort() {
        await writable.abort?.().catch(() => writable.close())
      }
    }
  }

  // 4. Web showSaveFilePicker for single large file streaming straight to disk
  const win = window as unknown as {
    showSaveFilePicker?: (opts?: { suggestedName?: string }) => Promise<FsFileHandleLike>
  }
  if (preferSavePicker && typeof win.showSaveFilePicker === 'function') {
    const fh = await win.showSaveFilePicker({ suggestedName: safeFileName(offer.name) })
    const writable = await fh.createWritable({ keepExistingData: false })
    return {
      async writeAt(offset, data) {
        await writable.seek(offset)
        const copy = new Uint8Array(data.byteLength)
        copy.set(data)
        await writable.write(copy)
      },
      async finish() {
        await writable.close()
        return { savedPath: offer.name }
      },
      async abort() {
        await writable.abort?.().catch(() => writable.close())
      }
    }
  }

  // 5. OPFS random-access disk cache fallback
  if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
    try {
      const root = (await navigator.storage.getDirectory()) as unknown as FsDirHandleLike
      const dir = await root.getDirectoryHandle('relayzero-downloads', { create: true })
      const fh = await dir.getFileHandle(`${offer.id}-${safeFileName(offer.name)}`, { create: true })
      const writable = await fh.createWritable({ keepExistingData: false })
      return {
        async writeAt(offset, data) {
          await writable.seek(offset)
          const copy = new Uint8Array(data.byteLength)
          copy.set(data)
          await writable.write(copy)
        },
        async finish() {
          await writable.close()
          const fileObj = await (fh as unknown as { getFile?: () => Promise<File> }).getFile?.()
          if (fileObj) {
            triggerBrowserDownload(fileObj, safeFileName(offer.name))
            return { blob: fileObj, savedPath: safeFileName(offer.name) }
          }
          return { savedPath: safeFileName(offer.name) }
        },
        async abort() {
          await writable.abort?.().catch(() => writable.close())
        }
      }
    } catch {
      // Fall through to in-memory chunk collector
    }
  }

  // 6. Universal in-memory sparse chunk collector fallback
  const chunks = new Map<number, Uint8Array>()
  return {
    async writeAt(offset, data) {
      chunks.set(offset, data.slice())
    },
    async finish() {
      const ordered = Array.from(chunks.entries()).sort((a, b) => a[0] - b[0])
      const parts = ordered.map(([, buf]) => {
        const copy = new Uint8Array(buf.byteLength)
        copy.set(buf)
        return copy.buffer
      })
      const blob = new Blob(parts, { type: offer.mimeType || 'application/octet-stream' })
      chunks.clear()
      triggerBrowserDownload(blob, safeFileName(offer.name))
      return { blob, savedPath: safeFileName(offer.name) }
    },
    async abort() {
      chunks.clear()
    }
  }
}

export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  setTimeout(() => {
    anchor.remove()
    URL.revokeObjectURL(url)
  }, 5000)
}

export async function bundleAndDownloadZip(
  entries: Array<{ path: string; blob: Blob }>,
  zipName: string
): Promise<void> {
  const chunks: Uint8Array[] = []
  await new Promise<void>((resolve, reject) => {
    const zip = new Zip((err, data, final) => {
      if (err) {
        reject(err)
        return
      }
      chunks.push(data)
      if (final) resolve()
    })

    const run = async () => {
      for (const entry of entries) {
        const stream = new ZipPassThrough(entry.path)
        zip.add(stream)
        const buf = new Uint8Array(await entry.blob.arrayBuffer())
        stream.push(buf, true)
      }
      zip.end()
    }

    run().catch(reject)
  })

  const blob = new Blob(
    chunks.map((c) => {
      const copy = new Uint8Array(c.byteLength)
      copy.set(c)
      return copy.buffer
    }),
    { type: 'application/zip' }
  )
  triggerBrowserDownload(blob, zipName)
}
