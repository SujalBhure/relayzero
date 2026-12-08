import dgram from 'node:dgram'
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

export const LAN_DISCOVERY_UDP_PORT = 48787

export interface RelayServerOptions {
  port?: number
  host?: string
  webDistDir?: string
  enableUdpDiscovery?: boolean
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

const VIRTUAL_IFACE_PATTERN =
  /(vethernet|wsl|hyper-v|virtualbox|vbox|vmware|vmnet|docker|br-|virbr|tun|tap|utun|wg|loopback|isatap|teredo)/i

function scoreLanInterface(name: string, address: string): number {
  if (address.startsWith('169.254.')) return -1000 // Link-local APIPA
  let score = 0
  if (VIRTUAL_IFACE_PATTERN.test(name)) score -= 500
  if (/^(wi-?fi|wlan|en\d|eth\d|ethernet)/i.test(name)) score += 100
  if (/wi-?fi|wlan/i.test(name)) score += 40
  if (address.startsWith('192.168.') && !address.startsWith('192.168.56.')) score += 60
  else if (address.startsWith('10.')) score += 40
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 10
  return score
}

export function listLocalLanIpv4s(): string[] {
  const ifaces = os.networkInterfaces()
  const candidates: Array<{ address: string; score: number }> = []
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        candidates.push({
          address: info.address,
          score: scoreLanInterface(name, info.address)
        })
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score)
  const nonVirtual = candidates.filter((c) => c.score > -200).map((c) => c.address)
  return nonVirtual.length > 0 ? nonVirtual : candidates.map((c) => c.address)
}

function subnetBroadcastAddresses(): string[] {
  const out = new Set<string>(['255.255.255.255'])
  const ifaces = os.networkInterfaces()
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.netmask) {
        const ipParts = info.address.split('.').map(Number)
        const maskParts = info.netmask.split('.').map(Number)
        if (ipParts.length === 4 && maskParts.length === 4) {
          const bcast = ipParts.map((p, i) => (p! | (~maskParts[i]! & 0xff)) >>> 0).join('.')
          out.add(bcast)
        }
      }
    }
  }
  return Array.from(out)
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
  private readonly enableUdpDiscovery: boolean
  private readonly startedAt = Date.now()

  private udpSocket: dgram.Socket | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private readonly socketAlive = new WeakMap<WebSocket, boolean>()
  private boundPort = 8787
  private relayedPackets = 0
  private relayedBytes = 0

  constructor(options: RelayServerOptions = {}) {
    this.webDistDir = options.webDistDir
    this.enableUdpDiscovery = options.enableUdpDiscovery ?? false
    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    this.wss = new WebSocketServer({
      server: this.httpServer,
      perMessageDeflate: false,
      maxPayload: 64 * 1024 * 1024
    })

    this.wss.on('connection', (socket, req) => {
      req.socket?.setNoDelay?.(true)
      this.handleWsConnection(socket)
    })

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.wss.clients) {
        if (this.socketAlive.get(client) === false) {
          this.cleanupSocket(client)
          try {
            client.terminate()
          } catch {
            // ignore
          }
          continue
        }
        this.socketAlive.set(client, false)
        try {
          if (client.readyState === WebSocket.OPEN) {
            client.ping()
          }
        } catch {
          // ignore
        }
      }
    }, 20000)
    this.heartbeatTimer.unref()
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
        if (this.enableUdpDiscovery) {
          this.startUdpResponder()
        }
        resolve({ port: resolvedPort, host })
      })
    })
  }

  private startUdpResponder(): void {
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      sock.on('message', (msg, rinfo) => {
        const text = msg.toString('utf8').trim()
        if (!text.startsWith('RELAYZERO_WHO:')) return
        const discoveryId = text.slice('RELAYZERO_WHO:'.length).toLowerCase()
        const room = this.rooms.get(discoveryId)
        if (!room) return
        const hasSender = Array.from(room.peers.values()).some((p) => p.role === 'sender')
        if (!hasSender) return
        const reply = Buffer.from(`RELAYZERO_HERE:${this.boundPort}:${discoveryId}`, 'utf8')
        sock.send(reply, rinfo.port, rinfo.address)
      })
      sock.on('error', () => {
        // Non-fatal if another instance already holds UDP discovery port
      })
      sock.bind(LAN_DISCOVERY_UDP_PORT, '0.0.0.0', () => {
        try {
          sock.setBroadcast(true)
        } catch {
          // ignore
        }
      })
      this.udpSocket = sock
    } catch {
      // Non-fatal
    }
  }

  private discoverLanSenders(discoveryId: string, timeoutMs = 900): Promise<string[]> {
    return new Promise((resolve) => {
      const found = new Set<string>()
      const cleanId = discoveryId.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(cleanId)) {
        resolve([])
        return
      }

      // Check local rooms too in case sender is on same host
      const localRoom = this.rooms.get(cleanId)
      if (localRoom && Array.from(localRoom.peers.values()).some((p) => p.role === 'sender')) {
        found.add(`ws://127.0.0.1:${this.boundPort}`)
      }

      let probe: dgram.Socket | null = null
      try {
        probe = dgram.createSocket('udp4')
        probe.on('message', (msg, rinfo) => {
          const text = msg.toString('utf8').trim()
          if (!text.startsWith('RELAYZERO_HERE:')) return
          const parts = text.split(':')
          const port = Number(parts[1])
          const respId = (parts[2] ?? '').toLowerCase()
          if (respId === cleanId && Number.isFinite(port) && port > 0) {
            found.add(`ws://${rinfo.address}:${port}`)
          }
        })
        probe.on('error', () => {})
        probe.bind(0, '0.0.0.0', () => {
          try {
            probe?.setBroadcast(true)
            const packet = Buffer.from(`RELAYZERO_WHO:${cleanId}`, 'utf8')
            for (const addr of subnetBroadcastAddresses()) {
              probe?.send(packet, LAN_DISCOVERY_UDP_PORT, addr)
            }
          } catch {
            // ignore broadcast failures
          }
        })
      } catch {
        resolve(Array.from(found))
        return
      }

      setTimeout(() => {
        try {
          probe?.close()
        } catch {
          // ignore
        }
        resolve(Array.from(found))
      }, timeoutMs)
    })
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.udpSocket) {
      try {
        this.udpSocket.close()
      } catch {
        // ignore
      }
      this.udpSocket = null
    }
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

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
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

    if (reqUrl.pathname === '/discover') {
      const discoveryId = reqUrl.searchParams.get('discoveryId') ?? ''
      const wsUrls = await this.discoverLanSenders(discoveryId)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ wsUrls }))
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
    this.socketAlive.set(socket, true)

    socket.on('pong', () => {
      this.socketAlive.set(socket, true)
    })

    socket.on('message', (data, isBinary) => {
      this.socketAlive.set(socket, true)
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

      case 'check-room': {
        const cleanDisc = msg.discoveryId.trim().toLowerCase()
        const room = this.rooms.get(cleanDisc)
        const peers = room ? Array.from(room.peers.values()) : []
        this.sendJson(socket, {
          type: 'room-status',
          discoveryId: cleanDisc,
          hasSender: peers.some((p) => p.role === 'sender'),
          peerCount: peers.length
        })
        return
      }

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
