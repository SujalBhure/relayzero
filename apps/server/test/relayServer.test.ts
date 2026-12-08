import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  computeTopicProof,
  computeTranscriptHash,
  decodeBinaryFrame,
  decodeRelayBinaryPacket,
  deriveDiscoveryId,
  deriveSessionAesKey,
  encodeBinaryChunkFrame,
  encodeRelayBinaryPacket,
  generateEphemeralKeyPair,
  generateFileId,
  generateJoinCode,
  generateRandomHex,
  generateSessionId,
  SessionCipher,
  verifyTopicProof,
  type SignalingServerMessage
} from '@relayzero/protocol'
import { RelayZeroServer } from '../src/relayServer.js'

function waitForMessage(ws: WebSocket, predicate: (msg: SignalingServerMessage) => boolean): Promise<SignalingServerMessage> {
  return new Promise((resolve) => {
    const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return
      const parsed = JSON.parse(data.toString('utf8')) as SignalingServerMessage
      if (predicate(parsed)) {
        ws.off('message', onMsg)
        resolve(parsed)
      }
    }
    ws.on('message', onMsg)
  })
}

function waitForBinary(ws: WebSocket): Promise<Uint8Array> {
  return new Promise((resolve) => {
    const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return
      ws.off('message', onMsg)
      resolve(new Uint8Array(data as Buffer))
    }
    ws.on('message', onMsg)
  })
}

describe('RelayZeroServer', () => {
  const servers: RelayZeroServer[] = []

  afterEach(async () => {
    await Promise.all(servers.map((s) => s.close()))
    servers.length = 0
  })

  it('reports unlimited caps at /limits.json and healthy status at /health', async () => {
    const server = new RelayZeroServer()
    servers.push(server)
    const { port } = await server.listen(0, '127.0.0.1')

    const limitsRes = await fetch(`http://127.0.0.1:${port}/limits.json`)
    expect(limitsRes.status).toBe(200)
    const limits = (await limitsRes.json()) as {
      maxTransferBytes: number | null
      maxWebLinkBytes: number | null
      throttleBytesPerSec: number | null
      unlimited: boolean
      proFeaturesFree: boolean
    }
    expect(limits.maxTransferBytes).toBeNull()
    expect(limits.maxWebLinkBytes).toBeNull()
    expect(limits.throttleBytesPerSec).toBeNull()
    expect(limits.unlimited).toBe(true)
    expect(limits.proFeaturesFree).toBe(true)

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`)
    expect(healthRes.status).toBe(200)
    const health = (await healthRes.json()) as { ok: boolean }
    expect(health.ok).toBe(true)

    const discoverRes = await fetch(
      `http://127.0.0.1:${port}/discover?discoveryId=${'ab'.repeat(32)}`
    )
    expect(discoverRes.status).toBe(200)
    const discover = (await discoverRes.json()) as { wsUrls: string[] }
    expect(Array.isArray(discover.wsUrls)).toBe(true)
  })

  it('relays E2E encrypted chunks blindly with zero cap and zero throttling', async () => {
    const server = new RelayZeroServer()
    servers.push(server)
    const { port } = await server.listen(0, '127.0.0.1')

    const joinCode = generateJoinCode()
    const discoveryId = await deriveDiscoveryId(joinCode)
    const senderSession = generateSessionId()
    const receiverSession = generateSessionId()

    const senderWs = new WebSocket(`ws://127.0.0.1:${port}`)
    const receiverWs = new WebSocket(`ws://127.0.0.1:${port}`)
    await Promise.all([
      new Promise<void>((r) => senderWs.once('open', () => r())),
      new Promise<void>((r) => receiverWs.once('open', () => r()))
    ])

    const joinedPeerPromise = waitForMessage(senderWs, (m) => m.type === 'peer-joined')
    senderWs.send(JSON.stringify({ type: 'join-room', discoveryId, sessionId: senderSession, role: 'sender' }))
    receiverWs.send(JSON.stringify({ type: 'join-room', discoveryId, sessionId: receiverSession, role: 'receiver' }))
    await joinedPeerPromise

    // Perform ephemeral ECDH + mutual topic proof through relay signaling
    const senderEcdh = await generateEphemeralKeyPair()
    const receiverEcdh = await generateEphemeralKeyPair()
    const senderNonce = generateRandomHex(32)
    const receiverNonce = generateRandomHex(32)
    const transcript = await computeTranscriptHash(senderEcdh.publicKeyHex, receiverEcdh.publicKeyHex)

    const proof = await computeTopicProof({
      joinCode,
      role: 'sender',
      transcriptHashHex: transcript,
      peerNonceHex: receiverNonce
    })
    expect(
      await verifyTopicProof({
        joinCode,
        expectedProverRole: 'sender',
        transcriptHashHex: transcript,
        localNonceHex: receiverNonce,
        receivedProofHex: proof
      })
    ).toBe(true)

    const senderKey = await deriveSessionAesKey({
      localPrivateKey: senderEcdh.keyPair.privateKey,
      peerPublicKeyHex: receiverEcdh.publicKeyHex,
      joinCode,
      transcriptHashHex: transcript
    })
    const receiverKey = await deriveSessionAesKey({
      localPrivateKey: receiverEcdh.keyPair.privateKey,
      peerPublicKeyHex: senderEcdh.publicKeyHex,
      joinCode,
      transcriptHashHex: transcript
    })

    const senderCipher = new SessionCipher(senderKey)
    const receiverCipher = new SessionCipher(receiverKey)

    const fileId = generateFileId()
    const chunkBytes = new Uint8Array(512 * 1024) // 512 KiB single chunk test
    chunkBytes[0] = 0xde
    chunkBytes[chunkBytes.length - 1] = 0xad

    const plainFrame = encodeBinaryChunkFrame(fileId, 0, chunkBytes)
    const encryptedPayload = await senderCipher.encrypt(plainFrame)
    const relayPacket = encodeRelayBinaryPacket(discoveryId, senderSession, receiverSession, encryptedPayload)

    const receivedPromise = waitForBinary(receiverWs)
    senderWs.send(relayPacket)
    const relayedRaw = await receivedPromise

    const unpacked = decodeRelayBinaryPacket(relayedRaw)
    const decrypted = await receiverCipher.decrypt(unpacked.payload)
    const decoded = decodeBinaryFrame(decrypted)

    expect(decoded.kind).toBe('chunk')
    if (decoded.kind === 'chunk') {
      expect(decoded.fileIdHex).toBe(fileId)
      expect(decoded.chunkIndex).toBe(0)
      expect(decoded.data.length).toBe(512 * 1024)
      expect(decoded.data[0]).toBe(0xde)
      expect(decoded.data[decoded.data.length - 1]).toBe(0xad)
    }

    expect(server.getStats().relayedPackets).toBe(1)

    senderWs.close()
    receiverWs.close()
  })

  it('answers check-room queries without emitting phantom peer-joined events to sender', async () => {
    const server = new RelayZeroServer()
    servers.push(server)
    const { port } = await server.listen(0, '127.0.0.1')

    const joinCode = generateJoinCode()
    const discoveryId = await deriveDiscoveryId(joinCode)
    const senderWs = new WebSocket(`ws://127.0.0.1:${port}`)
    const probeWs = new WebSocket(`ws://127.0.0.1:${port}`)
    await Promise.all([
      new Promise<void>((r) => senderWs.once('open', () => r())),
      new Promise<void>((r) => probeWs.once('open', () => r()))
    ])

    let senderSawPeerJoined = false
    senderWs.on('message', (d, isBin) => {
      if (isBin) return
      const m = JSON.parse(d.toString('utf8')) as SignalingServerMessage
      if (m.type === 'peer-joined') senderSawPeerJoined = true
    })

    const emptyStatusPromise = waitForMessage(probeWs, (m) => m.type === 'room-status')
    probeWs.send(JSON.stringify({ type: 'check-room', discoveryId }))
    const emptyStatus = await emptyStatusPromise
    expect(emptyStatus.type === 'room-status' && emptyStatus.hasSender).toBe(false)

    const roomPeersPromise = waitForMessage(senderWs, (m) => m.type === 'room-peers')
    senderWs.send(
      JSON.stringify({
        type: 'join-room',
        discoveryId,
        sessionId: generateSessionId(),
        role: 'sender'
      })
    )
    await roomPeersPromise

    const activeStatusPromise = waitForMessage(probeWs, (m) => m.type === 'room-status')
    probeWs.send(JSON.stringify({ type: 'check-room', discoveryId }))
    const activeStatus = await activeStatusPromise
    expect(activeStatus.type === 'room-status' && activeStatus.hasSender).toBe(true)
    expect(senderSawPeerJoined).toBe(false)

    senderWs.close()
    probeWs.close()
  })
})
