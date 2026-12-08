import { p256 } from '@noble/curves/nist.js'
import { gcm } from '@noble/ciphers/aes.js'
import { hkdf as nobleHkdf } from '@noble/hashes/hkdf.js'
import { hmac as nobleHmac } from '@noble/hashes/hmac.js'
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, type PeerRole } from './messages.js'

function getSubtle(): SubtleCrypto | null {
  return typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle
    ? globalThis.crypto.subtle
    : null
}

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function generateRandomHex(byteCount = 32): string {
  const bytes = new Uint8Array(byteCount)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

export function generateJoinCode(): string {
  return generateRandomHex(32)
}

export function generateSessionId(): string {
  return generateRandomHex(16)
}

export function generateFileId(): string {
  return generateRandomHex(16)
}

export function extractJoinCode(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return trimmed.toLowerCase()
  }

  const hashMatch = trimmed.match(/#([0-9a-fA-F]{64})(?:$|[/?&])/)
  if (hashMatch?.[1]) return hashMatch[1].toLowerCase()

  const pathMatch = trimmed.match(/\/join\/([0-9a-fA-F]{64})(?:$|[/?#])/)
  if (pathMatch?.[1]) return pathMatch[1].toLowerCase()

  return null
}

export interface ParsedJoinTarget {
  joinCode: string
  relayUrls: string[]
}

function httpOriginToWs(origin: string): string | null {
  try {
    const u = new URL(origin)
    if (u.protocol === 'http:') u.protocol = 'ws:'
    else if (u.protocol === 'https:') u.protocol = 'wss:'
    else if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null
    return u.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

function isLoopbackHost(wsUrl: string): boolean {
  try {
    const u = new URL(wsUrl)
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1'
  } catch {
    return false
  }
}

export function parseJoinTarget(raw: string | null | undefined): ParsedJoinTarget | null {
  const joinCode = extractJoinCode(raw)
  if (!joinCode || !raw) return null

  const trimmed = raw.trim()
  const relayUrls: string[] = []
  const addUrl = (candidate: string | null) => {
    if (!candidate) return
    if (!relayUrls.includes(candidate)) relayUrls.push(candidate)
  }

  try {
    const u = new URL(trimmed)
    const originWs = httpOriginToWs(u.origin)
    if (originWs && !isLoopbackHost(originWs)) {
      addUrl(originWs)
    }
    const extraParam = u.searchParams.get('r')
    if (extraParam) {
      for (const item of extraParam.split(',')) {
        const clean = item.trim()
        const ws = /^wss?:\/\//i.test(clean) ? clean.replace(/\/$/, '') : httpOriginToWs(clean)
        if (ws && !isLoopbackHost(ws)) addUrl(ws)
      }
    }
  } catch {
    // Raw 64-char hex code without URL
  }

  return { joinCode, relayUrls }
}

export function isValidJoinCode(raw: string | null | undefined): boolean {
  return extractJoinCode(raw) !== null
}

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const subtle = getSubtle()
  if (subtle) {
    const digest = await subtle.digest('SHA-256', toBuffer(data))
    return new Uint8Array(digest)
  }
  return nobleSha256(data)
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(data))
}

/**
 * Derives an opaque 64-char hex DHT/relay discovery ID from the join code.
 * The raw join code is never sent to the signaling/relay server during room lookup.
 */
export async function deriveDiscoveryId(joinCode: string): Promise<string> {
  const normalized = extractJoinCode(joinCode)
  if (!normalized) throw new Error('Invalid join code')
  const preimage = new TextEncoder().encode(`relayzero:discovery:v1:${normalized}`)
  return sha256Hex(preimage)
}

export interface EphemeralKeyPair {
  keyPair: { privateKey: CryptoKey | Uint8Array }
  publicKeyHex: string
}

export async function generateEphemeralKeyPair(forcePureJs = false): Promise<EphemeralKeyPair> {
  const subtle = forcePureJs ? null : getSubtle()
  if (subtle) {
    const keyPair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits'
    ])
    const rawPub = await subtle.exportKey('raw', keyPair.publicKey)
    return {
      keyPair: { privateKey: keyPair.privateKey },
      publicKeyHex: bytesToHex(new Uint8Array(rawPub))
    }
  }

  const { secretKey } = p256.keygen()
  const uncompressedPub = p256.getPublicKey(secretKey, false)
  return {
    keyPair: { privateKey: secretKey },
    publicKeyHex: bytesToHex(uncompressedPub)
  }
}

export async function computeTranscriptHash(
  pubKeyHexA: string,
  pubKeyHexB: string
): Promise<string> {
  const ordered = [pubKeyHexA.toLowerCase(), pubKeyHexB.toLowerCase()].sort()
  const payload = new TextEncoder().encode(`relayzero:transcript:v1:${ordered[0]}:${ordered[1]}`)
  return sha256Hex(payload)
}

export async function computeTopicProof(
  params: {
    joinCode: string
    role: PeerRole
    transcriptHashHex: string
    peerNonceHex: string
  },
  forcePureJs = false
): Promise<string> {
  const normalized = extractJoinCode(params.joinCode)
  if (!normalized) throw new Error('Invalid join code')

  const msg = new TextEncoder().encode(
    `relayzero:proof:v1:${params.role}:${params.transcriptHashHex.toLowerCase()}:${params.peerNonceHex.toLowerCase()}`
  )
  const keyBytes = hexToBytes(normalized)

  const subtle = forcePureJs ? null : getSubtle()
  if (subtle) {
    const keyMaterial = await subtle.importKey(
      'raw',
      toBuffer(keyBytes),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const sig = await subtle.sign('HMAC', keyMaterial, toBuffer(msg))
    return bytesToHex(new Uint8Array(sig))
  }

  return bytesToHex(nobleHmac(nobleSha256, keyBytes, msg))
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase()
  const normB = b.trim().toLowerCase()
  if (normA.length !== normB.length) return false
  let diff = 0
  for (let i = 0; i < normA.length; i++) {
    diff |= normA.charCodeAt(i) ^ normB.charCodeAt(i)
  }
  return diff === 0
}

export async function verifyTopicProof(params: {
  joinCode: string
  expectedProverRole: PeerRole
  transcriptHashHex: string
  localNonceHex: string
  receivedProofHex: string
}): Promise<boolean> {
  const expected = await computeTopicProof({
    joinCode: params.joinCode,
    role: params.expectedProverRole,
    transcriptHashHex: params.transcriptHashHex,
    peerNonceHex: params.localNonceHex
  })
  return constantTimeEqualHex(expected, params.receivedProofHex)
}

export type SessionAesKey = CryptoKey | Uint8Array

/**
 * Derives an AES-256-GCM session key combining BOTH the ephemeral ECDH secret
 * (for forward secrecy) and the shared join code (preventing relay MITM).
 * Uses hardware WebCrypto when available and automatically falls back to @noble
 * when running on plain-HTTP LAN URLs where crypto.subtle is unavailable.
 */
export async function deriveSessionAesKey(params: {
  localPrivateKey: CryptoKey | Uint8Array
  peerPublicKeyHex: string
  joinCode: string
  transcriptHashHex: string
}): Promise<SessionAesKey> {
  const normalized = extractJoinCode(params.joinCode)
  if (!normalized) throw new Error('Invalid join code')

  const salt = new TextEncoder().encode(params.transcriptHashHex.toLowerCase())
  const info = new TextEncoder().encode('relayzero:aes-gcm-session:v1')
  const codeBytes = hexToBytes(normalized)

  const subtle = getSubtle()
  if (subtle && !(params.localPrivateKey instanceof Uint8Array)) {
    const peerKey = await subtle.importKey(
      'raw',
      toBuffer(hexToBytes(params.peerPublicKeyHex)),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    )
    const ecdhBits = await subtle.deriveBits(
      { name: 'ECDH', public: peerKey },
      params.localPrivateKey,
      256
    )
    const ikm = new Uint8Array(ecdhBits.byteLength + codeBytes.byteLength)
    ikm.set(new Uint8Array(ecdhBits), 0)
    ikm.set(codeBytes, ecdhBits.byteLength)

    const hkdfKey = await subtle.importKey('raw', toBuffer(ikm), 'HKDF', false, ['deriveKey'])
    return subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toBuffer(salt),
        info: toBuffer(info)
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    )
  }

  let privBytes: Uint8Array
  if (params.localPrivateKey instanceof Uint8Array) {
    privBytes = params.localPrivateKey
  } else {
    throw new Error('WebCrypto privateKey cannot be used without crypto.subtle')
  }

  const peerPubBytes = hexToBytes(params.peerPublicKeyHex)
  // @noble p256.getSharedSecret returns 33-byte compressed point; slice(1) yields raw 32-byte x-coordinate matching WebCrypto deriveBits
  const ecdhRaw = p256.getSharedSecret(privBytes, peerPubBytes).slice(1)
  const ikm = new Uint8Array(ecdhRaw.byteLength + codeBytes.byteLength)
  ikm.set(ecdhRaw, 0)
  ikm.set(codeBytes, ecdhRaw.byteLength)

  return nobleHkdf(nobleSha256, ikm, salt, info, 32)
}

export class SessionCipher {
  private readonly key: SessionAesKey
  private readonly ivPrefix: Uint8Array
  private counter = 1

  constructor(key: SessionAesKey, ivPrefix?: Uint8Array) {
    this.key = key
    if (ivPrefix && ivPrefix.length === 4) {
      this.ivPrefix = ivPrefix
    } else {
      this.ivPrefix = new Uint8Array(4)
      globalThis.crypto.getRandomValues(this.ivPrefix)
    }
  }

  private nextIv(): Uint8Array {
    const iv = new Uint8Array(12)
    iv.set(this.ivPrefix, 0)
    const seq = this.counter++
    const view = new DataView(iv.buffer)
    const hi = Math.floor(seq / 0x1_0000_0000)
    const lo = seq >>> 0
    view.setUint32(4, hi >>> 0, false)
    view.setUint32(8, lo, false)
    return iv
  }

  async encrypt(plaintext: Uint8Array, aadText = 'relayzero'): Promise<Uint8Array> {
    const iv = this.nextIv()
    const aad = new TextEncoder().encode(aadText)
    const subtle = getSubtle()

    if (subtle && !(this.key instanceof Uint8Array)) {
      const cipherBuf = await subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: toBuffer(iv),
          additionalData: toBuffer(aad)
        },
        this.key,
        toBuffer(plaintext)
      )
      const out = new Uint8Array(12 + cipherBuf.byteLength)
      out.set(iv, 0)
      out.set(new Uint8Array(cipherBuf), 12)
      return out
    }

    if (!(this.key instanceof Uint8Array)) {
      throw new Error('Raw AES key bytes required without crypto.subtle')
    }
    const sealed = gcm(this.key, iv, aad).encrypt(plaintext)
    const out = new Uint8Array(12 + sealed.byteLength)
    out.set(iv, 0)
    out.set(sealed, 12)
    return out
  }

  async decrypt(packet: Uint8Array, aadText = 'relayzero'): Promise<Uint8Array> {
    if (packet.length < 12 + 16) {
      throw new Error('Encrypted packet too short')
    }
    const iv = packet.subarray(0, 12)
    const ciphertext = packet.subarray(12)
    const aad = new TextEncoder().encode(aadText)
    const subtle = getSubtle()

    if (subtle && !(this.key instanceof Uint8Array)) {
      const plainBuf = await subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: toBuffer(iv),
          additionalData: toBuffer(aad)
        },
        this.key,
        toBuffer(ciphertext)
      )
      return new Uint8Array(plainBuf)
    }

    if (!(this.key instanceof Uint8Array)) {
      throw new Error('Raw AES key bytes required without crypto.subtle')
    }
    return gcm(this.key, iv, aad).decrypt(ciphertext)
  }
}

export interface StoredDeviceIdentity {
  devicePubKeyHex: string
}

export async function generatePersistentDeviceIdentity(): Promise<StoredDeviceIdentity> {
  const subtle = getSubtle()
  if (subtle) {
    const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify'
    ])
    const rawPub = await subtle.exportKey('raw', pair.publicKey)
    return {
      devicePubKeyHex: bytesToHex(new Uint8Array(rawPub))
    }
  }
  const { secretKey } = p256.keygen()
  const pub = p256.getPublicKey(secretKey, false)
  return {
    devicePubKeyHex: bytesToHex(pub)
  }
}
