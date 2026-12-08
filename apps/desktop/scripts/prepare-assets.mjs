import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '..')
const buildDir = path.join(desktopRoot, 'build')
const webSrcDist = path.resolve(desktopRoot, '../web/dist')
const webTargetDist = path.join(desktopRoot, 'web-dist')

fs.mkdirSync(buildDir, { recursive: true })

// Copy built web app into apps/desktop/web-dist for self-contained packaging
if (fs.existsSync(webSrcDist)) {
  fs.rmSync(webTargetDist, { recursive: true, force: true })
  fs.cpSync(webSrcDist, webTargetDist, { recursive: true })
}

// Generate a clean 256x256 PNG + ICO app icon with zero native dependencies
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

function createIconPng(size = 256) {
  const stride = size * 4 + 1
  const raw = Buffer.alloc(stride * size)
  const cx = size / 2
  const cy = size / 2
  const radius = size * 0.44

  for (let y = 0; y < size; y++) {
    const rowOff = y * stride
    raw[rowOff] = 0
    for (let x = 0; x < size; x++) {
      const px = rowOff + 1 + x * 4
      const dx = Math.abs(x - cx)
      const dy = Math.abs(y - cy)
      const corner = size * 0.22
      const inBox =
        (dx <= radius - corner || dy <= radius - corner ||
          Math.hypot(dx - (radius - corner), dy - (radius - corner)) <= corner) &&
        dx <= radius &&
        dy <= radius

      if (!inBox) {
        raw[px] = 0
        raw[px + 1] = 0
        raw[px + 2] = 0
        raw[px + 3] = 0
        continue
      }

      // Draw crisp cobalt background (#2563EB) with white lightning/arrow motif
      const nx = (x - cx) / radius
      const ny = (y - cy) / radius
      const onBolt =
        (ny >= -0.52 && ny <= 0.08 && nx >= -0.18 - ny * 0.45 && nx <= 0.16 - ny * 0.45) ||
        (ny >= -0.05 && ny <= 0.54 && nx >= -0.08 - (ny - 0.15) * 0.45 && nx <= 0.25 - (ny - 0.15) * 0.45)

      if (onBolt) {
        raw[px] = 255
        raw[px + 1] = 255
        raw[px + 2] = 255
        raw[px + 3] = 255
      } else {
        raw[px] = 37
        raw[px + 1] = 99
        raw[px + 2] = 235
        raw[px + 3] = 255
      }
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const idat = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function wrapPngAsIco(pngBuf, size = 256) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // ICO type
  header.writeUInt16LE(1, 4) // 1 image

  const dir = Buffer.alloc(16)
  dir[0] = size === 256 ? 0 : size
  dir[1] = size === 256 ? 0 : size
  dir[2] = 0
  dir[3] = 0
  dir.writeUInt16LE(1, 4) // color planes
  dir.writeUInt16LE(32, 6) // bpp
  dir.writeUInt32LE(pngBuf.length, 8)
  dir.writeUInt32LE(22, 12) // offset = 6 + 16

  return Buffer.concat([header, dir, pngBuf])
}

const png256 = createIconPng(256)
fs.writeFileSync(path.join(buildDir, 'icon.png'), png256)
fs.writeFileSync(path.join(buildDir, 'icon.ico'), wrapPngAsIco(png256, 256))
console.log('[prepare-assets] Prepared web-dist, build/icon.png, and build/icon.ico')
