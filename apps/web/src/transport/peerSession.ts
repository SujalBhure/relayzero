import {
  CHUNK_SIZE_BYTES,
  ChunkBitmap,
  chunkRange,
  computeTopicProof,
  computeTranscriptHash,
  decodeBinaryFrame,
  deriveDiscoveryId,
  deriveSessionAesKey,
  DIRECT_CONNECT_TIMEOUT_MS,
  encodeBinaryChunkFrame,
  encodeBinaryControlFrame,
  encodeRelayBinaryPacket,
  generateEphemeralKeyPair,
  generateRandomHex,
  generateSessionId,
  MAX_IN_FLIGHT_CHUNKS,
  RELAY_LANE_COUNT,
  SessionCipher,
  verifyTopicProof,
  WEBRTC_MAX_SLICE_BYTES,
  type ConnectionTransportMode,
  type EncryptedControlMessage,
  type FileOffer,
  type PeerHelloPacket,
  type PeerRole,
  type RelayModeSetting,
  type SignalingServerMessage,
  type TextOffer
} from '@relayzero/protocol'
import type { SelectedSendFile } from '../types'
import { base64ToUint8, createFileSink, type ChunkSink } from '../storage/fileSink'
import { backgroundSleeper, type BinaryRelayInbound, type RelaySocketClient } from './relayClient'

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ]
}

const RELAY_BACKPRESSURE_HIGH_WATER = 16 * 1024 * 1024 // 16 MiB across WebSocket lanes
const DC_BACKPRESSURE_HIGH_WATER = 4 * 1024 * 1024 // Safe headroom below Chromium's ~16 MiB SCTP queue limit
const DC_BACKPRESSURE_LOW_WATER = 1 * 1024 * 1024
const MAX_DC_REASSEMBLY_BYTES = 32 * 1024 * 1024
const MAX_EARLY_INBOUND_PACKETS = 128
const DC_TAG_SINGLE = 0x00
const DC_TAG_FRAGMENT = 0x01

export interface SessionEvents {
  onPeerUpdated: (peer: PeerSnapshot) => void
  onPeerRemoved: (peerSessionId: string) => void
  onManifestReceived: (
    peerSessionId: string,
    transferId: string,
    files: FileOffer[],
    texts: TextOffer[]
  ) => void
  onFileProgress: (fileId: string, receivedBytes: number, speedBps: number, totalChunksDone: number) => void
  onFileCompleted: (fileId: string, savedPath?: string, blob?: Blob) => void
  onFileFailed: (fileId: string, reason: string) => void
  onPairRequest: (peerSessionId: string, devicePubKeyHex: string, deviceName: string, platform: string) => void
  onPairAccepted: (devicePubKeyHex: string, deviceName: string, platform: string) => void
  onSessionEnded: (reason: string) => void
  onError: (message: string) => void
}

export interface PeerSnapshot {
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

interface ActiveDownloadState {
  transferId: string
  offer: FileOffer
  bitmap: ChunkBitmap
  sink: ChunkSink
  paused: boolean
  cancelled: boolean
  receivedBytes: number
  lastTickBytes: number
  lastTickAt: number
  speedBps: number
}

interface ActiveSendLoop {
  cancelled: boolean
  paused: boolean
}

class PeerConnectionLink {
  readonly peerSessionId: string
  private readonly session: TransferSessionController
  private readonly peerRole: PeerRole
  private localEcdh: Awaited<ReturnType<typeof generateEphemeralKeyPair>> | null = null
  private localNonceHex = generateRandomHex(32)
  private peerHello: PeerHelloPacket | null = null
  private cipher: SessionCipher | null = null
  private transcriptHashHex: string | null = null
  private localAuthSent = false
  private peerVerified = false
  private closed = false

  private rtc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private dcOpen = false
  private dcNextMsgId = 1
  private dcReassembly = new Map<number, { buf: Uint8Array; received: number }>()
  private dcReassemblyBytes = 0
  private dcSendQueue: Promise<void> = Promise.resolve()
  private signalQueue: Promise<void> = Promise.resolve()
  private pendingAuthProofHex: string | null = null
  private pendingIceCandidates: RTCIceCandidateInit[] = []
  private pendingInbound: Uint8Array[] = []
  private relayFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private connectionMode: ConnectionTransportMode = 'encrypted-relay'
  private transportReady = false

  private activeSends = new Map<string, ActiveSendLoop>()
  private confirmedBytesByFile = new Map<string, number>()
  private transferredBytes = 0
  private speedBps = 0
  private activeFileName: string | undefined
  private rateLastAt = performance.now()
  private rateLastBytes = 0
  private inboundQueue: Promise<void> = Promise.resolve()

  constructor(session: TransferSessionController, peerSessionId: string, peerRole: PeerRole) {
    this.session = session
    this.peerSessionId = peerSessionId
    this.peerRole = peerRole
    this.connectionMode = session.relayMode === 'direct-only' ? 'direct-webrtc' : 'encrypted-relay'
  }

  async start(): Promise<void> {
    this.localEcdh = await generateEphemeralKeyPair()

    const hello: PeerHelloPacket = {
      type: 'peer-hello',
      ephemeralPubKeyHex: this.localEcdh.publicKeyHex,
      nonceHex: this.localNonceHex,
      role: this.session.role,
      deviceName: this.session.deviceName,
      platform: this.session.platform,
      devicePubKeyHex: this.session.devicePubKeyHex
    }

    this.session.sendSignal(this.peerSessionId, { kind: 'hello', hello })

    if (this.session.relayMode === 'relay-only') {
      this.connectionMode = 'encrypted-relay'
      this.transportReady = true
    } else if (typeof RTCPeerConnection !== 'undefined') {
      this.setupWebRtc()
      if (this.session.relayMode !== 'direct-only') {
        // Ready immediately via E2E relay so manifest appears in <100ms; WebRTC upgrades automatically when open
        this.connectionMode = 'encrypted-relay'
        this.transportReady = true
      }
    } else if (this.session.relayMode !== 'direct-only') {
      this.connectionMode = 'encrypted-relay'
      this.transportReady = true
    }

    this.emitSnapshot()
  }

  private setupWebRtc(): void {
    const pc = new RTCPeerConnection(RTC_CONFIG)
    this.rtc = pc

    pc.onicecandidate = (ev) => {
      if (ev.candidate && !this.closed) {
        this.session.sendSignal(this.peerSessionId, {
          kind: 'rtc-ice',
          candidate: ev.candidate.toJSON()
        })
      }
    }

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        if (this.session.relayMode !== 'direct-only' && !this.closed) {
          this.dcOpen = false
          this.connectionMode = 'encrypted-relay'
          this.transportReady = true
          this.emitSnapshot()
          this.session.onLinkAuthenticatedAndReady(this)
        }
      }
    }

    const bindChannel = (channel: RTCDataChannel) => {
      this.dc = channel
      channel.binaryType = 'arraybuffer'
      channel.bufferedAmountLowThreshold = DC_BACKPRESSURE_LOW_WATER

      channel.onopen = () => {
        if (this.closed || this.dc !== channel) return
        if (this.relayFallbackTimer) {
          clearTimeout(this.relayFallbackTimer)
          this.relayFallbackTimer = null
        }
        this.dcOpen = true
        this.connectionMode = 'direct-webrtc'
        this.transportReady = true
        this.emitSnapshot()
        this.session.onLinkAuthenticatedAndReady(this)
      }

      const handleChannelDown = () => {
        if (this.dc === channel) {
          this.dcOpen = false
          this.clearDcReassembly()
          if (!this.closed && this.session.relayMode !== 'direct-only') {
            this.connectionMode = 'encrypted-relay'
            this.transportReady = true
            this.emitSnapshot()
            this.session.onLinkAuthenticatedAndReady(this)
          }
        }
      }

      channel.onclose = handleChannelDown
      channel.onerror = handleChannelDown

      channel.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          this.handleDataChannelPacket(new Uint8Array(ev.data))
        }
      }
    }

    if (this.session.role === 'sender') {
      const ch = pc.createDataChannel('relayzero-data', { ordered: true })
      bindChannel(ch)
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer).then(() => offer))
        .then((offer) => {
          if (!this.closed) {
            this.session.sendSignal(this.peerSessionId, { kind: 'rtc-offer', sdp: offer })
          }
        })
        .catch(() => {
          // Relay fallback takes over automatically
        })
    } else {
      pc.ondatachannel = (ev) => bindChannel(ev.channel)
    }
  }

  private clearDcReassembly(): void {
    this.dcReassembly.clear()
    this.dcReassemblyBytes = 0
  }

  private handleDataChannelPacket(raw: Uint8Array): void {
    if (raw.length < 2) return
    const tag = raw[0]
    if (tag === DC_TAG_SINGLE) {
      this.enqueueEncryptedInbound(raw.subarray(1))
      return
    }
    if (tag === DC_TAG_FRAGMENT && raw.length >= 13) {
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
      const msgId = view.getUint32(1, false)
      const offset = view.getUint32(5, false)
      const totalLen = view.getUint32(9, false)
      const slice = raw.subarray(13)

      if (totalLen === 0 || totalLen > MAX_DC_REASSEMBLY_BYTES || offset + slice.byteLength > totalLen) {
        return
      }

      let entry = this.dcReassembly.get(msgId)
      if (!entry) {
        while (this.dcReassemblyBytes + totalLen > MAX_DC_REASSEMBLY_BYTES && this.dcReassembly.size > 0) {
          const oldestKey = this.dcReassembly.keys().next().value
          if (oldestKey === undefined) break
          const removed = this.dcReassembly.get(oldestKey)
          this.dcReassembly.delete(oldestKey)
          if (removed) this.dcReassemblyBytes = Math.max(0, this.dcReassemblyBytes - removed.buf.byteLength)
        }
        entry = { buf: new Uint8Array(totalLen), received: 0 }
        this.dcReassembly.set(msgId, entry)
        this.dcReassemblyBytes += totalLen
      }
      if (offset + slice.byteLength > entry.buf.byteLength) return
      entry.buf.set(slice, offset)
      entry.received += slice.byteLength
      if (entry.received >= entry.buf.byteLength) {
        this.dcReassembly.delete(msgId)
        this.dcReassemblyBytes = Math.max(0, this.dcReassemblyBytes - entry.buf.byteLength)
        this.enqueueEncryptedInbound(entry.buf)
      }
    }
  }

  handleSignal(payload: Record<string, unknown>): Promise<void> {
    const next = this.signalQueue
      .then(() => this.processSignal(payload))
      .catch((err) => {
        if (!this.closed) {
          console.warn('[RelayZero] Signal handling error:', err)
        }
      })
    this.signalQueue = next
    return next
  }

  private async processSignal(payload: Record<string, unknown>): Promise<void> {
    if (this.closed) return
    const kind = payload.kind

    if (kind === 'hello') {
      this.peerHello = payload.hello as PeerHelloPacket
      await this.tryEstablishCrypto()
      if (this.pendingAuthProofHex !== null) {
        const queuedProof = this.pendingAuthProofHex
        this.pendingAuthProofHex = null
        await this.verifyAuthProof(queuedProof)
      }
      this.emitSnapshot()
      return
    }

    if (kind === 'auth') {
      const proofHex = String(payload.proofHex ?? '')
      if (!this.transcriptHashHex) {
        this.pendingAuthProofHex = proofHex
        return
      }
      await this.verifyAuthProof(proofHex)
      return
    }

    if (kind === 'rtc-offer' && this.rtc && payload.sdp) {
      await this.rtc.setRemoteDescription(payload.sdp as RTCSessionDescriptionInit)
      await this.flushPendingIceCandidates()
      const answer = await this.rtc.createAnswer()
      await this.rtc.setLocalDescription(answer)
      this.session.sendSignal(this.peerSessionId, { kind: 'rtc-answer', sdp: answer })
      return
    }

    if (kind === 'rtc-answer' && this.rtc && payload.sdp) {
      await this.rtc.setRemoteDescription(payload.sdp as RTCSessionDescriptionInit)
      await this.flushPendingIceCandidates()
      return
    }

    if (kind === 'rtc-ice' && this.rtc && payload.candidate) {
      const cand = payload.candidate as RTCIceCandidateInit
      if (!this.rtc.remoteDescription) {
        if (this.pendingIceCandidates.length < 128) {
          this.pendingIceCandidates.push(cand)
        }
        return
      }
      try {
        await this.rtc.addIceCandidate(cand)
      } catch {
        // Ignore stale ICE candidates
      }
    }
  }

  private async flushPendingIceCandidates(): Promise<void> {
    if (!this.rtc || this.pendingIceCandidates.length === 0) return
    const pending = this.pendingIceCandidates
    this.pendingIceCandidates = []
    for (const cand of pending) {
      try {
        await this.rtc.addIceCandidate(cand)
      } catch {
        // Ignore stale ICE candidates
      }
    }
  }

  private async verifyAuthProof(proofHex: string): Promise<void> {
    if (!this.transcriptHashHex || this.closed) return
    const valid = await verifyTopicProof({
      joinCode: this.session.joinCode,
      expectedProverRole: this.peerRole,
      transcriptHashHex: this.transcriptHashHex,
      localNonceHex: this.localNonceHex,
      receivedProofHex: proofHex
    })
    if (!valid) {
      this.session.events.onError('Peer failed join-code cryptographic authentication.')
      this.close()
      return
    }
    this.peerVerified = true
    this.emitSnapshot()
    this.flushPendingInbound()
    this.session.onLinkAuthenticatedAndReady(this)
  }

  private flushPendingInbound(): void {
    if (this.pendingInbound.length === 0 || !this.cipher || !this.peerVerified) return
    const buffered = this.pendingInbound
    this.pendingInbound = []
    for (const pkt of buffered) {
      this.enqueueEncryptedInbound(pkt)
    }
  }

  private async tryEstablishCrypto(): Promise<void> {
    if (!this.localEcdh || !this.peerHello || this.cipher) return

    const transcript = await computeTranscriptHash(
      this.localEcdh.publicKeyHex,
      this.peerHello.ephemeralPubKeyHex
    )
    this.transcriptHashHex = transcript

    const aesKey = await deriveSessionAesKey({
      localPrivateKey: this.localEcdh.keyPair.privateKey,
      peerPublicKeyHex: this.peerHello.ephemeralPubKeyHex,
      joinCode: this.session.joinCode,
      transcriptHashHex: transcript
    })

    this.cipher = new SessionCipher(aesKey)

    const proofHex = await computeTopicProof({
      joinCode: this.session.joinCode,
      role: this.session.role,
      transcriptHashHex: transcript,
      peerNonceHex: this.peerHello.nonceHex
    })
    this.session.sendSignal(this.peerSessionId, { kind: 'auth', proofHex })
    this.localAuthSent = true
  }

  isAuthenticated(): boolean {
    return this.peerVerified && this.localAuthSent && this.cipher !== null
  }

  isTransportReady(): boolean {
    return this.transportReady
  }

  enqueueEncryptedInbound(packet: Uint8Array): void {
    if (this.closed) return
    if (!this.cipher || !this.peerVerified) {
      if (this.pendingInbound.length < MAX_EARLY_INBOUND_PACKETS) {
        this.pendingInbound.push(packet.slice())
      }
      return
    }
    // Start AES-256-GCM decryption immediately in parallel across lanes; serialize only sink writes
    const plainPromise = this.cipher.decrypt(packet)
    plainPromise.catch(() => {})
    this.inboundQueue = this.inboundQueue
      .then(async () => {
        if (this.closed || !this.peerVerified) return
        const plain = await plainPromise
        await this.processDecryptedInbound(plain)
      })
      .catch((err) => {
        console.warn('[RelayZero] Inbound packet failed:', err)
      })
  }

  private async processDecryptedInbound(plain: Uint8Array): Promise<void> {
    if (this.closed || !this.peerVerified) return
    const frame = decodeBinaryFrame(plain)

    if (frame.kind === 'control') {
      await this.handleControlMessage(frame.message)
      return
    }

    if (frame.kind === 'chunk') {
      await this.session.handleIncomingChunk(frame.fileIdHex, frame.chunkIndex, frame.data)
    }
  }

  private async handleControlMessage(msg: EncryptedControlMessage): Promise<void> {
    switch (msg.type) {
      case 'transfer-manifest':
        this.session.events.onManifestReceived(
          this.peerSessionId,
          msg.transferId,
          msg.files,
          msg.texts
        )
        return

      case 'file-request':
        void this.serveFile(msg.fileId, msg.startChunk, msg.bitmapBase64)
        return

      case 'file-pause': {
        const loop = this.activeSends.get(msg.fileId)
        if (loop) loop.paused = true
        return
      }

      case 'file-cancel': {
        const loop = this.activeSends.get(msg.fileId)
        if (loop) loop.cancelled = true
        return
      }

      case 'download-progress': {
        const prevConfirmed = this.confirmedBytesByFile.get(msg.fileId) ?? 0
        if (msg.receivedBytes > prevConfirmed) {
          this.confirmedBytesByFile.set(msg.fileId, msg.receivedBytes)
        }
        const totalConfirmed = Array.from(this.confirmedBytesByFile.values()).reduce(
          (a, b) => a + b,
          0
        )
        const now = performance.now()
        const dt = (now - this.rateLastAt) / 1000
        if (dt >= 0.3) {
          this.speedBps = Math.max(0, (totalConfirmed - this.rateLastBytes) / dt)
          this.rateLastAt = now
          this.rateLastBytes = totalConfirmed
        }
        this.transferredBytes = Math.max(this.transferredBytes, totalConfirmed)
        this.emitSnapshot()
        return
      }

      case 'file-complete': {
        const sentOffer = this.session.sendFiles.get(msg.fileId)
        if (sentOffer) {
          this.confirmedBytesByFile.set(msg.fileId, sentOffer.size)
          const totalConfirmed = Array.from(this.confirmedBytesByFile.values()).reduce(
            (a, b) => a + b,
            0
          )
          this.transferredBytes = Math.max(this.transferredBytes, totalConfirmed)
        }
        this.activeFileName = undefined
        this.emitSnapshot()
        return
      }

      case 'pair-request':
        this.session.events.onPairRequest(
          this.peerSessionId,
          msg.devicePubKeyHex,
          msg.deviceName,
          msg.platform
        )
        return

      case 'pair-accept':
        this.session.events.onPairAccepted(msg.devicePubKeyHex, msg.deviceName, msg.platform)
        return

      case 'session-end':
        this.session.events.onSessionEnded('Peer ended the session')
        return
    }
  }

  async sendControl(message: EncryptedControlMessage): Promise<void> {
    if (this.closed || !this.isAuthenticated() || !this.cipher) return
    const frame = encodeBinaryControlFrame(message)
    const encrypted = await this.cipher.encrypt(frame)
    await this.sendEncryptedBytes(encrypted, true)
  }

  private async waitForChannelDrainTick(ch: RTCDataChannel, maxMs: number): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        ch.removeEventListener('bufferedamountlow', finish)
        ch.removeEventListener('close', finish)
        resolve()
      }
      ch.addEventListener('bufferedamountlow', finish)
      ch.addEventListener('close', finish)
      void backgroundSleeper.sleep(maxMs).then(finish)
    })
  }

  private async waitForDataChannelDrain(
    ch: RTCDataChannel,
    threshold = DC_BACKPRESSURE_HIGH_WATER
  ): Promise<boolean> {
    while (
      !this.closed &&
      this.dcOpen &&
      this.dc === ch &&
      ch.readyState === 'open' &&
      ch.bufferedAmount >= threshold
    ) {
      await this.waitForChannelDrainTick(ch, 12)
    }
    return !this.closed && this.dcOpen && this.dc === ch && ch.readyState === 'open'
  }

  private async waitForRelayWritable(): Promise<void> {
    while (
      !this.closed &&
      this.session.relay.isOpen() &&
      this.session.relay.bufferedAmount() > RELAY_BACKPRESSURE_HIGH_WATER
    ) {
      // Unthrottled Web Worker sleep prevents Chrome background tab timer throttling
      await backgroundSleeper.sleep(2)
    }
  }

  private fallbackDataChannelToRelay(): void {
    this.dcOpen = false
    this.clearDcReassembly()
    try {
      this.dc?.close()
    } catch {
      // ignore
    }
    this.dc = null
    if (!this.closed && this.session.relayMode !== 'direct-only') {
      this.connectionMode = 'encrypted-relay'
      this.transportReady = true
      this.emitSnapshot()
    }
  }

  private sendBufferWithRetry(ch: RTCDataChannel, buffer: ArrayBuffer): Promise<boolean> {
    return this.sendFrameWithDrain(ch, buffer)
  }

  private async sendFrameWithDrain(ch: RTCDataChannel, buffer: ArrayBuffer): Promise<boolean> {
    const maxAttempts = this.session.relayMode === 'direct-only' ? 12 : 2
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const ok = await this.waitForDataChannelDrain(ch, DC_BACKPRESSURE_HIGH_WATER)
      if (!ok) return false

      try {
        ch.send(buffer)
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const queueFull = /queue is full|buffered|OperationError/i.test(msg)
        if (!queueFull) {
          if (this.session.relayMode !== 'direct-only') {
            this.fallbackDataChannelToRelay()
            return false
          }
          throw err
        }
        // Queue hit browser SCTP limit; wait for real low-water drain before retrying or falling back
        const drained = await this.waitForDataChannelDrain(ch, DC_BACKPRESSURE_LOW_WATER)
        if (!drained) return false
        await backgroundSleeper.sleep(15)
      }
    }

    if (this.session.relayMode !== 'direct-only') {
      this.fallbackDataChannelToRelay()
      return false
    }
    throw new Error('RTCDataChannel send queue remained full')
  }

  private runSerializedOnDataChannel(task: () => Promise<boolean>): Promise<boolean> {
    let result = false
    const run = this.dcSendQueue.then(async () => {
      result = await task()
    })
    this.dcSendQueue = run.catch(() => {})
    return run.then(() => result)
  }

  private async sendOverDataChannel(encrypted: Uint8Array): Promise<boolean> {
    return this.runSerializedOnDataChannel(async () => {
      const ch = this.dc
      if (!this.dcOpen || !ch || ch.readyState !== 'open') return false

      if (encrypted.byteLength + 1 <= WEBRTC_MAX_SLICE_BYTES) {
        const out = new Uint8Array(encrypted.byteLength + 1)
        out[0] = DC_TAG_SINGLE
        out.set(encrypted, 1)
        return this.sendBufferWithRetry(ch, out.buffer)
      }

      const msgId = this.dcNextMsgId++ >>> 0
      const slicePayloadMax = WEBRTC_MAX_SLICE_BYTES - 13
      const totalLen = encrypted.byteLength
      for (let offset = 0; offset < totalLen; offset += slicePayloadMax) {
        const end = Math.min(totalLen, offset + slicePayloadMax)
        const sliceLen = end - offset
        const pkt = new Uint8Array(13 + sliceLen)
        pkt[0] = DC_TAG_FRAGMENT
        const view = new DataView(pkt.buffer)
        view.setUint32(1, msgId, false)
        view.setUint32(5, offset, false)
        view.setUint32(9, totalLen, false)
        pkt.set(encrypted.subarray(offset, end), 13)
        const sent = await this.sendBufferWithRetry(ch, pkt.buffer)
        if (!sent) return false
      }
      return true
    })
  }

  private async sendEncryptedBytes(encrypted: Uint8Array, isControl = false): Promise<void> {
    if (this.closed) return

    if (this.dcOpen && this.dc && this.dc.readyState === 'open') {
      const sentViaDc = await this.sendOverDataChannel(encrypted)
      if (sentViaDc) return
      if (this.closed) return
    }

    if (this.session.relayMode === 'direct-only') {
      throw new Error('Direct P2P connection is not open')
    }

    await this.waitForRelayWritable()
    if (this.closed) return

    const packet = encodeRelayBinaryPacket(
      this.session.discoveryId,
      this.session.localSessionId,
      this.peerSessionId,
      encrypted
    )
    if (isControl) {
      this.session.relay.sendPrimaryBinary(packet)
    } else {
      this.session.relay.sendBinary(packet)
    }
  }

  /**
   * Continuous sliding-window pipelined file sender:
   * Launches MAX_IN_FLIGHT_CHUNKS concurrent async fibers (zero batch stalls, zero 1 MB/s throttle).
   */
  private async serveFile(
    fileId: string,
    startChunk: number,
    bitmapBase64?: string
  ): Promise<void> {
    const fileItem = this.session.sendFiles.get(fileId)
    if (!fileItem || !this.cipher) return

    const prev = this.activeSends.get(fileId)
    if (prev) prev.cancelled = true

    const loop: ActiveSendLoop = { cancelled: false, paused: false }
    this.activeSends.set(fileId, loop)

    const chunkSize = CHUNK_SIZE_BYTES
    const totalChunks = fileItem.size === 0 ? 0 : Math.ceil(fileItem.size / chunkSize)
    const bitmap = bitmapBase64
      ? ChunkBitmap.fromBase64(totalChunks, bitmapBase64)
      : new ChunkBitmap(totalChunks)

    this.activeFileName = fileItem.name
    this.emitSnapshot()

    const startedAt = performance.now()
    let sentBytesThisRun = 0
    let cursor = Math.max(0, startChunk)
    let lastUiEmit = performance.now()

    const worker = async () => {
      while (!this.closed && !loop.cancelled && !loop.paused) {
        let idx = -1
        while (cursor < totalChunks) {
          const candidate = cursor++
          if (!bitmap.has(candidate)) {
            idx = candidate
            break
          }
        }
        if (idx === -1) break

        const { start, end } = chunkRange(fileItem.size, idx, chunkSize)
        const sliceBytes = await this.readSendSlice(fileItem, start, end)
        if (this.closed || loop.cancelled || loop.paused) break

        const frame = encodeBinaryChunkFrame(fileId, idx, sliceBytes)
        const encrypted = await this.cipher!.encrypt(frame)
        await this.sendEncryptedBytes(encrypted, false)

        sentBytesThisRun += sliceBytes.byteLength
        this.transferredBytes += sliceBytes.byteLength
        const now = performance.now()
        this.speedBps = sentBytesThisRun / Math.max(0.05, (now - startedAt) / 1000)

        if (now - lastUiEmit >= 250 || idx === totalChunks - 1) {
          lastUiEmit = now
          this.emitSnapshot()
        }
      }
    }

    try {
      const workerCount = Math.min(MAX_IN_FLIGHT_CHUNKS, Math.max(1, totalChunks - cursor))
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
    } catch (err) {
      if (!loop.cancelled && !this.closed) {
        this.session.events.onError(err instanceof Error ? err.message : 'Failed sending chunk')
      }
    } finally {
      if (this.activeSends.get(fileId) === loop) {
        this.activeSends.delete(fileId)
      }
      this.emitSnapshot()
    }
  }

  private async readSendSlice(
    item: SelectedSendFile,
    start: number,
    end: number
  ): Promise<Uint8Array> {
    if (item.file) {
      const buf = await item.file.slice(start, end).arrayBuffer()
      return new Uint8Array(buf)
    }
    if (item.nativePath && window.relayZeroDesktop?.isDesktop) {
      return window.relayZeroDesktop.readFileSlice(item.nativePath, start, end)
    }
    if (item.contentUri && window.relayZeroAndroid?.isAndroidApp?.()) {
      const b64 = window.relayZeroAndroid.readUriSliceBase64(item.contentUri, start, end)
      return base64ToUint8(b64)
    }
    throw new Error(`No readable file handle for ${item.name}`)
  }

  getSnapshot(): PeerSnapshot {
    return {
      sessionId: this.peerSessionId,
      deviceName: this.peerHello?.deviceName ?? 'Connecting device…',
      platform: this.peerHello?.platform ?? 'web',
      devicePubKeyHex: this.peerHello?.devicePubKeyHex,
      connectionMode: this.connectionMode,
      authenticated: this.isAuthenticated(),
      activeFileName: this.activeFileName,
      transferredBytes: this.transferredBytes,
      speedBps: this.speedBps
    }
  }

  emitSnapshot(): void {
    this.session.events.onPeerUpdated(this.getSnapshot())
  }

  close(): void {
    this.closed = true
    if (this.relayFallbackTimer) {
      clearTimeout(this.relayFallbackTimer)
      this.relayFallbackTimer = null
    }
    for (const loop of this.activeSends.values()) {
      loop.cancelled = true
    }
    this.activeSends.clear()
    this.clearDcReassembly()
    this.pendingInbound = []
    this.pendingIceCandidates = []
    this.pendingAuthProofHex = null
    try {
      this.dc?.close()
    } catch {
      // ignore
    }
    try {
      this.rtc?.close()
    } catch {
      // ignore
    }
    this.dc = null
    this.rtc = null
  }
}

export class TransferSessionController {
  readonly joinCode: string
  readonly discoveryId: string
  readonly localSessionId: string
  readonly role: PeerRole
  readonly relay: RelaySocketClient
  readonly relayMode: RelayModeSetting
  readonly deviceName: string
  readonly platform: string
  readonly devicePubKeyHex: string
  readonly events: SessionEvents
  readonly sendFiles = new Map<string, SelectedSendFile>()

  private sendTexts: TextOffer[] = []
  private transferId: string = generateRandomHex(16)
  private readonly peers = new Map<string, PeerConnectionLink>()
  private readonly downloads = new Map<string, ActiveDownloadState>()
  private unsubs: Array<() => void> = []
  private manifestSentTo = new Set<string>()
  private closed = false

  private constructor(params: {
    joinCode: string
    discoveryId: string
    role: PeerRole
    relay: RelaySocketClient
    relayMode: RelayModeSetting
    deviceName: string
    platform: string
    devicePubKeyHex: string
    events: SessionEvents
  }) {
    this.joinCode = params.joinCode
    this.discoveryId = params.discoveryId
    this.localSessionId = generateSessionId()
    this.role = params.role
    this.relay = params.relay
    this.relayMode = params.relayMode
    this.deviceName = params.deviceName
    this.platform = params.platform
    this.devicePubKeyHex = params.devicePubKeyHex
    this.events = params.events
  }

  static async create(params: {
    joinCode: string
    role: PeerRole
    relay: RelaySocketClient
    relayMode: RelayModeSetting
    deviceName: string
    platform: string
    devicePubKeyHex: string
    events: SessionEvents
  }): Promise<TransferSessionController> {
    const discoveryId = await deriveDiscoveryId(params.joinCode)
    const ctrl = new TransferSessionController({
      ...params,
      discoveryId
    })
    await ctrl.start()
    return ctrl
  }

  private async start(): Promise<void> {
    await this.relay.ensureConnected()

    this.unsubs.push(
      this.relay.onJson((msg) => {
        void this.handleSignalingMessage(msg)
      }),
      this.relay.onBinary((pkt) => {
        this.handleBinaryPacket(pkt)
      })
    )

    this.relay.sendJson({
      type: 'join-room',
      discoveryId: this.discoveryId,
      sessionId: this.localSessionId,
      role: this.role
    })

    // Open parallel binary lanes in background for up to 1 Gbps+ throughput
    if (this.relayMode !== 'direct-only') {
      void this.relay.openDataLanes(this.discoveryId, this.localSessionId, RELAY_LANE_COUNT)
    }
  }

  setSendPayload(files: SelectedSendFile[], texts: TextOffer[]): void {
    this.sendFiles.clear()
    for (const f of files) this.sendFiles.set(f.id, f)
    this.sendTexts = texts
    this.transferId = generateRandomHex(16)
    this.manifestSentTo.clear()

    for (const link of this.peers.values()) {
      if (link.isAuthenticated() && link.isTransportReady()) {
        void this.sendManifestTo(link)
      }
    }
  }

  onLinkAuthenticatedAndReady(link: PeerConnectionLink): void {
    if (
      this.role === 'sender' &&
      link.isAuthenticated() &&
      link.isTransportReady() &&
      !this.manifestSentTo.has(link.peerSessionId)
    ) {
      void this.sendManifestTo(link)
    }
  }

  private async sendManifestTo(link: PeerConnectionLink): Promise<void> {
    this.manifestSentTo.add(link.peerSessionId)
    const offers: FileOffer[] = Array.from(this.sendFiles.values()).map((f) => ({
      id: f.id,
      name: f.name,
      relativePath: f.relativePath || f.name,
      size: f.size,
      mimeType: f.mimeType || 'application/octet-stream',
      chunkSize: CHUNK_SIZE_BYTES,
      totalChunks: f.size === 0 ? 0 : Math.ceil(f.size / CHUNK_SIZE_BYTES)
    }))

    const totalBytes = offers.reduce((sum, o) => sum + o.size, 0)
    await link.sendControl({
      type: 'transfer-manifest',
      transferId: this.transferId,
      files: offers,
      texts: this.sendTexts,
      totalBytes
    })
  }

  sendSignal(toSessionId: string, payload: Record<string, unknown>): void {
    if (this.closed) return
    try {
      this.relay.sendJson({
        type: 'relay-signal',
        discoveryId: this.discoveryId,
        fromSessionId: this.localSessionId,
        toSessionId,
        payload
      })
    } catch {
      // ignore if disconnected
    }
  }

  private async handleSignalingMessage(msg: SignalingServerMessage): Promise<void> {
    if (this.closed) return
    if (msg.type === 'room-peers' && msg.discoveryId === this.discoveryId) {
      for (const peer of msg.peers) {
        if (peer.role !== this.role && !this.peers.has(peer.sessionId)) {
          await this.attachPeer(peer.sessionId, peer.role)
        }
      }
      return
    }

    if (msg.type === 'peer-joined' && msg.discoveryId === this.discoveryId) {
      if (msg.role !== this.role && !this.peers.has(msg.sessionId)) {
        await this.attachPeer(msg.sessionId, msg.role)
      }
      return
    }

    if (msg.type === 'peer-left' && msg.discoveryId === this.discoveryId) {
      const existing = this.peers.get(msg.sessionId)
      if (existing) {
        existing.close()
        this.peers.delete(msg.sessionId)
        this.manifestSentTo.delete(msg.sessionId)
        this.events.onPeerRemoved(msg.sessionId)
      }
      return
    }

    if (msg.type === 'relay-signal' && msg.discoveryId === this.discoveryId) {
      const link = this.peers.get(msg.fromSessionId)
      if (link) {
        await link.handleSignal(msg.payload)
      }
    }
  }

  private handleBinaryPacket(pkt: BinaryRelayInbound): void {
    if (this.closed) return
    if (pkt.discoveryPrefixHex !== this.discoveryId.slice(0, 32)) return
    if (pkt.toSessionHex !== this.localSessionId.slice(0, 32)) return

    const link = this.peers.get(pkt.fromSessionHex)
    if (link) {
      link.enqueueEncryptedInbound(pkt.payload)
    }
  }

  private async attachPeer(peerSessionId: string, peerRole: PeerRole): Promise<void> {
    const link = new PeerConnectionLink(this, peerSessionId, peerRole)
    this.peers.set(peerSessionId, link)
    await link.start()
  }

  async requestDownload(params: {
    peerSessionId: string
    transferId: string
    offer: FileOffer
    autoSaveFolder: string | null
    directoryHandle?: FileSystemDirectoryHandle | null
    preferSavePicker?: boolean
  }): Promise<void> {
    const { peerSessionId, transferId, offer, autoSaveFolder, directoryHandle, preferSavePicker } =
      params
    const link = this.peers.get(peerSessionId) ?? Array.from(this.peers.values())[0]
    if (!link) throw new Error('Sender is not connected')

    let state = this.downloads.get(offer.id)
    if (!state) {
      const sink = await createFileSink({
        transferId,
        offer,
        autoSaveFolder,
        directoryHandle: directoryHandle as never,
        preferSavePicker
      })
      state = {
        transferId,
        offer,
        bitmap: new ChunkBitmap(offer.totalChunks),
        sink,
        paused: false,
        cancelled: false,
        receivedBytes: 0,
        lastTickBytes: 0,
        lastTickAt: performance.now(),
        speedBps: 0
      }
      this.downloads.set(offer.id, state)
    } else {
      state.paused = false
    }

    if (offer.totalChunks === 0) {
      const res = await state.sink.finish()
      this.downloads.delete(offer.id)
      this.events.onFileCompleted(offer.id, res.savedPath, res.blob)
      await link.sendControl({ type: 'file-complete', transferId, fileId: offer.id })
      return
    }

    await link.sendControl({
      type: 'file-request',
      transferId,
      fileId: offer.id,
      startChunk: state.bitmap.nextMissing(),
      bitmapBase64: state.bitmap.completedCount > 0 ? state.bitmap.toBase64() : undefined
    })
  }

  async pauseDownload(fileId: string): Promise<void> {
    const state = this.downloads.get(fileId)
    if (!state) return
    state.paused = true
    for (const link of this.peers.values()) {
      await link.sendControl({
        type: 'file-pause',
        transferId: state.transferId,
        fileId
      })
    }
  }

  async cancelDownload(fileId: string): Promise<void> {
    const state = this.downloads.get(fileId)
    if (!state) return
    state.cancelled = true
    await state.sink.abort()
    this.downloads.delete(fileId)
    for (const link of this.peers.values()) {
      await link.sendControl({
        type: 'file-cancel',
        transferId: state.transferId,
        fileId
      })
    }
  }

  async handleIncomingChunk(fileId: string, chunkIndex: number, data: Uint8Array): Promise<void> {
    const state = this.downloads.get(fileId)
    if (!state || state.paused || state.cancelled) return
    if (state.bitmap.has(chunkIndex)) return

    const offset = chunkIndex * state.offer.chunkSize
    try {
      await state.sink.writeAt(offset, data)
    } catch (err) {
      state.cancelled = true
      this.downloads.delete(fileId)
      await state.sink.abort().catch(() => {})
      for (const link of this.peers.values()) {
        void link.sendControl({
          type: 'file-cancel',
          transferId: state.transferId,
          fileId,
          reason: err instanceof Error ? err.message : 'Write failed'
        })
      }
      this.events.onFileFailed(
        fileId,
        err instanceof Error ? err.message : 'Failed writing received file chunk'
      )
      return
    }
    state.bitmap.mark(chunkIndex)
    state.receivedBytes += data.byteLength

    const now = performance.now()
    const dt = (now - state.lastTickAt) / 1000
    if (dt >= 0.25 || state.bitmap.isComplete) {
      state.speedBps = Math.max(0, (state.receivedBytes - state.lastTickBytes) / Math.max(0.05, dt))
      state.lastTickAt = now
      state.lastTickBytes = state.receivedBytes

      this.events.onFileProgress(
        fileId,
        state.receivedBytes,
        state.speedBps,
        state.bitmap.completedCount
      )

      const senderLink = Array.from(this.peers.values())[0]
      if (senderLink) {
        void senderLink.sendControl({
          type: 'download-progress',
          transferId: state.transferId,
          fileId,
          receivedBytes: state.receivedBytes
        })
      }
    }

    if (state.bitmap.isComplete) {
      try {
        const res = await state.sink.finish()
        this.downloads.delete(fileId)
        this.events.onFileCompleted(fileId, res.savedPath, res.blob)
        const senderLink = Array.from(this.peers.values())[0]
        if (senderLink) {
          void senderLink.sendControl({
            type: 'file-complete',
            transferId: state.transferId,
            fileId
          })
        }
      } catch (err) {
        state.cancelled = true
        this.downloads.delete(fileId)
        await state.sink.abort().catch(() => {})
        this.events.onFileFailed(
          fileId,
          err instanceof Error ? err.message : 'Failed finalizing saved file'
        )
      }
    }
  }

  async sendPairRequest(peerSessionId?: string): Promise<void> {
    const target = peerSessionId ? this.peers.get(peerSessionId) : Array.from(this.peers.values())[0]
    if (!target) return
    await target.sendControl({
      type: 'pair-request',
      devicePubKeyHex: this.devicePubKeyHex,
      deviceName: this.deviceName,
      platform: this.platform
    })
  }

  async sendPairAccept(peerSessionId: string): Promise<void> {
    const target = this.peers.get(peerSessionId)
    if (!target) return
    await target.sendControl({
      type: 'pair-accept',
      devicePubKeyHex: this.devicePubKeyHex,
      deviceName: this.deviceName,
      platform: this.platform
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const link of this.peers.values()) {
      await link.sendControl({ type: 'session-end' }).catch(() => {})
      link.close()
    }
    this.peers.clear()
    for (const state of this.downloads.values()) {
      await state.sink.abort().catch(() => {})
    }
    this.downloads.clear()
    this.relay.closeDataLanes()

    try {
      this.relay.sendJson({
        type: 'leave-room',
        discoveryId: this.discoveryId,
        sessionId: this.localSessionId
      })
    } catch {
      // ignore
    }

    for (const unsub of this.unsubs) unsub()
    this.unsubs = []
  }
}
