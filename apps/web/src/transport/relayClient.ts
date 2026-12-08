import {
  decodeRelayBinaryPacket,
  RELAY_LANE_COUNT,
  type SignalingClientMessage,
  type SignalingServerMessage
} from '@relayzero/protocol'

export async function copyTextSafely(text: string): Promise<boolean> {
  if (!text) return false
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fallback below for non-HTTPS LAN origins
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      ta.setSelectionRange(0, text.length)
      const ok = document.execCommand('copy')
      ta.remove()
      return ok
    } catch {
      return false
    }
  }
  return false
}

export function resolveDefaultRelayUrl(): string {
  if (typeof window === 'undefined') return 'ws://127.0.0.1:8787'
  const { protocol, host, port } = window.location
  if (protocol === 'file:' || port === '5173') {
    return 'ws://127.0.0.1:8787'
  }
  const wsProto = protocol === 'https:' ? 'wss:' : 'ws:'
  return `${wsProto}//${host}`
}

export function normalizeRelayWsUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let withProto = trimmed
  if (!/^wss?:\/\//i.test(withProto) && !/^https?:\/\//i.test(withProto)) {
    const isLocal = /^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.)/.test(withProto)
    withProto = `${isLocal ? 'ws' : 'wss'}://${withProto}`
  }
  try {
    const u = new URL(withProto)
    if (u.protocol === 'http:') u.protocol = 'ws:'
    if (u.protocol === 'https:') u.protocol = 'wss:'
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null
    return u.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export interface RelayProbeResult {
  ok: boolean
  ms?: number
  unlimited?: boolean
  maxLanes?: number
  error?: string
}

export async function fetchServerLanUrls(wsUrl: string): Promise<string[]> {
  try {
    const normalized = normalizeRelayWsUrl(wsUrl)
    if (!normalized) return []
    const httpUrl = normalized.replace(/^ws/i, 'http')
    const res = await fetch(`${httpUrl}/info.json`, { signal: AbortSignal.timeout(2500) })
    if (!res.ok) return []
    const data = (await res.json()) as { lanHttpUrls?: string[] }
    return Array.isArray(data.lanHttpUrls) ? data.lanHttpUrls : []
  } catch {
    return []
  }
}

export async function discoverLanSenders(
  localWsUrl: string,
  discoveryId: string
): Promise<string[]> {
  try {
    const normalized = normalizeRelayWsUrl(localWsUrl)
    if (!normalized) return []
    const httpUrl = normalized.replace(/^ws/i, 'http')
    const res = await fetch(
      `${httpUrl}/discover?discoveryId=${encodeURIComponent(discoveryId)}`,
      { signal: AbortSignal.timeout(2000) }
    )
    if (!res.ok) return []
    const data = (await res.json()) as { wsUrls?: string[] }
    return Array.isArray(data.wsUrls) ? data.wsUrls : []
  } catch {
    return []
  }
}

export async function probeRelayServer(wsUrl: string): Promise<RelayProbeResult> {
  const normalized = normalizeRelayWsUrl(wsUrl)
  if (!normalized) return { ok: false, error: 'Invalid relay URL' }

  let unlimited: boolean | undefined
  let maxLanes: number | undefined
  try {
    const httpUrl = normalized.replace(/^ws/i, 'http')
    const res = await fetch(`${httpUrl}/limits.json`, { signal: AbortSignal.timeout(3500) })
    if (res.ok) {
      const json = (await res.json()) as {
        unlimited?: boolean
        maxTransferBytes?: number | null
        maxLanes?: number
      }
      unlimited = json.unlimited === true || json.maxTransferBytes === null
      maxLanes = json.maxLanes
    }
  } catch {
    // limits endpoint optional for custom relays
  }

  return new Promise<RelayProbeResult>((resolve) => {
    const started = performance.now()
    let settled = false
    const ws = new WebSocket(normalized)
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      ws.close()
      resolve({ ok: false, error: 'Connection timed out' })
    }, 4500)

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
    }

    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return
      try {
        const msg = JSON.parse(ev.data) as SignalingServerMessage
        if (msg.type === 'pong' && !settled) {
          settled = true
          clearTimeout(timer)
          ws.close()
          resolve({
            ok: true,
            ms: Math.max(1, Math.round(performance.now() - started)),
            unlimited,
            maxLanes
          })
        }
      } catch {
        // ignore
      }
    }

    ws.onerror = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, error: 'Could not reach relay server' })
    }
  })
}

export interface BinaryRelayInbound {
  discoveryPrefixHex: string
  fromSessionHex: string
  toSessionHex: string
  payload: Uint8Array
}

/**
 * Unthrottled background timer helper using a dedicated Web Worker when running in a browser,
 * preventing Chrome/Edge from throttling backpressure yields to 1,000 ms in background tabs.
 */
class UnthrottledSleeper {
  private worker: Worker | null = null
  private seq = 1
  private pending = new Map<number, () => void>()

  constructor() {
    if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        const code = `self.onmessage=(e)=>{setTimeout(()=>self.postMessage(e.data.id),e.data.ms);};`
        const blob = new Blob([code], { type: 'application/javascript' })
        const url = URL.createObjectURL(blob)
        this.worker = new Worker(url)
        this.worker.onmessage = (ev) => {
          const id = ev.data as number
          const resolve = this.pending.get(id)
          if (resolve) {
            this.pending.delete(id)
            resolve()
          }
        }
      } catch {
        this.worker = null
      }
    }
  }

  sleep(ms: number): Promise<void> {
    if (!this.worker) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    }
    return new Promise((resolve) => {
      const id = this.seq++
      this.pending.set(id, resolve)
      this.worker!.postMessage({ id, ms })
    })
  }
}

export const backgroundSleeper = new UnthrottledSleeper()

export class RelaySocketClient {
  private url: string
  private ws: WebSocket | null = null
  private dataLanes: WebSocket[] = []
  private laneRr = 0
  private connectPromise: Promise<void> | null = null
  private closedManually = false
  private readonly jsonListeners = new Set<(msg: SignalingServerMessage) => void>()
  private readonly binaryListeners = new Set<(pkt: BinaryRelayInbound) => void>()
  private readonly openListeners = new Set<() => void>()
  private readonly closeListeners = new Set<() => void>()

  constructor(url: string) {
    this.url = url
  }

  getUrl(): string {
    return this.url
  }

  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  bufferedAmount(): number {
    if (this.dataLanes.length > 0) {
      let min = Infinity
      for (const lane of this.dataLanes) {
        if (lane.readyState === WebSocket.OPEN && lane.bufferedAmount < min) {
          min = lane.bufferedAmount
        }
      }
      if (min !== Infinity) return min
    }
    return this.ws?.bufferedAmount ?? 0
  }

  setUrl(nextUrl: string): void {
    if (nextUrl === this.url) return
    this.url = nextUrl
    this.disconnect()
  }

  onJson(fn: (msg: SignalingServerMessage) => void): () => void {
    this.jsonListeners.add(fn)
    return () => this.jsonListeners.delete(fn)
  }

  onBinary(fn: (pkt: BinaryRelayInbound) => void): () => void {
    this.binaryListeners.add(fn)
    return () => this.binaryListeners.delete(fn)
  }

  onOpen(fn: () => void): () => void {
    this.openListeners.add(fn)
    return () => this.openListeners.delete(fn)
  }

  onClose(fn: () => void): () => void {
    this.closeListeners.add(fn)
    return () => this.closeListeners.delete(fn)
  }

  private dispatchIncomingBinary(data: unknown): void {
    const handleBuffer = (ab: ArrayBuffer) => {
      try {
        const pkt = decodeRelayBinaryPacket(new Uint8Array(ab))
        for (const fn of this.binaryListeners) fn(pkt)
      } catch {
        // ignore malformed binary packet
      }
    }

    if (data instanceof ArrayBuffer) {
      handleBuffer(data)
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      void data.arrayBuffer().then(handleBuffer)
    }
  }

  async ensureConnected(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return
    if (this.connectPromise) return this.connectPromise

    this.closedManually = false
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url)
      ws.binaryType = 'arraybuffer'
      this.ws = ws

      const timeout = setTimeout(() => {
        ws.close()
        this.connectPromise = null
        reject(new Error(`Timed out connecting to relay ${this.url}`))
      }, 8000)

      ws.onopen = () => {
        clearTimeout(timeout)
        this.connectPromise = null
        for (const fn of this.openListeners) fn()
        resolve()
      }

      ws.onerror = () => {
        clearTimeout(timeout)
        if (this.connectPromise) {
          this.connectPromise = null
          reject(new Error(`Failed to connect to relay ${this.url}`))
        }
      }

      ws.onclose = () => {
        clearTimeout(timeout)
        if (this.ws === ws) this.ws = null
        this.connectPromise = null
        for (const fn of this.closeListeners) fn()
      }

      ws.onmessage = (event) => {
        if (typeof event.data === 'string') {
          try {
            const msg = JSON.parse(event.data) as SignalingServerMessage
            for (const fn of this.jsonListeners) fn(msg)
          } catch {
            // ignore malformed JSON
          }
          return
        }
        this.dispatchIncomingBinary(event.data)
      }
    })

    return this.connectPromise
  }

  async openDataLanes(
    discoveryId: string,
    sessionId: string,
    count = RELAY_LANE_COUNT
  ): Promise<void> {
    this.closeDataLanes()
    const lanes: WebSocket[] = []
    const promises = Array.from({ length: count }, (_, laneIndex) => {
      return new Promise<void>((resolve) => {
        try {
          const lane = new WebSocket(this.url)
          lane.binaryType = 'arraybuffer'
          const timer = setTimeout(() => {
            try {
              lane.close()
            } catch {
              // ignore
            }
            resolve()
          }, 4000)

          lane.onopen = () => {
            clearTimeout(timer)
            lane.send(
              JSON.stringify({
                type: 'join-data-lane',
                discoveryId,
                sessionId,
                laneIndex
              } satisfies SignalingClientMessage)
            )
            lanes.push(lane)
            resolve()
          }
          lane.onmessage = (ev) => {
            if (typeof ev.data !== 'string') {
              this.dispatchIncomingBinary(ev.data)
            }
          }
          lane.onerror = () => {
            clearTimeout(timer)
            resolve()
          }
          lane.onclose = () => {
            this.dataLanes = this.dataLanes.filter((l) => l !== lane)
          }
        } catch {
          resolve()
        }
      })
    })

    await Promise.all(promises)
    this.dataLanes = lanes
  }

  closeDataLanes(): void {
    for (const lane of this.dataLanes) {
      try {
        lane.close()
      } catch {
        // ignore
      }
    }
    this.dataLanes = []
  }

  sendJson(msg: SignalingClientMessage): void {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('Relay socket is not connected')
    }
    this.ws.send(JSON.stringify(msg))
  }

  sendPrimaryBinary(packet: Uint8Array): void {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('Relay socket is not connected')
    }
    this.ws.send(packet)
  }

  sendBinary(packet: Uint8Array): void {
    const openLanes = this.dataLanes.filter((ws) => ws.readyState === WebSocket.OPEN)
    if (openLanes.length > 0) {
      let best = openLanes[this.laneRr % openLanes.length]!
      this.laneRr = (this.laneRr + 1) >>> 0
      for (const lane of openLanes) {
        if (lane.bufferedAmount < best.bufferedAmount) {
          best = lane
        }
      }
      try {
        best.send(packet)
        return
      } catch {
        // Fall through to primary WebSocket if lane closed mid-send
      }
    }

    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error('Relay socket is not connected')
    }
    this.ws.send(packet)
  }

  disconnect(): void {
    this.closedManually = true
    this.connectPromise = null
    this.closeDataLanes()
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // ignore
      }
      this.ws = null
    }
  }

  wasManuallyClosed(): boolean {
    return this.closedManually
  }
}
