import { describe, expect, it } from 'vitest'
import {
  computeTopicProof,
  computeTranscriptHash,
  decodeBinaryFrame,
  decodeRelayBinaryPacket,
  deriveDiscoveryId,
  deriveSessionAesKey,
  encodeBinaryChunkFrame,
  encodeBinaryControlFrame,
  encodeRelayBinaryPacket,
  exceedsRelayLimit,
  exceedsWebLinkLimit,
  extractJoinCode,
  generateEphemeralKeyPair,
  generateFileId,
  generateJoinCode,
  generateRandomHex,
  generateSessionId,
  parseJoinTarget,
  RELAY_MAX_BYTES,
  RELAY_THROTTLE_BYTES_PER_SEC,
  SessionCipher,
  verifyTopicProof,
  WEB_LINK_MAX_BYTES
} from '../src/index.js'

describe('@relayzero/protocol crypto & unlimited policy', () => {
  it('enforces zero byte caps and zero relay throttling (all AlterSend Pro features free)', () => {
    expect(RELAY_MAX_BYTES).toBeNull()
    expect(WEB_LINK_MAX_BYTES).toBeNull()
    expect(RELAY_THROTTLE_BYTES_PER_SEC).toBeNull()
    const fiveHundredGb = 500 * 1024 ** 3
    expect(exceedsWebLinkLimit(fiveHundredGb)).toBe(false)
    expect(exceedsRelayLimit(fiveHundredGb)).toBe(false)
  })

  it('extracts join codes and relay endpoints from URLs and deep links', () => {
    const code = generateJoinCode()
    expect(code).toMatch(/^[0-9a-f]{64}$/)
    expect(extractJoinCode(code.toUpperCase())).toBe(code)
    expect(extractJoinCode(`https://relayzero.local/#${code}`)).toBe(code)
    expect(extractJoinCode(`relayzero://join/${code}`)).toBe(code)
    expect(extractJoinCode('not-a-code')).toBeNull()

    const parsedLan = parseJoinTarget(
      `http://192.168.1.42:8787/?r=http://10.0.0.5:8787#${code}`
    )
    expect(parsedLan).toEqual({
      joinCode: code,
      relayUrls: ['ws://192.168.1.42:8787', 'ws://10.0.0.5:8787']
    })

    // Loopback URLs should not override the receiver's own target list
    const parsedLoop = parseJoinTarget(`http://127.0.0.1:8787/#${code}`)
    expect(parsedLoop).toEqual({ joinCode: code, relayUrls: [] })
  })

  it('derives an opaque discovery ID that does not expose the join code', async () => {
    const code = generateJoinCode()
    const disc = await deriveDiscoveryId(code)
    expect(disc).toMatch(/^[0-9a-f]{64}$/)
    expect(disc).not.toBe(code)
  })

  it('completes mutual topic authentication and E2E AES-256-GCM encryption', async () => {
    const joinCode = generateJoinCode()
    const senderEcdh = await generateEphemeralKeyPair()
    const receiverEcdh = await generateEphemeralKeyPair()
    const senderNonce = generateRandomHex(32)
    const receiverNonce = generateRandomHex(32)

    const transcript = await computeTranscriptHash(
      senderEcdh.publicKeyHex,
      receiverEcdh.publicKeyHex
    )

    const senderProof = await computeTopicProof({
      joinCode,
      role: 'sender',
      transcriptHashHex: transcript,
      peerNonceHex: receiverNonce
    })
    const receiverProof = await computeTopicProof({
      joinCode,
      role: 'receiver',
      transcriptHashHex: transcript,
      peerNonceHex: senderNonce
    })

    expect(
      await verifyTopicProof({
        joinCode,
        expectedProverRole: 'sender',
        transcriptHashHex: transcript,
        localNonceHex: receiverNonce,
        receivedProofHex: senderProof
      })
    ).toBe(true)

    expect(
      await verifyTopicProof({
        joinCode,
        expectedProverRole: 'receiver',
        transcriptHashHex: transcript,
        localNonceHex: receiverNonce,
        receivedProofHex: senderProof
      })
    ).toBe(false)

    expect(
      await verifyTopicProof({
        joinCode,
        expectedProverRole: 'receiver',
        transcriptHashHex: transcript,
        localNonceHex: senderNonce,
        receivedProofHex: receiverProof
      })
    ).toBe(true)

    const senderAes = await deriveSessionAesKey({
      localPrivateKey: senderEcdh.keyPair.privateKey,
      peerPublicKeyHex: receiverEcdh.publicKeyHex,
      joinCode,
      transcriptHashHex: transcript
    })
    const receiverAes = await deriveSessionAesKey({
      localPrivateKey: receiverEcdh.keyPair.privateKey,
      peerPublicKeyHex: senderEcdh.publicKeyHex,
      joinCode,
      transcriptHashHex: transcript
    })

    const senderCipher = new SessionCipher(senderAes)
    const receiverCipher = new SessionCipher(receiverAes)

    const payload = new Uint8Array([10, 20, 30, 40, 50])
    const fileId = generateFileId()
    const plainFrame = encodeBinaryChunkFrame(fileId, 7, payload)
    const encrypted = await senderCipher.encrypt(plainFrame)
    const decrypted = await receiverCipher.decrypt(encrypted)
    const decoded = decodeBinaryFrame(decrypted)

    expect(decoded.kind).toBe('chunk')
    if (decoded.kind === 'chunk') {
      expect(decoded.fileIdHex).toBe(fileId)
      expect(decoded.chunkIndex).toBe(7)
      expect(Array.from(decoded.data)).toEqual([10, 20, 30, 40, 50])
    }

    const controlFrame = encodeBinaryControlFrame({ type: 'session-end' })
    const decodedCtrl = decodeBinaryFrame(
      await receiverCipher.decrypt(await senderCipher.encrypt(controlFrame))
    )
    expect(decodedCtrl).toEqual({ kind: 'control', message: { type: 'session-end' } })
  })

  it('interoperates between WebCrypto sender and pure-JS @noble LAN HTTP receiver', async () => {
    const joinCode = generateJoinCode()
    const webSenderEcdh = await generateEphemeralKeyPair(false)
    const httpLanReceiverEcdh = await generateEphemeralKeyPair(true)
    const senderNonce = generateRandomHex(32)
    const receiverNonce = generateRandomHex(32)

    const transcript = await computeTranscriptHash(
      webSenderEcdh.publicKeyHex,
      httpLanReceiverEcdh.publicKeyHex
    )

    const webProof = await computeTopicProof(
      { joinCode, role: 'sender', transcriptHashHex: transcript, peerNonceHex: receiverNonce },
      false
    )
    const nobleProof = await computeTopicProof(
      { joinCode, role: 'sender', transcriptHashHex: transcript, peerNonceHex: receiverNonce },
      true
    )
    expect(webProof).toBe(nobleProof)

    const senderKey = await deriveSessionAesKey({
      localPrivateKey: webSenderEcdh.keyPair.privateKey,
      peerPublicKeyHex: httpLanReceiverEcdh.publicKeyHex,
      joinCode,
      transcriptHashHex: transcript
    })
    const receiverKey = await deriveSessionAesKey({
      localPrivateKey: httpLanReceiverEcdh.keyPair.privateKey,
      peerPublicKeyHex: webSenderEcdh.publicKeyHex,
      joinCode,
      transcriptHashHex: transcript
    })

    const senderCipher = new SessionCipher(senderKey)
    const receiverCipher = new SessionCipher(receiverKey)

    const msg = new TextEncoder().encode('1 Gbps LAN E2E payload')
    const encrypted = await senderCipher.encrypt(msg)
    const decrypted = await receiverCipher.decrypt(encrypted)
    expect(new TextDecoder().decode(decrypted)).toBe('1 Gbps LAN E2E payload')

    // And reverse direction: pure-JS @noble encrypts -> WebCrypto decrypts
    const reply = await receiverCipher.encrypt(new TextEncoder().encode('ack from LAN phone'))
    const decryptedReply = await senderCipher.decrypt(reply)
    expect(new TextDecoder().decode(decryptedReply)).toBe('ack from LAN phone')
  })

  it('encodes and decodes blind relay binary routing packets', async () => {
    const disc = await deriveDiscoveryId(generateJoinCode())
    const from = generateSessionId()
    const to = generateSessionId()
    const cipherPayload = new Uint8Array([1, 2, 3, 4])
    const packet = encodeRelayBinaryPacket(disc, from, to, cipherPayload)
    const parsed = decodeRelayBinaryPacket(packet)
    expect(parsed.discoveryPrefixHex).toBe(disc.slice(0, 32))
    expect(parsed.fromSessionHex).toBe(from)
    expect(parsed.toSessionHex).toBe(to)
    expect(Array.from(parsed.payload)).toEqual([1, 2, 3, 4])
  })
})
