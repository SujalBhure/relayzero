import { useState } from 'react'
import { Edit2, MonitorSmartphone, Trash2, Check, X } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'

export function DevicesView() {
  const {
    deviceName,
    platform,
    devicePubKeyHex,
    pairedDevices,
    setDeviceName,
    toggleDeviceAutoAccept,
    renamePairedDevice,
    removePairedDevice
  } = useAppStore()

  const [editingSelf, setEditingSelf] = useState(false)
  const [selfDraft, setSelfDraft] = useState(deviceName)
  const [editingPeerKey, setEditingPeerKey] = useState<string | null>(null)
  const [peerDraft, setPeerDraft] = useState('')

  return (
    <div className='space-y-5'>
      <div>
        <h1 className='text-xl font-semibold tracking-tight'>Paired devices</h1>
        <p className='mt-0.5 text-sm text-slate-500 dark:text-slate-400'>
          Pair devices you trust during any transfer to send instant invites without typing join codes.
        </p>
      </div>

      {/* This device */}
      <div className='rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#121722]'>
        <div className='flex flex-wrap items-center justify-between gap-3'>
          <div className='flex items-center gap-3'>
            <div className='flex h-10 w-10 items-center justify-center rounded-lg bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'>
              <MonitorSmartphone className='h-5 w-5' />
            </div>
            <div>
              {editingSelf ? (
                <div className='flex items-center gap-2'>
                  <input
                    value={selfDraft}
                    onChange={(e) => setSelfDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        setDeviceName(selfDraft)
                        setEditingSelf(false)
                      }
                    }}
                    className='rounded-md border border-slate-300 bg-white px-2.5 py-1 text-sm dark:border-slate-600 dark:bg-[#0b0e14]'
                  />
                  <button
                    type='button'
                    onClick={() => {
                      setDeviceName(selfDraft)
                      setEditingSelf(false)
                    }}
                    className='rounded-md p-1 text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                  >
                    <Check className='h-4 w-4' />
                  </button>
                  <button
                    type='button'
                    onClick={() => {
                      setSelfDraft(deviceName)
                      setEditingSelf(false)
                    }}
                    className='rounded-md p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'
                  >
                    <X className='h-4 w-4' />
                  </button>
                </div>
              ) : (
                <div className='flex items-center gap-2'>
                  <span className='text-sm font-semibold'>{deviceName}</span>
                  <span className='rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300'>
                    This device
                  </span>
                </div>
              )}
              <p className='mt-0.5 font-mono text-xs text-slate-500 dark:text-slate-400'>
                {platform} · Key {devicePubKeyHex ? `${devicePubKeyHex.slice(0, 16)}…` : 'initializing'}
              </p>
            </div>
          </div>

          {!editingSelf && (
            <button
              type='button'
              onClick={() => {
                setSelfDraft(deviceName)
                setEditingSelf(true)
              }}
              className='inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'
            >
              <Edit2 className='h-3.5 w-3.5' />
              Rename
            </button>
          )}
        </div>
      </div>

      {/* Paired devices list */}
      <div className='rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#121722]'>
        <div className='border-b border-slate-100 px-5 py-3.5 dark:border-slate-800'>
          <h2 className='text-sm font-semibold'>Trusted devices ({pairedDevices.length})</h2>
        </div>

        {pairedDevices.length === 0 ? (
          <div className='p-6 text-center text-sm text-slate-500 dark:text-slate-400'>
            No paired devices yet. Start a Send or Receive session and click <strong>Pair</strong> on the connected peer.
          </div>
        ) : (
          <ul className='divide-y divide-slate-100 dark:divide-slate-800'>
            {pairedDevices.map((dev) => (
              <li key={dev.devicePubKeyHex} className='flex flex-wrap items-center justify-between gap-4 px-5 py-4'>
                <div className='min-w-0 flex-1'>
                  {editingPeerKey === dev.devicePubKeyHex ? (
                    <div className='flex items-center gap-2'>
                      <input
                        value={peerDraft}
                        onChange={(e) => setPeerDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            renamePairedDevice(dev.devicePubKeyHex, peerDraft)
                            setEditingPeerKey(null)
                          }
                        }}
                        className='rounded-md border border-slate-300 bg-white px-2.5 py-1 text-sm dark:border-slate-600 dark:bg-[#0b0e14]'
                      />
                      <button
                        type='button'
                        onClick={() => {
                          renamePairedDevice(dev.devicePubKeyHex, peerDraft)
                          setEditingPeerKey(null)
                        }}
                        className='rounded-md p-1 text-emerald-600 hover:bg-emerald-50'
                      >
                        <Check className='h-4 w-4' />
                      </button>
                      <button
                        type='button'
                        onClick={() => setEditingPeerKey(null)}
                        className='rounded-md p-1 text-slate-500 hover:bg-slate-100'
                      >
                        <X className='h-4 w-4' />
                      </button>
                    </div>
                  ) : (
                    <div className='flex items-center gap-2'>
                      <span
                        className={`h-2 w-2 rounded-full ${
                          dev.online ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-600'
                        }`}
                      />
                      <span className='truncate text-sm font-medium'>{dev.deviceName}</span>
                      <span className='text-xs text-slate-500 dark:text-slate-400'>
                        {dev.online ? 'Online' : 'Offline'}
                      </span>
                    </div>
                  )}
                  <p className='mt-0.5 font-mono text-xs text-slate-500 dark:text-slate-400'>
                    {dev.platform} · {dev.devicePubKeyHex.slice(0, 16)}…
                  </p>
                </div>

                <div className='flex items-center gap-3'>
                  <label className='flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300'>
                    <input
                      type='checkbox'
                      checked={dev.autoAccept}
                      onChange={() => toggleDeviceAutoAccept(dev.devicePubKeyHex)}
                      className='h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500'
                    />
                    Auto-accept invites
                  </label>
                  <button
                    type='button'
                    aria-label={`Rename ${dev.deviceName}`}
                    onClick={() => {
                      setPeerDraft(dev.deviceName)
                      setEditingPeerKey(dev.devicePubKeyHex)
                    }}
                    className='rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'
                  >
                    <Edit2 className='h-4 w-4' />
                  </button>
                  <button
                    type='button'
                    aria-label={`Remove ${dev.deviceName}`}
                    onClick={() => removePairedDevice(dev.devicePubKeyHex)}
                    className='rounded-lg p-1.5 text-slate-500 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40 dark:hover:text-red-400'
                  >
                    <Trash2 className='h-4 w-4' />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
