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
})
