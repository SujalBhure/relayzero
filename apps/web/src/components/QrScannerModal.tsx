import { useEffect, useRef, useState } from 'react'
import jsQR from 'jsqr'
import { Camera, ImageUp, X } from 'lucide-react'
import { extractJoinCode } from '@relayzero/protocol'

interface QrScannerModalProps {
  open: boolean
  onClose: () => void
  onDetected: (code: string) => void
}

export function QrScannerModal({ open, onClose, onDetected }: QrScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cameraActive, setCameraActive] = useState(false)

  useEffect(() => {
    if (!open) return
    let stopped = false
    let stream: MediaStream | null = null
    let rafId = 0

    const scanFrame = () => {
      if (stopped) return
      const video = videoRef.current
      const canvas = canvasRef.current
      if (video && canvas && video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
          const decoded = jsQR(img.data, img.width, img.height)
          if (decoded?.data) {
            const code = extractJoinCode(decoded.data)
            if (code) {
              stopped = true
              onDetected(decoded.data)
              onClose()
              return
            }
          }
        }
      }
      rafId = requestAnimationFrame(scanFrame)
    }

    if (navigator.mediaDevices?.getUserMedia) {
      navigator.mediaDevices
        .getUserMedia({ video: { facingMode: { ideal: 'environment' } } })
        .then((mediaStream) => {
          if (stopped) {
            mediaStream.getTracks().forEach((t) => t.stop())
            return
          }
          stream = mediaStream
          if (videoRef.current) {
            videoRef.current.srcObject = mediaStream
            void videoRef.current.play().catch(() => {})
          }
          setCameraActive(true)
          setError(null)
          rafId = requestAnimationFrame(scanFrame)
        })
        .catch(() => {
          setCameraActive(false)
          setError('Camera unavailable or permission denied. You can import a QR image instead.')
        })
    } else {
      setError('Camera access is not available in this browser context. Import a QR image below.')
    }

    return () => {
      stopped = true
      cancelAnimationFrame(rafId)
      stream?.getTracks().forEach((t) => t.stop())
      setCameraActive(false)
    }
  }, [open, onClose, onDetected])

  const handleImagePick = async (file: File | undefined) => {
    if (!file) return
    setError(null)
    let bitmap: ImageBitmap | null = null
    try {
      bitmap = await createImageBitmap(file)
      const tryDecodeAt = (maxDim: number | null) => {
        const scale =
          maxDim && Math.max(bitmap!.width, bitmap!.height) > maxDim
            ? maxDim / Math.max(bitmap!.width, bitmap!.height)
            : 1
        const w = Math.max(1, Math.round(bitmap!.width * scale))
        const h = Math.max(1, Math.round(bitmap!.height * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('Canvas unavailable')
        ctx.drawImage(bitmap!, 0, 0, w, h)
        const img = ctx.getImageData(0, 0, w, h)
        return jsQR(img.data, img.width, img.height)
      }

      const decoded = tryDecodeAt(null) ?? tryDecodeAt(1024) ?? tryDecodeAt(512)
      const code = extractJoinCode(decoded?.data)
      if (!code || !decoded?.data) {
        setError('No valid RelayZero QR code found in that image.')
        return
      }
      onDetected(decoded.data)
      onClose()
    } catch {
      setError('Could not read the selected image.')
    } finally {
      bitmap?.close()
    }
  }

  if (!open) return null

  return (
    <div className='fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs'>
      <div className='w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-xl dark:border-slate-800 dark:bg-[#121722]'>
        <div className='flex items-center justify-between'>
          <div className='flex items-center gap-2'>
            <Camera className='h-4 w-4 text-blue-600 dark:text-blue-400' />
            <h2 className='text-base font-semibold'>Scan or import QR code</h2>
          </div>
          <button
            type='button'
            onClick={onClose}
            aria-label='Close QR scanner'
            className='rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'
          >
            <X className='h-4 w-4' />
          </button>
        </div>

        <div className='mt-4 overflow-hidden rounded-xl border border-slate-200 bg-slate-950 dark:border-slate-800'>
          <video
            ref={videoRef}
            muted
            playsInline
            className={`aspect-video w-full object-cover ${cameraActive ? 'block' : 'hidden'}`}
          />
          {!cameraActive && (
            <div className='flex aspect-video items-center justify-center px-4 text-center text-xs text-slate-400'>
              {error ?? 'Starting camera…'}
            </div>
          )}
          <canvas ref={canvasRef} className='hidden' />
        </div>

        {error && cameraActive && (
          <p className='mt-2.5 text-xs text-red-600 dark:text-red-400'>{error}</p>
        )}

        <div className='mt-4 flex items-center justify-between gap-3'>
          <input
            ref={fileInputRef}
            type='file'
            accept='image/*'
            className='hidden'
            onChange={(e) => {
              void handleImagePick(e.target.files?.[0])
              e.target.value = ''
            }}
          />
          <button
            type='button'
            onClick={() => fileInputRef.current?.click()}
            className='inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 active:scale-[0.98] dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'
          >
            <ImageUp className='h-4 w-4' />
            Import QR image
          </button>
          <button
            type='button'
            onClick={onClose}
            className='rounded-lg px-3 py-2 text-xs font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
