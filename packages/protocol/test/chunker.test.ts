import { describe, expect, it } from 'vitest'
import { ChunkBitmap, chunkRange, computeTotalChunks, formatBytes } from '../src/index'

describe('@relayzero/protocol chunker & resume bitmap', () => {
  it('computes chunk counts and byte ranges accurately', () => {
    const chunkSize = 256 * 1024
    expect(computeTotalChunks(0, chunkSize)).toBe(0)
    expect(computeTotalChunks(1, chunkSize)).toBe(1)
    // Simulate a 2.5 GB file (> 1 GB AlterSend Free cap)
    const twoPointFiveGb = Math.floor(2.5 * 1024 ** 3)
    const total = computeTotalChunks(twoPointFiveGb, chunkSize)
    expect(total).toBe(10240)
    expect(chunkRange(twoPointFiveGb, total - 1, chunkSize).end).toBe(twoPointFiveGb)
  })

  it('tracks completed chunks and serializes/restores resume bitmaps', () => {
    const bitmap = new ChunkBitmap(10)
    expect(bitmap.nextMissing()).toBe(0)
    bitmap.mark(0)
    bitmap.mark(1)
    bitmap.mark(4)
    expect(bitmap.completedCount).toBe(3)
    expect(bitmap.nextMissing()).toBe(2)

    const encoded = bitmap.toBase64()
    const restored = ChunkBitmap.fromBase64(10, encoded)
    expect(restored.completedCount).toBe(3)
    expect(restored.has(0)).toBe(true)
    expect(restored.has(1)).toBe(true)
    expect(restored.has(2)).toBe(false)
    expect(restored.has(4)).toBe(true)
    expect(restored.missingIndices()).toEqual([2, 3, 5, 6, 7, 8, 9])
  })

  it('formats MB and GB downloaded sizes clearly', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB')
    expect(formatBytes(1.25 * 1024 ** 3)).toBe('1.25 GB')
    expect(formatBytes(12.5 * 1024 ** 3)).toBe('12.5 GB')
  })
})
