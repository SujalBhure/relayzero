import { useEffect, useState } from 'react'
import QRCode from 'qrcode'

interface QrCanvasProps {
  value: string
  size?: number
}

export function QrMatrix({ value, size = 192 }: QrCanvasProps) {
  const [dataUrl, setDataUrl] = useState<string>('')

  useEffect(() => {
    let cancelled = false
    if (!value) {
      setDataUrl('')
      return
    }
    QRCode.toDataURL(value, {
      width: size * 2,
      margin: 2,
      color: {
        dark: '#0f172a',
        light: '#ffffff'
      }
    })
      .then((url) => {
        if (!cancelled) setDataUrl(url)
      })
      .catch(() => {
        if (!cancelled) setDataUrl('')
      })
    return () => {
      cancelled = true
    }
  }, [value, size])

  if (!dataUrl) {
    return (
      <div
        style={{ width: size, height: size }}
        className='flex items-center justify-center rounded-xl border border-slate-200 bg-white text-xs text-slate-500 dark:border-slate-700'
      >
        Generating QR…
      </div>
    )
  }

  return (
    <img
      src={dataUrl}
      alt='Join code QR'
      width={size}
      height={size}
      className='rounded-xl border border-slate-200 bg-white p-2 shadow-sm dark:border-slate-700'
    />
  )
}
