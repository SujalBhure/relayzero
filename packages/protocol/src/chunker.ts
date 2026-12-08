export class ChunkBitmap {
  readonly totalChunks: number
  private readonly bits: Uint8Array
  private completed = 0

  constructor(totalChunks: number, initialBits?: Uint8Array) {
    if (!Number.isInteger(totalChunks) || totalChunks < 0) {
      throw new Error(`Invalid totalChunks: ${totalChunks}`)
    }
    this.totalChunks = totalChunks
    const byteLen = Math.ceil(totalChunks / 8)
    this.bits = new Uint8Array(byteLen)

    if (initialBits) {
      this.bits.set(initialBits.subarray(0, byteLen))
      for (let i = 0; i < totalChunks; i++) {
        if (this.has(i)) this.completed++
      }
    }
  }

  has(index: number): boolean {
    if (index < 0 || index >= this.totalChunks) return false
    const byteIdx = index >>> 3
    const mask = 1 << (index & 7)
    return ((this.bits[byteIdx] ?? 0) & mask) !== 0
  }

  mark(index: number): boolean {
    if (index < 0 || index >= this.totalChunks) return false
    if (this.has(index)) return false
    const byteIdx = index >>> 3
    const mask = 1 << (index & 7)
    this.bits[byteIdx] = (this.bits[byteIdx] ?? 0) | mask
    this.completed++
    return true
  }

  get completedCount(): number {
    return this.completed
  }

  get isComplete(): boolean {
    return this.completed === this.totalChunks
  }

  nextMissing(from = 0): number {
    const start = Math.max(0, from)
    for (let i = start; i < this.totalChunks; i++) {
      if (!this.has(i)) return i
    }
    return -1
  }

  missingIndices(from = 0): number[] {
    const out: number[] = []
    for (let i = Math.max(0, from); i < this.totalChunks; i++) {
      if (!this.has(i)) out.push(i)
    }
    return out
  }

  toBytes(): Uint8Array {
    return this.bits.slice()
  }

  toBase64(): string {
    let binary = ''
    for (let i = 0; i < this.bits.length; i++) {
      binary += String.fromCharCode(this.bits[i]!)
    }
    return btoa(binary)
  }

  static fromBase64(totalChunks: number, base64: string): ChunkBitmap {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new ChunkBitmap(totalChunks, bytes)
  }
}

export function computeTotalChunks(fileSize: number, chunkSize: number): number {
  if (fileSize <= 0) return 0
  return Math.ceil(fileSize / chunkSize)
}

export function chunkRange(
  fileSize: number,
  chunkIndex: number,
  chunkSize: number
): { start: number; end: number; length: number } {
  const start = chunkIndex * chunkSize
  const end = Math.min(fileSize, start + chunkSize)
  return { start, end, length: Math.max(0, end - start) }
}
