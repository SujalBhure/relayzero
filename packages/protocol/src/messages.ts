export type PeerRole = 'sender' | 'receiver'
export type ConnectionTransportMode = 'direct-webrtc' | 'encrypted-relay'
export type RelayModeSetting = 'auto' | 'relay-only' | 'direct-only' | 'custom'

export interface FileOffer {
  id: string // 32-char hex UUID (16 bytes)
  name: string
  relativePath: string
  size: number
  mimeType: string
  chunkSize: number
  totalChunks: number
}

export interface TextOffer {
  id: string
  content: string
  createdAt: number
}

export interface DeviceIdentityPublic {
  devicePubKeyHex: string
  deviceName: string
  platform: string
}

/**
 * Unencrypted signaling messages exchanged with the RelayZero server.
 * Never contains plaintext join codes, filenames, or file bytes.
 */
export type SignalingClientMessage =
  | {
      type: 'join-room'
      discoveryId: string
      role: PeerRole
      sessionId: string
    }
  | {
      type: 'leave-room'
      discoveryId: string
      sessionId: string
    }
  | {
      type: 'relay-signal'
      discoveryId: string
      fromSessionId: string
      toSessionId: string
      payload: Record<string, unknown>
    }
  | {
      type: 'register-device'
      devicePubKeyHex: string
      deviceName: string
      platform: string
    }
  | {
      type: 'watch-devices'
      devicePubKeys: string[]
    }
  | {
      type: 'send-invite'
      toDevicePubKeyHex: string
      fromDevicePubKeyHex: string
      fromDeviceName: string
      fromPlatform: string
      joinCode: string
      fileCount: number
      textCount: number
      totalBytes: number
    }
  | {
      type: 'join-data-lane'
      discoveryId: string
      sessionId: string
      laneIndex: number
    }
  | {
      type: 'ping'
      ts: number
    }
  | {
      type: 'check-room'
      discoveryId: string
    }

export type SignalingServerMessage =
  | {
      type: 'room-peers'
      discoveryId: string
      peers: Array<{ sessionId: string; role: PeerRole }>
    }
  | {
      type: 'peer-joined'
      discoveryId: string
      sessionId: string
      role: PeerRole
    }
  | {
      type: 'peer-left'
      discoveryId: string
      sessionId: string
    }
  | {
      type: 'relay-signal'
      discoveryId: string
      fromSessionId: string
      payload: Record<string, unknown>
    }
  | {
      type: 'device-presence'
      online: string[]
    }
  | {
      type: 'device-invite'
      fromDevicePubKeyHex: string
      fromDeviceName: string
      fromPlatform: string
      joinCode: string
      fileCount: number
      textCount: number
      totalBytes: number
    }
  | {
      type: 'pong'
      ts: number
    }
  | {
      type: 'room-status'
      discoveryId: string
      hasSender: boolean
      peerCount: number
    }
  | {
      type: 'error'
      message: string
    }

/**
 * Handshake messages sent before AES-GCM session encryption is active.
 */
export interface PeerHelloPacket {
  type: 'peer-hello'
  ephemeralPubKeyHex: string
  nonceHex: string
  role: PeerRole
  deviceName: string
  platform: string
  devicePubKeyHex?: string
}

export interface PeerAuthPacket {
  type: 'peer-auth'
  proofHex: string
}

/**
 * End-to-end encrypted control messages sent inside AES-256-GCM frames.
 */
export type EncryptedControlMessage =
  | {
      type: 'transfer-manifest'
      transferId: string
      files: FileOffer[]
      texts: TextOffer[]
      totalBytes: number
    }
  | {
      type: 'file-request'
      transferId: string
      fileId: string
      startChunk: number
      bitmapBase64?: string
    }
  | {
      type: 'file-pause'
      transferId: string
      fileId: string
    }
  | {
      type: 'file-cancel'
      transferId: string
      fileId: string
      reason?: string
    }
  | {
      type: 'file-complete'
      transferId: string
      fileId: string
      sha256Hex?: string
    }
  | {
      type: 'download-progress'
      transferId: string
      fileId: string
      receivedBytes: number
    }
  | {
      type: 'pair-request'
      devicePubKeyHex: string
      deviceName: string
      platform: string
    }
  | {
      type: 'pair-accept'
      devicePubKeyHex: string
      deviceName: string
      platform: string
    }
  | {
      type: 'session-end'
    }

export const FRAME_KIND_CONTROL = 0x01
export const FRAME_KIND_CHUNK = 0x02

/**
 * Binary chunk frame layout (before AES-GCM encryption):
 * [0]      = FRAME_KIND_CHUNK (0x02)
 * [1..16]  = 16-byte fileId (decoded from 32-char hex)
 * [17..20] = chunkIndex (uint32 big-endian)
 * [21..]   = raw chunk bytes
 */
export function encodeBinaryChunkFrame(
  fileIdHex: string,
  chunkIndex: number,
  data: Uint8Array
): Uint8Array {
  const idBytes = hexToBytes(fileIdHex)
  if (idBytes.length !== 16) {
    throw new Error(`fileIdHex must be 32 hex chars (16 bytes), got ${idBytes.length}`)
  }
  const out = new Uint8Array(1 + 16 + 4 + data.length)
  out[0] = FRAME_KIND_CHUNK
  out.set(idBytes, 1)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(17, chunkIndex >>> 0, false)
  out.set(data, 21)
  return out
}

export function encodeBinaryControlFrame(message: EncryptedControlMessage): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(message))
  const out = new Uint8Array(1 + jsonBytes.length)
  out[0] = FRAME_KIND_CONTROL
  out.set(jsonBytes, 1)
  return out
}

export function decodeBinaryFrame(
  plain: Uint8Array
):
  | { kind: 'control'; message: EncryptedControlMessage }
  | { kind: 'chunk'; fileIdHex: string; chunkIndex: number; data: Uint8Array } {
  if (plain.length < 1) {
    throw new Error('Empty decrypted frame')
  }
  const kind = plain[0]
  if (kind === FRAME_KIND_CONTROL) {
    const json = new TextDecoder().decode(plain.subarray(1))
    return { kind: 'control', message: JSON.parse(json) as EncryptedControlMessage }
  }
  if (kind === FRAME_KIND_CHUNK) {
    if (plain.length < 21) {
      throw new Error('Truncated chunk frame')
    }
    const fileIdHex = bytesToHex(plain.subarray(1, 17))
    const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength)
    const chunkIndex = view.getUint32(17, false)
    return {
      kind: 'chunk',
      fileIdHex,
      chunkIndex,
      data: plain.subarray(21)
    }
  }
  throw new Error(`Unknown frame kind: ${String(kind)}`)
}

/**
 * Relay envelope over WebSocket binary frames:
 * [0]      = 0x52 ('R' - RelayZero binary packet)
 * [1..16]  = discoveryId first 16 bytes (raw bytes from hex)
 * [17..32] = fromSessionId (16 bytes UUID raw)
 * [33..48] = toSessionId (16 bytes UUID raw)
 * [49..]   = opaque AES-GCM encrypted payload [12-byte IV | ciphertext+tag] or JSON handshake
 */
export const RELAY_PACKET_MAGIC = 0x52
export const RELAY_HEADER_BYTES = 49

export function encodeRelayBinaryPacket(
  discoveryIdHex: string,
  fromSessionIdHex: string,
  toSessionIdHex: string,
  payload: Uint8Array
): Uint8Array {
  const disc = hexToBytes(discoveryIdHex.slice(0, 32))
  const from = hexToBytes(fromSessionIdHex.replace(/-/g, '').slice(0, 32))
  const to = hexToBytes(toSessionIdHex.replace(/-/g, '').slice(0, 32))
  if (disc.length !== 16 || from.length !== 16 || to.length !== 16) {
    throw new Error('Invalid 16-byte routing ID for relay packet')
  }
  const out = new Uint8Array(RELAY_HEADER_BYTES + payload.length)
  out[0] = RELAY_PACKET_MAGIC
  out.set(disc, 1)
  out.set(from, 17)
  out.set(to, 33)
  out.set(payload, RELAY_HEADER_BYTES)
  return out
}

export function decodeRelayBinaryPacket(packet: Uint8Array): {
  discoveryPrefixHex: string
  fromSessionHex: string
  toSessionHex: string
  payload: Uint8Array
} {
  if (packet.length < RELAY_HEADER_BYTES || packet[0] !== RELAY_PACKET_MAGIC) {
    throw new Error('Invalid relay binary packet')
  }
  return {
    discoveryPrefixHex: bytesToHex(packet.subarray(1, 17)),
    fromSessionHex: bytesToHex(packet.subarray(17, 33)),
    toSessionHex: bytesToHex(packet.subarray(33, 49)),
    payload: packet.subarray(RELAY_HEADER_BYTES)
  }
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase()
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error('Invalid hex string')
  }
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}
