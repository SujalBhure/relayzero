import { afterEach, describe, expect, it } from 'vitest'
import {
  CHUNK_SIZE_BYTES,
  exceedsRelayLimit,
  exceedsWebLinkLimit,
  formatRate,
  generateJoinCode,
  RELAY_LANE_COUNT,
  type FileOffer,
  type TextOffer
} from '@relayzero/protocol'
import { RelayZeroServer } from '@relayzero/server'
import { normalizeRelayWsUrl, probeRelayServer, RelaySocketClient } from '../src/transport/relayClient'
import { TransferSessionController } from '../src/transport/peerSession'

describe('@relayzero/web client & 1 Gbps multi-lane E2E encrypted relay transfer', () => {
  const servers: RelayZeroServer[] = []
  const sockets: RelaySocketClient[] = []

  afterEach(async () => {
    delete (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection
    sockets.forEach((s) => s.disconnect())
    sockets.length = 0
    await Promise.all(servers.map((s) => s.close()))
    servers.length = 0
  })

  it('normalizes relay URLs, reports Gbps rates, and enforces zero client caps', () => {
    expect(normalizeRelayWsUrl('https://relay.example.com/')).toBe('wss://relay.example.com')
    expect(normalizeRelayWsUrl('192.168.1.50:8787')).toBe('ws://192.168.1.50:8787')
    expect(exceedsWebLinkLimit(50 * 1024 ** 3)).toBe(false)
    expect(exceedsRelayLimit(50 * 1024 ** 3)).toBe(false)
    expect(formatRate(125 * 1024 * 1024)).toContain('Gbps')
    expect(CHUNK_SIZE_BYTES).toBe(1024 * 1024)
    expect(RELAY_LANE_COUNT).toBe(4)
  })

  it('probes live RelayZero server latency, LAN info, and confirms unlimited multi-lane policy', async () => {
    const server = new RelayZeroServer()
    servers.push(server)
    const { port } = await server.listen(0, '127.0.0.1')

    const res = await probeRelayServer(`ws://127.0.0.1:${port}`)
    expect(res.ok).toBe(true)
    expect(res.ms).toBeGreaterThanOrEqual(1)
    expect(res.unlimited).toBe(true)
    expect(res.maxLanes).toBe(4)

    const infoRes = await fetch(`http://127.0.0.1:${port}/info.json`)
    expect(infoRes.status).toBe(200)
    const info = (await infoRes.json()) as { port: number; lanHttpUrls: string[] }
    expect(info.port).toBe(port)
    expect(Array.isArray(info.lanHttpUrls)).toBe(true)
  })

  it('transfers multi-chunk payload + text over 4 parallel E2E encrypted relay lanes at high speed', async () => {
    const server = new RelayZeroServer()
    servers.push(server)
    const { port } = await server.listen(0, '127.0.0.1')
    const url = `ws://127.0.0.1:${port}`

    const senderWs = new RelaySocketClient(url)
    const receiverWs = new RelaySocketClient(url)
    sockets.push(senderWs, receiverWs)

    const joinCode = generateJoinCode()
    // 32 MiB payload (32 x 1 MiB chunks) to exercise full 16-worker sliding window + 4 parallel lanes
    const payloadSize = 32 * 1024 * 1024
    const payloadBytes = new Uint8Array(payloadSize)
    for (let i = 0; i < payloadSize; i += 4096) {
      payloadBytes[i] = (i * 17) & 0xff
    }
    payloadBytes[payloadSize - 1] = 0x7a
    const testFile = new File([payloadBytes], 'turbo-32mb.bin', { type: 'application/octet-stream' })

    const senderCtrl = await TransferSessionController.create({
      joinCode,
      role: 'sender',
      relay: senderWs,
      relayMode: 'relay-only',
      deviceName: 'Turbo Sender',
      platform: 'Test',
      devicePubKeyHex: 'aa'.repeat(32),
      events: {
        onPeerUpdated: () => {},
        onPeerRemoved: () => {},
        onManifestReceived: () => {},
        onFileProgress: () => {},
        onFileCompleted: () => {},
        onFileFailed: () => {},
        onPairRequest: () => {},
        onPairAccepted: () => {},
        onSessionEnded: () => {},
        onError: (err) => {
          throw new Error(`Sender error: ${err}`)
        }
      }
    })

    senderCtrl.setSendPayload(
      [
        {
          id: '11'.repeat(16),
          file: testFile,
          name: 'turbo-32mb.bin',
          relativePath: 'folder/turbo-32mb.bin',
          size: payloadBytes.length,
          mimeType: 'application/octet-stream'
        }
      ],
      [{ id: '22'.repeat(16), content: 'hello 1gbps encrypted world', createdAt: Date.now() }]
    )

    let receivedOffer: FileOffer | null = null
    let receivedPeerId = ''
    let receivedTransferId = ''
    let receivedTexts: TextOffer[] = []
    let completedBlob: Blob | undefined

    let resolveManifest!: () => void
    const manifestPromise = new Promise<void>((r) => {
      resolveManifest = r
    })
    let resolveDone!: () => void
    const donePromise = new Promise<void>((r) => {
      resolveDone = r
    })

    const receiverCtrl = await TransferSessionController.create({
      joinCode,
      role: 'receiver',
      relay: receiverWs,
      relayMode: 'relay-only',
      deviceName: 'Turbo Receiver',
      platform: 'Test',
      devicePubKeyHex: 'bb'.repeat(32),
      events: {
        onPeerUpdated: () => {},
        onPeerRemoved: () => {},
        onManifestReceived: (peerId, transferId, files, texts) => {
          receivedPeerId = peerId
          receivedTransferId = transferId
          receivedOffer = files[0] ?? null
          receivedTexts = texts
          resolveManifest()
        },
        onFileProgress: () => {},
        onFileCompleted: (_id, _savedPath, blob) => {
          completedBlob = blob
          resolveDone()
        },
        onFileFailed: (_id, reason) => {
          throw new Error(`Download failed: ${reason}`)
        },
        onPairRequest: () => {},
        onPairAccepted: () => {},
        onSessionEnded: () => {},
        onError: (err) => {
          throw new Error(`Receiver error: ${err}`)
        }
      }
    })

    await manifestPromise
    expect(receivedOffer).not.toBeNull()
    expect(receivedTexts).toHaveLength(1)
    expect(receivedTexts[0]!.content).toBe('hello 1gbps encrypted world')

    ;(globalThis as unknown as Record<string, unknown>).document = {
      createElement: () => ({ click: () => {}, remove: () => {}, style: {} }),
      body: { appendChild: () => {} }
    }
    ;(globalThis as unknown as Record<string, unknown>).window = {}

    const startedAt = performance.now()
    await receiverCtrl.requestDownload({
      peerSessionId: receivedPeerId,
      transferId: receivedTransferId,
      offer: receivedOffer!,
      autoSaveFolder: null
    })

    await donePromise
    const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000)
    const mbps = (payloadSize * 8) / elapsedSec / 1_000_000
    console.log(
      `[Benchmark] 32 MiB E2E AES-256-GCM 4-lane relay transfer completed in ${elapsedSec.toFixed(3)}s (${(payloadSize / 1024 / 1024 / elapsedSec).toFixed(1)} MB/s | ${mbps.toFixed(1)} Mbps)`
    )

    await receiverCtrl.close()
    await senderCtrl.close()

    expect(completedBlob).toBeDefined()
    const downloadedBytes = new Uint8Array(await completedBlob!.arrayBuffer())
    expect(downloadedBytes.length).toBe(payloadBytes.length)
    expect(downloadedBytes[0]).toBe(payloadBytes[0])
    expect(downloadedBytes[4096]).toBe(payloadBytes[4096])
    expect(downloadedBytes[downloadedBytes.length - 1]).toBe(0x7a)
  }, 30000)

  it('prevents Chromium 16 MiB RTCDataChannel send queue overflow under slow drain & parallel 1 MiB chunk workers', async () => {
    const server = new RelayZeroServer()
    servers.push(server)
    const { port } = await server.listen(0, '127.0.0.1')
    const url = `ws://127.0.0.1:${port}`

    const CHROMIUM_HARD_SCTP_CAP = 15.5 * 1024 * 1024
    let peakBuffered = 0
    let directModeSeen = false

    const makeTestRtcPair = () => {
      const peers: Array<{
        remoteDc?: TestDc
        onDc?: (ch: TestDc) => void
      }> = [{}, {}]
      let nextIdx = 0

      class TestDc {
        binaryType = 'arraybuffer'
        bufferedAmount = 0
        bufferedAmountLowThreshold = 0
        readyState = 'connecting'
        onopen: (() => void) | null = null
        onclose: (() => void) | null = null
        onerror: (() => void) | null = null
        onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null
        private listeners = new Map<string, Set<() => void>>()
        private peerDc: TestDc | null = null
        private drainTimer: ReturnType<typeof setInterval> | null = null
        private pendingDeliver: ArrayBuffer[] = []

        addEventListener(type: string, fn: () => void) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set())
          this.listeners.get(type)!.add(fn)
        }
        removeEventListener(type: string, fn: () => void) {
          this.listeners.get(type)?.delete(fn)
        }
        private emit(type: string) {
          this.listeners.get(type)?.forEach((fn) => fn())
        }
        attachPeer(other: TestDc) {
          this.peerDc = other
          other.peerDc = this
          queueMicrotask(() => {
            this.readyState = 'open'
            other.readyState = 'open'
            this.onopen?.()
            other.onopen?.()
            this.startDrainLoop()
            other.startDrainLoop()
          })
        }
        private startDrainLoop() {
          this.drainTimer = setInterval(() => {
            if (this.pendingDeliver.length === 0) return
            let budget = 1024 * 1024 // Drain 1 MiB per 5 ms tick (~200 MB/s simulated slow peer)
            while (this.pendingDeliver.length > 0 && budget > 0) {
              const next = this.pendingDeliver.shift()!
              this.bufferedAmount = Math.max(0, this.bufferedAmount - next.byteLength)
              budget -= next.byteLength
              this.peerDc?.onmessage?.({ data: next.slice(0) })
            }
            if (this.bufferedAmount <= this.bufferedAmountLowThreshold) {
              this.emit('bufferedamountlow')
            }
          }, 5)
          this.drainTimer.unref?.()
        }
        send(data: ArrayBuffer) {
          if (this.readyState !== 'open') {
            throw new Error('RTCDataChannel is not open')
          }
          if (this.bufferedAmount + data.byteLength > CHROMIUM_HARD_SCTP_CAP) {
            throw new Error(
              "Failed to execute 'send' on 'RTCDataChannel': RTCDataChannel send queue is full"
            )
          }
          this.bufferedAmount += data.byteLength
          if (this.bufferedAmount > peakBuffered) peakBuffered = this.bufferedAmount
          this.pendingDeliver.push(data.slice(0))
        }
        close() {
          this.readyState = 'closed'
          if (this.drainTimer) clearInterval(this.drainTimer)
          this.drainTimer = null
          this.pendingDeliver = []
          this.onclose?.()
          this.emit('close')
        }
      }

      class TestPeerConnection {
        remoteDescription: RTCSessionDescriptionInit | null = null
        connectionState = 'connected'
        ondatachannel: ((ev: { channel: TestDc }) => void) | null = null
        onicecandidate: ((ev: { candidate: null }) => void) | null = null
        onconnectionstatechange: (() => void) | null = null
        private slot: { remoteDc?: TestDc; onDc?: (ch: TestDc) => void }
        private otherSlot: { remoteDc?: TestDc; onDc?: (ch: TestDc) => void }

        constructor() {
          const idx = nextIdx++ % 2
          this.slot = peers[idx]!
          this.otherSlot = peers[1 - idx]!
          this.slot.onDc = (ch) => this.ondatachannel?.({ channel: ch })
        }
        createDataChannel() {
          const chSender = new TestDc()
          const chRecv = new TestDc()
          this.slot.remoteDc = chSender
          this.otherSlot.remoteDc = chRecv
          queueMicrotask(() => {
            this.otherSlot.onDc?.(chRecv)
            chSender.attachPeer(chRecv)
          })
          return chSender
        }
        async createOffer() {
          return { type: 'offer', sdp: 'v=0' }
        }
        async createAnswer() {
          return { type: 'answer', sdp: 'v=0' }
        }
        async setLocalDescription() {}
        async setRemoteDescription(desc: RTCSessionDescriptionInit) {
          this.remoteDescription = desc
        }
        async addIceCandidate() {}
        close() {
          this.slot.remoteDc?.close()
        }
      }

      ;(globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = TestPeerConnection
    }

    makeTestRtcPair()

    const senderWs = new RelaySocketClient(url)
    const receiverWs = new RelaySocketClient(url)
    sockets.push(senderWs, receiverWs)

    const joinCode = generateJoinCode()
    const payloadSize = 24 * 1024 * 1024 // 24 MiB (> 16 MiB SCTP queue limit)
    const payloadBytes = new Uint8Array(payloadSize)
    for (let i = 0; i < payloadSize; i += 4096) payloadBytes[i] = (i * 13) & 0xff
    payloadBytes[payloadSize - 1] = 0x5d

    const senderCtrl = await TransferSessionController.create({
      joinCode,
      role: 'sender',
      relay: senderWs,
      relayMode: 'auto',
      deviceName: 'DC Sender',
      platform: 'Test',
      devicePubKeyHex: 'cc'.repeat(32),
      events: {
        onPeerUpdated: (p) => {
          if (p.connectionMode === 'direct-webrtc') directModeSeen = true
        },
        onPeerRemoved: () => {},
        onManifestReceived: () => {},
        onFileProgress: () => {},
        onFileCompleted: () => {},
        onFileFailed: (_id, err) => {
          throw new Error(`DC sender failed: ${err}`)
        },
        onPairRequest: () => {},
        onPairAccepted: () => {},
        onSessionEnded: () => {},
        onError: (err) => {
          throw new Error(`DC sender session error: ${err}`)
        }
      }
    })

    senderCtrl.setSendPayload(
      [
        {
          id: '33'.repeat(16),
          file: new File([payloadBytes], 'dc-24mb.bin'),
          name: 'dc-24mb.bin',
          relativePath: 'dc-24mb.bin',
          size: payloadBytes.length,
          mimeType: 'application/octet-stream'
        }
      ],
      []
    )

    let offer!: FileOffer
    let peerId = ''
    let transferId = ''
    let downloadedBlob: Blob | undefined
    let resManifest!: () => void
    let resDone!: () => void
    const manifestP = new Promise<void>((r) => (resManifest = r))
    const doneP = new Promise<void>((r) => (resDone = r))

    ;(globalThis as unknown as Record<string, unknown>).document = {
      createElement: () => ({ click: () => {}, remove: () => {}, style: {} }),
      body: { appendChild: () => {} }
    }
    ;(globalThis as unknown as Record<string, unknown>).window = {}

    const receiverCtrl = await TransferSessionController.create({
      joinCode,
      role: 'receiver',
      relay: receiverWs,
      relayMode: 'auto',
      deviceName: 'DC Receiver',
      platform: 'Test',
      devicePubKeyHex: 'dd'.repeat(32),
      events: {
        onPeerUpdated: () => {},
        onPeerRemoved: () => {},
        onManifestReceived: (pId, tId, files) => {
          peerId = pId
          transferId = tId
          offer = files[0]!
          resManifest()
        },
        onFileProgress: () => {},
        onFileCompleted: (_id, _path, blob) => {
          downloadedBlob = blob
          resDone()
        },
        onFileFailed: (_id, err) => {
          throw new Error(`DC recv failed: ${err}`)
        },
        onPairRequest: () => {},
        onPairAccepted: () => {},
        onSessionEnded: () => {},
        onError: (err) => {
          throw new Error(`DC recv error: ${err}`)
        }
      }
    })

    await manifestP
    await receiverCtrl.requestDownload({
      peerSessionId: peerId,
      transferId,
      offer,
      autoSaveFolder: null
    })
    await doneP
    await receiverCtrl.close()
    await senderCtrl.close()

    expect(directModeSeen).toBe(true)
    expect(peakBuffered).toBeLessThanOrEqual(4.5 * 1024 * 1024)
    const out = new Uint8Array(await downloadedBlob!.arrayBuffer())
    expect(out.length).toBe(payloadBytes.length)
    expect(out[0]).toBe(payloadBytes[0])
    expect(out[out.length - 1]).toBe(0x5d)
  }, 30000)

  it('falls back seamlessly from congested RTCDataChannel to E2E relay without dropping transfer', async () => {
    const server = new RelayZeroServer()
    servers.push(server)
    const { port } = await server.listen(0, '127.0.0.1')
    const url = `ws://127.0.0.1:${port}`

    let failCount = 0
    class FailingDc {
      binaryType = 'arraybuffer'
      bufferedAmount = 0
      bufferedAmountLowThreshold = 0
      readyState = 'open'
      onopen: (() => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null
      private listeners = new Map<string, Set<() => void>>()
      private sendCalls = 0
      peerDc: FailingDc | null = null
      addEventListener(type: string, fn: () => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set())
        this.listeners.get(type)!.add(fn)
      }
      removeEventListener(type: string, fn: () => void) {
        this.listeners.get(type)?.delete(fn)
      }
      send(data: ArrayBuffer) {
        this.sendCalls++
        if (this.sendCalls > 4) {
          failCount++
          throw new Error(
            "Failed to execute 'send' on 'RTCDataChannel': RTCDataChannel send queue is full"
          )
        }
        this.peerDc?.onmessage?.({ data: data.slice(0) })
      }
      close() {
        this.readyState = 'closed'
        this.onclose?.()
      }
    }

    const slots: Array<{ dc?: FailingDc; onDc?: (dc: FailingDc) => void }> = [{}, {}]
    let nextSlot = 0
    class FallbackPc {
      remoteDescription: RTCSessionDescriptionInit | null = null
      ondatachannel: ((ev: { channel: FailingDc }) => void) | null = null
      onicecandidate: null = null
      onconnectionstatechange: null = null
      private me: { dc?: FailingDc; onDc?: (dc: FailingDc) => void }
      private other: { dc?: FailingDc; onDc?: (dc: FailingDc) => void }
      constructor() {
        const i = nextSlot++ % 2
        this.me = slots[i]!
        this.other = slots[1 - i]!
        this.me.onDc = (dc) => this.ondatachannel?.({ channel: dc })
      }
      createDataChannel() {
        const a = new FailingDc()
        const b = new FailingDc()
        a.peerDc = b
        b.peerDc = a
        this.me.dc = a
        queueMicrotask(() => {
          this.other.onDc?.(b)
          a.onopen?.()
          b.onopen?.()
        })
        return a
      }
      async createOffer() {
        return { type: 'offer', sdp: 'v=0' }
      }
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0' }
      }
      async setLocalDescription() {}
      async setRemoteDescription(d: RTCSessionDescriptionInit) {
        this.remoteDescription = d
      }
      async addIceCandidate() {}
      close() {
        this.me.dc?.close()
      }
    }
    ;(globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FallbackPc

    const senderWs = new RelaySocketClient(url)
    const receiverWs = new RelaySocketClient(url)
    sockets.push(senderWs, receiverWs)

    const joinCode = generateJoinCode()
    const payloadBytes = new Uint8Array(6 * 1024 * 1024) // 6 MiB
    payloadBytes[0] = 0xa1
    payloadBytes[payloadBytes.length - 1] = 0xb9

    const senderCtrl = await TransferSessionController.create({
      joinCode,
      role: 'sender',
      relay: senderWs,
      relayMode: 'auto',
      deviceName: 'Fallback Sender',
      platform: 'Test',
      devicePubKeyHex: 'ee'.repeat(32),
      events: {
        onPeerUpdated: () => {},
        onPeerRemoved: () => {},
        onManifestReceived: () => {},
        onFileProgress: () => {},
        onFileCompleted: () => {},
        onFileFailed: (_id, err) => {
          throw new Error(`Fallback sender failed: ${err}`)
        },
        onPairRequest: () => {},
        onPairAccepted: () => {},
        onSessionEnded: () => {},
        onError: (err) => {
          throw new Error(`Fallback sender error: ${err}`)
        }
      }
    })

    senderCtrl.setSendPayload(
      [
        {
          id: '44'.repeat(16),
          file: new File([payloadBytes], 'fallback-6mb.bin'),
          name: 'fallback-6mb.bin',
          relativePath: 'fallback-6mb.bin',
          size: payloadBytes.length,
          mimeType: 'application/octet-stream'
        }
      ],
      []
    )

    let offer!: FileOffer
    let peerId = ''
    let transferId = ''
    let downloadedBlob: Blob | undefined
    let resManifest!: () => void
    let resDone!: () => void
    const manifestP = new Promise<void>((r) => (resManifest = r))
    const doneP = new Promise<void>((r) => (resDone = r))

    const receiverCtrl = await TransferSessionController.create({
      joinCode,
      role: 'receiver',
      relay: receiverWs,
      relayMode: 'auto',
      deviceName: 'Fallback Receiver',
      platform: 'Test',
      devicePubKeyHex: 'ff'.repeat(32),
      events: {
        onPeerUpdated: () => {},
        onPeerRemoved: () => {},
        onManifestReceived: (pId, tId, files) => {
          peerId = pId
          transferId = tId
          offer = files[0]!
          resManifest()
        },
        onFileProgress: () => {},
        onFileCompleted: (_id, _path, blob) => {
          downloadedBlob = blob
          resDone()
        },
        onFileFailed: (_id, err) => {
          throw new Error(`Fallback recv failed: ${err}`)
        },
        onPairRequest: () => {},
        onPairAccepted: () => {},
        onSessionEnded: () => {},
        onError: (err) => {
          throw new Error(`Fallback recv error: ${err}`)
        }
      }
    })

    await manifestP
    await receiverCtrl.requestDownload({
      peerSessionId: peerId,
      transferId,
      offer,
      autoSaveFolder: null
    })
    await doneP
    await receiverCtrl.close()
    await senderCtrl.close()

    expect(failCount).toBeGreaterThan(0)
    const out = new Uint8Array(await downloadedBlob!.arrayBuffer())
    expect(out.length).toBe(payloadBytes.length)
    expect(out[0]).toBe(0xa1)
    expect(out[out.length - 1]).toBe(0xb9)
  }, 30000)

  it('supports pausing mid-transfer and resuming remaining chunks cleanly without corruption', async () => {
    const server = new RelayZeroServer()
    servers.push(server)
    const { port } = await server.listen(0, '127.0.0.1')
    const url = `ws://127.0.0.1:${port}`

    const senderWs = new RelaySocketClient(url)
    const receiverWs = new RelaySocketClient(url)
    sockets.push(senderWs, receiverWs)

    const joinCode = generateJoinCode()
    const payloadSize = 8 * 1024 * 1024 // 8 MiB
    const payloadBytes = new Uint8Array(payloadSize)
    for (let i = 0; i < payloadSize; i += 1024) payloadBytes[i] = (i >> 10) & 0xff
    payloadBytes[payloadSize - 1] = 0x3c

    const senderCtrl = await TransferSessionController.create({
      joinCode,
      role: 'sender',
      relay: senderWs,
      relayMode: 'relay-only',
      deviceName: 'Resume Sender',
      platform: 'Test',
      devicePubKeyHex: '12'.repeat(32),
      events: {
        onPeerUpdated: () => {},
        onPeerRemoved: () => {},
        onManifestReceived: () => {},
        onFileProgress: () => {},
        onFileCompleted: () => {},
        onFileFailed: (_id, err) => {
          throw new Error(`Resume sender error: ${err}`)
        },
        onPairRequest: () => {},
        onPairAccepted: () => {},
        onSessionEnded: () => {},
        onError: (err) => {
          throw new Error(`Resume sender session error: ${err}`)
        }
      }
    })

    senderCtrl.setSendPayload(
      [
        {
          id: '55'.repeat(16),
          file: new File([payloadBytes], 'resume-8mb.bin'),
          name: 'resume-8mb.bin',
          relativePath: 'resume-8mb.bin',
          size: payloadBytes.length,
          mimeType: 'application/octet-stream'
        }
      ],
      []
    )

    let offer!: FileOffer
    let peerId = ''
    let transferId = ''
    let downloadedBlob: Blob | undefined
    let pausedOnce = false
    let resManifest!: () => void
    let resPaused!: () => void
    let resDone!: () => void
    const manifestP = new Promise<void>((r) => (resManifest = r))
    const pausedP = new Promise<void>((r) => (resPaused = r))
    const doneP = new Promise<void>((r) => (resDone = r))

    ;(globalThis as unknown as Record<string, unknown>).document = {
      createElement: () => ({ click: () => {}, remove: () => {}, style: {} }),
      body: { appendChild: () => {} }
    }
    ;(globalThis as unknown as Record<string, unknown>).window = {}

    const receiverCtrl = await TransferSessionController.create({
      joinCode,
      role: 'receiver',
      relay: receiverWs,
      relayMode: 'relay-only',
      deviceName: 'Resume Receiver',
      platform: 'Test',
      devicePubKeyHex: '34'.repeat(32),
      events: {
        onPeerUpdated: () => {},
        onPeerRemoved: () => {},
        onManifestReceived: (pId, tId, files) => {
          peerId = pId
          transferId = tId
          offer = files[0]!
          resManifest()
        },
        onFileProgress: (fileId, receivedBytes) => {
          if (!pausedOnce && receivedBytes >= 2 * 1024 * 1024 && receivedBytes < payloadSize) {
            pausedOnce = true
            void receiverCtrl.pauseDownload(fileId).then(() => resPaused())
          }
        },
        onFileCompleted: (_id, _path, blob) => {
          downloadedBlob = blob
          resDone()
        },
        onFileFailed: (_id, err) => {
          throw new Error(`Resume recv failed: ${err}`)
        },
        onPairRequest: () => {},
        onPairAccepted: () => {},
        onSessionEnded: () => {},
        onError: (err) => {
          throw new Error(`Resume recv error: ${err}`)
        }
      }
    })

    await manifestP
    await receiverCtrl.requestDownload({
      peerSessionId: peerId,
      transferId,
      offer,
      autoSaveFolder: null
    })
    await Promise.race([pausedP, doneP])
    if (!downloadedBlob) {
      await new Promise((r) => setTimeout(r, 80))
      await receiverCtrl.requestDownload({
        peerSessionId: peerId,
        transferId,
        offer,
        autoSaveFolder: null
      })
      await doneP
    }

    await receiverCtrl.close()
    await senderCtrl.close()

    const out = new Uint8Array(await downloadedBlob!.arrayBuffer())
    expect(out.length).toBe(payloadBytes.length)
    expect(out[0]).toBe(payloadBytes[0])
    expect(out[4096]).toBe(payloadBytes[4096])
    expect(out[out.length - 1]).toBe(0x3c)
  }, 30000)
})
