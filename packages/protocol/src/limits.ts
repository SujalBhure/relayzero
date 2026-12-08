/**
 * RelayZero lifts every commercial cap present in AlterSend Free:
 * - No 1 GB app-to-app relay byte limit
 * - No 1 GB web share link limit
 * - No 1 MB/s client relay speed throttle
 */
export const RELAY_MAX_BYTES: number | null = null
export const WEB_LINK_MAX_BYTES: number | null = null
export const RELAY_THROTTLE_BYTES_PER_SEC: number | null = null

export const CHUNK_SIZE_BYTES = 1024 * 1024 // 1 MiB chunks for up to 1 Gbps+ throughput
export const MAX_IN_FLIGHT_CHUNKS = 16 // 16 MiB continuous sliding window
export const RELAY_LANE_COUNT = 4 // Parallel binary relay lanes to saturate 1 Gbps links
export const WEBRTC_MAX_SLICE_BYTES = 64 * 1024 // Safe SCTP fragment size across all browsers
export const DIRECT_CONNECT_TIMEOUT_MS = 4500

export interface TierComparisonSpec {
  id: string
  altersendFree: string
  altersendPro: string
  relayZero: string
}

export const FEATURE_PARITY_TABLE: TierComparisonSpec[] = [
  {
    id: 'direct-p2p',
    altersendFree: 'Unlimited',
    altersendPro: 'Unlimited',
    relayZero: 'Unlimited (Direct WebRTC & LAN up to 1 Gbps+)'
  },
  {
    id: 'relay-app-cap',
    altersendFree: '1 GB cap',
    altersendPro: 'Unlimited ($6.99/mo)',
    relayZero: 'Unlimited (Free)'
  },
  {
    id: 'web-link-cap',
    altersendFree: '1 GB cap',
    altersendPro: 'Unlimited ($6.99/mo)',
    relayZero: 'Unlimited (Free)'
  },
  {
    id: 'relay-speed',
    altersendFree: 'Throttled (1 MB/s)',
    altersendPro: 'Full speed + priority relays',
    relayZero: 'Unthrottled multi-lane up to 1 Gbps+ (Free)'
  },
  {
    id: 'background-mode',
    altersendFree: 'Foreground / Tray',
    altersendPro: 'Foreground / Tray',
    relayZero: 'Full-speed Background Worker + WakeLock + Android Service'
  },
  {
    id: 'web-sender',
    altersendFree: 'Receive only',
    altersendPro: 'Receive only',
    relayZero: 'Full Send & Receive in browser'
  }
]

export function exceedsWebLinkLimit(_totalSize: number): boolean {
  return false
}

export function exceedsRelayLimit(_totalSize: number): boolean {
  return false
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  const decimals = unit >= 3 && value < 10 ? 2 : value >= 100 || unit === 0 ? 0 : 1
  return `${value.toFixed(decimals)} ${units[unit]}`
}

export function formatRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s'
  const mbps = (bytesPerSec * 8) / 1_000_000
  if (mbps >= 1000) {
    return `${formatBytes(bytesPerSec)}/s (${(mbps / 1000).toFixed(2)} Gbps)`
  }
  if (mbps >= 10) {
    return `${formatBytes(bytesPerSec)}/s (${mbps.toFixed(0)} Mbps)`
  }
  return `${formatBytes(bytesPerSec)}/s`
}

export function formatEta(remainingBytes: number, bytesPerSec: number): string {
  if (!Number.isFinite(remainingBytes) || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return '—'
  }
  const seconds = Math.ceil(remainingBytes / bytesPerSec)
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  if (mins < 60) return `${mins}m ${secs}s`
  const hours = Math.floor(mins / 60)
  return `${hours}h ${mins % 60}m`
}
