import { useState } from 'react'
import { Activity, Check, Folder, Monitor, Moon, Server, Sun } from 'lucide-react'
import { FEATURE_PARITY_TABLE, type RelayModeSetting } from '@relayzero/protocol'
import { useAppStore } from '../store/useAppStore'
import { probeRelayServer, type RelayProbeResult } from '../transport/relayClient'
import type { ThemeMode } from '../types'

const MODE_OPTIONS: Array<{ value: RelayModeSetting; label: string; caption: string }> = [
  {
    value: 'auto',
    label: 'Auto (Direct P2P + Encrypted Relay fallback)',
    caption: 'Connects directly over WebRTC when possible; falls back to unthrottled E2E relay automatically.'
  },
  {
    value: 'relay-only',
    label: 'Encrypted Relay only',
    caption: 'Always routes AES-256-GCM frames via the blind relay server with zero 1 GB or speed cap.'
  },
  {
    value: 'direct-only',
    label: 'Direct P2P only',
    caption: 'Strictly direct WebRTC DataChannel. Transfers fail if both peers sit behind symmetric NAT.'
  },
  {
    value: 'custom',
    label: 'Custom self-hosted relay URL',
    caption: 'Connect to your own ws:// or wss:// RelayZero server instance.'
  }
]

export function SettingsView() {
  const { theme, settings, setTheme, updateSettings } = useAppStore()
  const [customUrlInput, setCustomUrlInput] = useState(settings.customUrl)
  const [probeBusy, setProbeBusy] = useState(false)
  const [probeResult, setProbeResult] = useState<RelayProbeResult | null>(null)

  const activeTargetUrl =
    settings.mode === 'custom' && customUrlInput.trim()
      ? customUrlInput.trim()
      : settings.defaultUrl

  const runProbe = async () => {
    setProbeBusy(true)
    setProbeResult(null)
    if (settings.mode === 'custom') {
      await updateSettings({ customUrl: customUrlInput.trim() })
    }
    const res = await probeRelayServer(activeTargetUrl)
    setProbeResult(res)
    setProbeBusy(false)
  }

  const pickDesktopDownloadFolder = async () => {
    if (!window.relayZeroDesktop?.isDesktop) return
    const selected = await window.relayZeroDesktop.pickDownloadFolder()
    if (selected) {
      await updateSettings({ downloadFolderPath: selected })
    }
  }

  return (
    <div className='space-y-6'>
      <div>
        <h1 className='text-xl font-semibold tracking-tight'>Settings</h1>
        <p className='mt-0.5 text-sm text-slate-500 dark:text-slate-400'>
          Configure P2P/relay behavior, downloads, built-in relay hosting, and theme.
        </p>
      </div>

      {/* Relay & Connection */}
      <section className='rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#121722]'>
        <h2 className='text-sm font-semibold'>Connection &amp; relay mode</h2>
        <div className='mt-3 space-y-2.5'>
          {MODE_OPTIONS.map((opt) => (
            <label
              key={opt.value}
              className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition ${
                settings.mode === opt.value
                  ? 'border-blue-500 bg-blue-50/50 dark:border-blue-500 dark:bg-blue-950/30'
                  : 'border-slate-200 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/40'
              }`}
            >
              <input
                type='radio'
                name='relay-mode'
                checked={settings.mode === opt.value}
                onChange={() => void updateSettings({ mode: opt.value })}
                className='mt-0.5 h-4 w-4 text-blue-600'
              />
              <div>
                <p className='text-sm font-medium'>{opt.label}</p>
                <p className='mt-0.5 text-xs text-slate-500 dark:text-slate-400'>{opt.caption}</p>
              </div>
            </label>
          ))}
        </div>

        {settings.mode === 'custom' && (
          <div className='mt-4'>
            <label htmlFor='custom-relay-url' className='block text-xs font-medium text-slate-600 dark:text-slate-300'>
              Custom relay WebSocket URL
            </label>
            <div className='mt-1.5 flex gap-2'>
              <input
                id='custom-relay-url'
                value={customUrlInput}
                onChange={(e) => setCustomUrlInput(e.target.value)}
                placeholder='wss://your-relay.example.com or ws://192.168.1.20:8787'
                className='min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs dark:border-slate-700 dark:bg-[#0b0e14]'
              />
              <button
                type='button'
                onClick={() => void updateSettings({ customUrl: customUrlInput.trim() })}
                className='rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:hover:bg-slate-800'
              >
                Save URL
              </button>
            </div>
          </div>
        )}

        <div className='mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 dark:border-slate-800'>
          <div className='text-xs text-slate-500 dark:text-slate-400'>
            Active endpoint: <code className='font-mono'>{activeTargetUrl}</code>
          </div>
          <button
            type='button'
            disabled={probeBusy}
            onClick={() => void runProbe()}
            className='inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200 dark:hover:bg-slate-800'
          >
            <Activity className='h-3.5 w-3.5' />
            {probeBusy ? 'Testing…' : 'Test relay'}
          </button>
        </div>

        {probeResult && (
          <p
            className={`mt-2.5 text-xs font-medium ${
              probeResult.ok
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-red-600 dark:text-red-400'
            }`}
          >
            {probeResult.ok
              ? `Relay reachable in ${probeResult.ms} ms${
                  probeResult.unlimited ? ' · Confirmed unlimited caps & unthrottled' : ''
                }`
              : probeResult.error ?? 'Relay unreachable'}
          </p>
        )}
      </section>

      {/* Desktop-only native settings */}
      {window.relayZeroDesktop?.isDesktop && (
        <section className='space-y-4 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#121722]'>
          <h2 className='text-sm font-semibold'>Desktop host &amp; downloads</h2>

          <div className='flex items-center justify-between gap-4'>
            <div>
              <p className='text-sm font-medium'>Built-in RelayZero server</p>
              <p className='text-xs text-slate-500 dark:text-slate-400'>
                Run an unlimited local signaling &amp; blind relay server inside the desktop app on port{' '}
                {settings.embedRelayPort}.
              </p>
            </div>
            <button
              type='button'
              onClick={() =>
                void updateSettings({ embedRelayEnabled: !settings.embedRelayEnabled })
              }
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                settings.embedRelayEnabled
                  ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                  : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:text-slate-200'
              }`}
            >
              <Server className='h-3.5 w-3.5' />
              {settings.embedRelayEnabled ? 'Running' : 'Start server'}
            </button>
          </div>

          <div className='flex items-center justify-between gap-4 border-t border-slate-100 pt-4 dark:border-slate-800'>
            <div>
              <p className='text-sm font-medium'>Continue transfers in background tray</p>
              <p className='text-xs text-slate-500 dark:text-slate-400'>
                Closing the window hides RelayZero to the Windows system tray and keeps transfers running at full speed.
              </p>
            </div>
            <label className='flex cursor-pointer items-center gap-2 text-xs'>
              <input
                type='checkbox'
                checked={settings.runInBackgroundTray}
                onChange={(e) =>
                  void updateSettings({ runInBackgroundTray: e.target.checked })
                }
                className='h-4 w-4 rounded border-slate-300 text-blue-600'
              />
              Tray mode
            </label>
          </div>

          <div className='flex flex-wrap items-center justify-between gap-4 border-t border-slate-100 pt-4 dark:border-slate-800'>
            <div className='min-w-0 flex-1'>
              <p className='text-sm font-medium'>Auto-save downloads to folder</p>
              <p className='truncate font-mono text-xs text-slate-500 dark:text-slate-400'>
                {settings.downloadFolderPath ?? 'Ask every time'}
              </p>
            </div>
            <div className='flex items-center gap-2'>
              <label className='flex cursor-pointer items-center gap-2 text-xs'>
                <input
                  type='checkbox'
                  checked={settings.autoDownloadToFolder}
                  onChange={(e) =>
                    void updateSettings({ autoDownloadToFolder: e.target.checked })
                  }
                  className='h-4 w-4 rounded border-slate-300 text-blue-600'
                />
                Auto-save
              </label>
              <button
                type='button'
                onClick={() => void pickDesktopDownloadFolder()}
                className='inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:bg-[#182030] dark:hover:bg-slate-800'
              >
                <Folder className='h-3.5 w-3.5' />
                Choose folder
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Appearance */}
      <section className='rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#121722]'>
        <h2 className='text-sm font-semibold'>Appearance</h2>
        <div className='mt-3 grid grid-cols-3 gap-2'>
          {(
            [
              { value: 'system', label: 'System', Icon: Monitor },
              { value: 'light', label: 'Light', Icon: Sun },
              { value: 'dark', label: 'Dark', Icon: Moon }
            ] as Array<{ value: ThemeMode; label: string; Icon: typeof Sun }>
          ).map(({ value, label, Icon }) => (
            <button
              key={value}
              type='button'
              onClick={() => setTheme(value)}
              className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${
                theme === value
                  ? 'border-blue-500 bg-blue-50/70 text-blue-700 dark:border-blue-500 dark:bg-blue-950/40 dark:text-blue-300'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800/40'
              }`}
            >
              <Icon className='h-3.5 w-3.5' />
              {label}
            </button>
          ))}
        </div>
      </section>

      {/* Pro Feature Parity Matrix */}
      <section className='rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#121722]'>
        <h2 className='text-sm font-semibold'>AlterSend Pro features unlocked free in RelayZero</h2>
        <p className='mt-0.5 text-xs text-slate-500 dark:text-slate-400'>
          Every paid paywall found in AlterSend is removed and replaced with zero-cap infrastructure.
        </p>
        <div className='mt-4 overflow-x-auto'>
          <table className='w-full text-left text-xs'>
            <thead>
              <tr className='border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400'>
                <th className='pb-2 font-medium'>Capability</th>
                <th className='pb-2 font-medium'>AlterSend Free</th>
                <th className='pb-2 font-medium'>AlterSend Pro</th>
                <th className='pb-2 font-semibold text-blue-600 dark:text-blue-400'>RelayZero (Free)</th>
              </tr>
            </thead>
            <tbody className='divide-y divide-slate-100 dark:divide-slate-800'>
              {FEATURE_PARITY_TABLE.map((row) => (
                <tr key={row.id}>
                  <td className='py-2.5 font-medium capitalize'>{row.id.replace(/-/g, ' ')}</td>
                  <td className='py-2.5 text-slate-500 dark:text-slate-400'>{row.altersendFree}</td>
                  <td className='py-2.5 text-slate-500 dark:text-slate-400'>{row.altersendPro}</td>
                  <td className='py-2.5 font-medium text-emerald-700 dark:text-emerald-400'>
                    <span className='inline-flex items-center gap-1'>
                      <Check className='h-3.5 w-3.5' />
                      {row.relayZero}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
