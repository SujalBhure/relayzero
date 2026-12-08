import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import {
  decodeRelayBinaryPacket,
  type PeerRole,
  type SignalingClientMessage,
  type SignalingServerMessage
} from '@relayzero/protocol'

export interface RelayServerOptions {
  port?: number
  host?: string
  webDistDir?: string
}

export interface RelayStats {
  activeRooms: number
  activeConnections: number
  registeredDevices: number
  relayedPackets: number
  relayedBytes: number
}

interface RoomPeer {
  sessionId: string
  sessionPrefixHex: string
  role: PeerRole
  socket: WebSocket
  dataLanes: WebSocket[]
  rrCursor: number
}

interface RoomEntry {
  discoveryId: string
  prefixHex: string
  peers: Map<string, RoomPeer>
}

interface ConnectedDevice {
  devicePubKeyHex: string
  deviceName: string
  platform: string
  socket: WebSocket
  watchedKeys: Set<string>
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}

export function listLocalLanIpv4s(): string[] {
  const ifaces = os.networkInterfaces()
  const ips: string[] = []
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        ips.push(info.address)
      }
    }
  }
  return ips
}

export class RelayZeroServer {
  private readonly httpServer: http.Server
  private readonly wss: WebSocketServer
  private readonly rooms = new Map<string, RoomEntry>()
  private readonly roomsByPrefix = new Map<string, RoomEntry>()
  private readonly socketRooms = new Map<WebSocket, Set<{ discoveryId: string; sessionId: string }>>()
  private readonly dataLaneOwners = new Map<WebSocket, { discoveryId: string; sessionId: string }>()
  private readonly devices = new Map<string, ConnectedDevice>()
  private readonly socketDevices = new Map<WebSocket, string>()
  private readonly webDistDir?: string
  private readonly startedAt = Date.now()

  private boundPort = 8787
  private relayedPackets = 0
  private relayedBytes = 0

  constructor(options: RelayServerOptions = {}) {
    this.webDistDir = options.webDistDir
    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res))
    this.wss = new WebSocketServer({
      server: this.httpServer,
      perMessageDeflate: false, // Zero compression overhead for 1 Gbps+ encrypted binary frames
      maxPayload: 64 * 1024 * 1024
    })

    this.wss.on('connection', (socket, req) => {
      // Disable Nagle's algorithm for minimal latency at high speed
      req.socket?.setNoDelay?.(true)
      this.handleWsConnection(socket)
    })
  }

  getStats(): RelayStats {
    return {
      activeRooms: this.rooms.size,
      activeConnections: this.wss.clients.size,
      registeredDevices: this.devices.size,
      relayedPackets: this.relayedPackets,
      relayedBytes: this.relayedBytes
    }
  }

  listen(port = 8787, host = '0.0.0.0'): Promise<{ port: number; host: string }> {
    return new Promise((resolve, reject) => {
      this.httpServer.once('error', reject)
      this.httpServer.listen(port, host, () => {
        this.httpServer.off('error', reject)
        const addr = this.httpServer.address()
        const resolvedPort = typeof addr === 'object' && addr ? addr.port : port
        this.boundPort = resolvedPort
        resolve({ port: resolvedPort, host })
      })
    })
  }

  async close(): Promise<void> {
    for (const client of this.wss.clients) {
      try {
        client.close()
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve())
    })
    await new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve())
    })
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const reqUrl = new URL(req.url ?? '/', 'http://localhost')

    if (reqUrl.pathname === '/health') {
      const stats = this.getStats()
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          ok: true,
          service: 'relayzero-relay',
          uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
          ...stats
        })
      )
      return
    }

    if (reqUrl.pathname === '/limits.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          maxTransferBytes: null,
          maxWebLinkBytes: null,
          throttleBytesPerSec: null,
          maxLanes: 4,
          unlimited: true,
          proFeaturesFree: true
        })
      )
      return
    }

    if (reqUrl.pathname === '/info.json') {
      const lanIps = listLocalLanIpv4s()
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          port: this.boundPort,
          lanIps,
          lanHttpUrls: lanIps.map((ip) => `http://${ip}:${this.boundPort}`),
          lanWsUrls: lanIps.map((ip) => `ws://${ip}:${this.boundPort}`)
        })
      )
      return
    }

    if (this.webDistDir && fs.existsSync(this.webDistDir)) {
      const safeRelPath = path.normalize(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname)
      const resolvedRoot = path.resolve(this.webDistDir)
      let target = path.resolve(resolvedRoot, `.${safeRelPath}`)

      if (!target.startsWith(resolvedRoot) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        target = path.join(resolvedRoot, 'index.html')
      }

      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        const ext = path.extname(target).toLowerCase()
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream'
        })
        fs.createReadStream(target).pipe(res)
        return
      }
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('RelayZero Blind E2E Relay & Signaling Server (Unlimited / 1 Gbps+ Ready)\n')
  }

  private handleWsConnection(socket: WebSocket): void {
    this.socketRooms.set(socket, new Set())

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        this.handleBinaryFrame(socket, data)
        return
      }
      this.handleJsonMessage(socket, data)
    })

    socket.on('close', () => this.cleanupSocket(socket))
    socket.on('error', () => this.cleanupSocket(socket))
  }

  private sendJson(socket: WebSocket, msg: SignalingServerMessage): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(msg))
    }
  }

  private handleBinaryFrame(senderSocket: WebSocket, raw: RawData): void {
    const buf = Array.isArray(raw)
      ? Buffer.concat(raw)
      : raw instanceof ArrayBuffer
        ? Buffer.from(raw)
        : Buffer.from(raw)

    try {
      const { discoveryPrefixHex, fromSessionHex, toSessionHex } = decodeRelayBinaryPacket(buf)
      const room = this.roomsByPrefix.get(discoveryPrefixHex)
      if (!room) return

      const senderPeer = this.findPeerByPrefix(room, fromSessionHex)
      if (!senderPeer) return
      const isAuthorizedSenderSocket =
        senderPeer.socket === senderSocket || senderPeer.dataLanes.includes(senderSocket)
      if (!isAuthorizedSenderSocket) return

      const targetPeer = this.findPeerByPrefix(room, toSessionHex)
      if (!targetPeer) return

      const outSocket = this.pickTargetSocket(targetPeer)
      if (!outSocket) return

      // Zero rate throttle, zero byte cap — pure multi-lane blind encrypted forwarding
      this.relayedPackets += 1
      this.relayedBytes += buf.byteLength
      outSocket.send(buf, { binary: true })
    } catch {
      // Drop malformed binary packets silently
    }
  }

  private pickTargetSocket(target: RoomPeer): WebSocket | null {
    const lanes = target.dataLanes.filter((ws) => ws.readyState === WebSocket.OPEN)
    if (lanes.length > 0) {
      let best = lanes[target.rrCursor % lanes.length]!
      target.rrCursor = (target.rrCursor + 1) >>> 0
      for (const lane of lanes) {
        if (lane.bufferedAmount < best.bufferedAmount) {
          best = lane
        }
      }
      return best
    }
    return target.socket.readyState === WebSocket.OPEN ? target.socket : null
  }

  private findPeerByPrefix(room: RoomEntry, sessionPrefixHex: string): RoomPeer | undefined {
    const exact = room.peers.get(sessionPrefixHex)
    if (exact) return exact
    for (const peer of room.peers.values()) {
      if (peer.sessionPrefixHex === sessionPrefixHex) return peer
    }
    return undefined
  }

  private handleJsonMessage(socket: WebSocket, raw: RawData): void {
    let msg: SignalingClientMessage
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      msg = JSON.parse(text) as SignalingClientMessage
    } catch {
      this.sendJson(socket, { type: 'error', message: 'Invalid JSON frame' })
      return
    }

    switch (msg.type) {
      case 'ping':
        this.sendJson(socket, { type: 'pong', ts: msg.ts })
        return

      case 'join-room':
        this.joinRoom(socket, msg.discoveryId, msg.sessionId, msg.role)
        return

      case 'join-data-lane':
        this.joinDataLane(socket, msg.discoveryId, msg.sessionId)
        return

      case 'leave-room':
        this.leaveRoom(socket, msg.discoveryId, msg.sessionId)
        return

      case 'relay-signal': {
        const room = this.rooms.get(msg.discoveryId)
        if (!room) return
        const fromPeer = room.peers.get(msg.fromSessionId)
        if (!fromPeer || fromPeer.socket !== socket) return
        const target = room.peers.get(msg.toSessionId)
        if (!target) return
        this.sendJson(target.socket, {
          type: 'relay-signal',
          discoveryId: msg.discoveryId,
          fromSessionId: msg.fromSessionId,
          payload: msg.payload
        })
        return
      }

      case 'register-device':
        this.registerDevice(socket, msg.devicePubKeyHex, msg.deviceName, msg.platform)
        return

      case 'watch-devices': {
        const key = this.socketDevices.get(socket)
        if (!key) return
        const dev = this.devices.get(key)
        if (!dev) return
        dev.watchedKeys = new Set(msg.devicePubKeys)
        this.pushPresence(dev)
        return
      }

      case 'send-invite': {
        const senderKey = this.socketDevices.get(socket)
        if (!senderKey || senderKey !== msg.fromDevicePubKeyHex) return
        const targetDevice = this.devices.get(msg.toDevicePubKeyHex)
        if (!targetDevice) return
        this.sendJson(targetDevice.socket, {
          type: 'device-invite',
          fromDevicePubKeyHex: msg.fromDevicePubKeyHex,
          fromDeviceName: msg.fromDeviceName,
          fromPlatform: msg.fromPlatform,
          joinCode: msg.joinCode,
          fileCount: msg.fileCount,
          textCount: msg.textCount,
          totalBytes: msg.totalBytes
        })
        return
      }
    }
  }

  private joinRoom(
    socket: WebSocket,
    discoveryId: string,
    sessionId: string,
    role: PeerRole
  ): void {
    const cleanDisc = discoveryId.trim().toLowerCase()
    const cleanSession = sessionId.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(cleanDisc) || !/^[0-9a-f]{32}$/.test(cleanSession)) {
      this.sendJson(socket, { type: 'error', message: 'Invalid discoveryId or sessionId' })
      return
    }

    const prefixHex = cleanDisc.slice(0, 32)
    let room = this.rooms.get(cleanDisc)
    if (!room) {
      room = { discoveryId: cleanDisc, prefixHex, peers: new Map() }
      this.rooms.set(cleanDisc, room)
      this.roomsByPrefix.set(prefixHex, room)
    }

    const existingPeers = Array.from(room.peers.values()).map((p) => ({
      sessionId: p.sessionId,
      role: p.role
    }))

    const peer: RoomPeer = {
      sessionId: cleanSession,
      sessionPrefixHex: cleanSession.slice(0, 32),
      role,
      socket,
      dataLanes: [],
      rrCursor: 0
    }
    room.peers.set(cleanSession, peer)
    this.socketRooms.get(socket)?.add({ discoveryId: cleanDisc, sessionId: cleanSession })

    this.sendJson(socket, {
      type: 'room-peers',
      discoveryId: cleanDisc,
      peers: existingPeers
    })

    for (const other of room.peers.values()) {
      if (other.sessionId !== cleanSession) {
        this.sendJson(other.socket, {
          type: 'peer-joined',
          discoveryId: cleanDisc,
          sessionId: cleanSession,
          role
        })
      }
    }
  }

  private joinDataLane(socket: WebSocket, discoveryId: string, sessionId: string): void {
    const cleanDisc = discoveryId.trim().toLowerCase()
    const cleanSession = sessionId.trim().toLowerCase()
    const room = this.rooms.get(cleanDisc)
    if (!room) return
    const peer = room.peers.get(cleanSession)
    if (!peer) return
    if (!peer.dataLanes.includes(socket)) {
      peer.dataLanes.push(socket)
      this.dataLaneOwners.set(socket, { discoveryId: cleanDisc, sessionId: cleanSession })
    }
  }

  private leaveRoom(socket: WebSocket, discoveryId: string, sessionId: string): void {
    const room = this.rooms.get(discoveryId)
    if (!room) return
    const peer = room.peers.get(sessionId)
    if (!peer || peer.socket !== socket) return

    for (const lane of peer.dataLanes) {
      this.dataLaneOwners.delete(lane)
      try {
        lane.close()
      } catch {
        // ignore
      }
    }

    room.peers.delete(sessionId)
    for (const other of room.peers.values()) {
      this.sendJson(other.socket, {
        type: 'peer-left',
        discoveryId,
        sessionId
      })
    }

    if (room.peers.size === 0) {
      this.rooms.delete(discoveryId)
      this.roomsByPrefix.delete(room.prefixHex)
    }
  }

  private registerDevice(
    socket: WebSocket,
    devicePubKeyHex: string,
    deviceName: string,
    platform: string
  ): void {
    const cleanKey = devicePubKeyHex.trim().toLowerCase()
    if (cleanKey.length < 32) return

    const existing = this.devices.get(cleanKey)
    const watchedKeys = existing?.watchedKeys ?? new Set<string>()

    this.devices.set(cleanKey, {
      devicePubKeyHex: cleanKey,
      deviceName,
      platform,
      socket,
      watchedKeys
    })
    this.socketDevices.set(socket, cleanKey)
    this.broadcastPresenceUpdate()
  }

  private pushPresence(device: ConnectedDevice): void {
    const online = Array.from(device.watchedKeys).filter((k) => this.devices.has(k))
    this.sendJson(device.socket, { type: 'device-presence', online })
  }

  private broadcastPresenceUpdate(): void {
    for (const device of this.devices.values()) {
      if (device.watchedKeys.size > 0) {
        this.pushPresence(device)
      }
    }
  }

  private cleanupSocket(socket: WebSocket): void {
    const laneOwner = this.dataLaneOwners.get(socket)
    if (laneOwner) {
      this.dataLaneOwners.delete(socket)
      const room = this.rooms.get(laneOwner.discoveryId)
      const peer = room?.peers.get(laneOwner.sessionId)
      if (peer) {
        peer.dataLanes = peer.dataLanes.filter((ws) => ws !== socket)
      }
    }

    const memberships = this.socketRooms.get(socket)
    if (memberships) {
      for (const entry of memberships) {
        this.leaveRoom(socket, entry.discoveryId, entry.sessionId)
      }
      this.socketRooms.delete(socket)
    }

    const deviceKey = this.socketDevices.get(socket)
    if (deviceKey) {
      this.socketDevices.delete(socket)
      const current = this.devices.get(deviceKey)
      if (current?.socket === socket) {
        this.devices.delete(deviceKey)
        this.broadcastPresenceUpdate()
      }
    }
  }
}
