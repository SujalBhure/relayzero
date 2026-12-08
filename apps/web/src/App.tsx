import { useEffect } from 'react'
import {
  ArrowDownToLine,
  MonitorSmartphone,
  Moon,
  Send,
  Settings,
  ShieldCheck,
  Sun,
  X
} from 'lucide-react'
import { formatBytes } from '@relayzero/protocol'
import { useAppStore } from './store/useAppStore'
import { SendView } from './components/SendView'
import { ReceiveView } from './components/ReceiveView'
import { DevicesView } from './components/DevicesView'
import { SettingsView } from './components/SettingsView'
import type { AppTab } from './types'

const NAV_ITEMS: Array<{ id: AppTab; label: string; Icon: typeof Send }> = [
  { id: 'send', label: 'Send', Icon: Send },
  { id: 'receive', label: 'Receive', Icon: ArrowDownToLine },
  { id: 'devices', label: 'Devices', Icon: MonitorSmartphone },
  { id: 'settings', label: 'Settings', Icon: Settings }
]

export default function App() {
  const {
    activeTab,
    theme,
    relayConnected,
    incomingInvite,
    pendingPairRequest,
    toasts,
    init,
    setTab,
    setTheme,
    acceptIncomingInvite,
    declineIncomingInvite,
    acceptPendingPair,
    dismissPendingPair,
    dismissToast
  } = useAppStore()

  useEffect(() => {
    void init()
  }, [init])

  useEffect(() => {
    const root = document.documentElement
    const apply = (dark: boolean) => {
      root.classList.toggle('dark', dark)
    }

    if (theme === 'dark') {
      apply(true)
      return
    }
    if (theme === 'light') {
      apply(false)
      return
    }

    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    apply(mq.matches)
    const onChange = (ev: MediaQueryListEvent) => apply(ev.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [theme])

  const cycleTheme = () => {
    setTheme(theme === 'dark' ? 'light' : 'dark')
  }

  return (
    <div className='min-h-[100dvh] bg-[var(--rz-bg)] text-[var(--rz-text)]'>
      {/* Top application bar */}
      <header className='sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md dark:border-slate-800/80 dark:bg-[#0b0e14]/90'>
        <div className='mx-auto flex h-16 max-w-4xl items-center justify-between gap-3 px-4'>
          <div className='flex items-center gap-2.5'>
            <div className='flex h-8 w-8 items-center justify-center rounded-lg bg-blue-600 text-white'>
              <ShieldCheck className='h-4 w-4' />
            </div>
            <div className='leading-tight'>
              <span className='text-sm font-bold tracking-tight'>RelayZero</span>
              <span className='hidden text-[11px] text-slate-500 sm:block dark:text-slate-400'>
                All Pro features free
              </span>
            </div>
          </div>

          <nav
            aria-label='Primary navigation'
            className='flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-100/70 p-1 dark:border-slate-800 dark:bg-[#121722]'
          >
            {NAV_ITEMS.map(({ id, label, Icon }) => {
              const active = activeTab === id
              return (
                <button
                  key={id}
                  type='button'
                  onClick={() => setTab(id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    active
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1e293b] dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  <Icon className='h-3.5 w-3.5' />
                  <span>{label}</span>
                </button>
              )
            })}
          </nav>

          <div className='flex items-center gap-2'>
            <span
              title={
                relayConnected
                  ? 'Connected to RelayZero signaling & unlimited blind relay'
                  : 'Relay offline — start server or check Settings'
              }
              className={`hidden items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium sm:inline-flex ${
                relayConnected
                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  relayConnected ? 'bg-emerald-500' : 'bg-slate-400'
                }`}
              />
              {relayConnected ? 'Relay Ready' : 'Offline'}
            </span>

            <button
              type='button'
              onClick={cycleTheme}
              aria-label='Toggle theme'
              className='rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800'
            >
              {theme === 'dark' ? <Sun className='h-4 w-4' /> : <Moon className='h-4 w-4' />}
            </button>
          </div>
        </div>
      </header>

      {/* Main content */}
      <main className='mx-auto max-w-4xl px-4 py-6'>
        {/* Incoming Paired Device Invite Banner */}
        {incomingInvite && (
          <div className='mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50 p-4 dark:border-blue-900 dark:bg-blue-950/40'>
            <div>
              <p className='text-sm font-semibold text-blue-950 dark:text-blue-100'>
                {incomingInvite.fromDeviceName} wants to send you {incomingInvite.fileCount}{' '}
                {incomingInvite.fileCount === 1 ? 'file' : 'files'} ({formatBytes(incomingInvite.totalBytes)})
              </p>
              <p className='text-xs text-blue-700 dark:text-blue-300'>
                From {incomingInvite.fromPlatform} · End-to-end encrypted, unlimited transfer
              </p>
            </div>
            <div className='flex items-center gap-2'>
              <button
                type='button'
                onClick={declineIncomingInvite}
                className='rounded-lg border border-blue-200 bg-white px-3 py-1.5 text-xs font-medium text-blue-900 hover:bg-blue-100 dark:border-blue-800 dark:bg-[#121722] dark:text-blue-200'
              >
                Decline
              </button>
              <button
                type='button'
                onClick={() => void acceptIncomingInvite()}
                className='rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700'
              >
                Accept &amp; Receive
              </button>
            </div>
          </div>
        )}

        {/* Pair request prompt */}
        {pendingPairRequest && (
          <div className='mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-[#121722]'>
            <div>
              <p className='text-sm font-semibold'>
                Pair with {pendingPairRequest.deviceName}?
              </p>
              <p className='text-xs text-slate-500 dark:text-slate-400'>
                {pendingPairRequest.platform} · Allows instant one-click invites in future transfers.
              </p>
            </div>
            <div className='flex items-center gap-2'>
              <button
                type='button'
                onClick={dismissPendingPair}
                className='rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium dark:border-slate-700'
              >
                Ignore
              </button>
              <button
                type='button'
                onClick={() => void acceptPendingPair()}
                className='rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700'
              >
                Confirm Pair
              </button>
            </div>
          </div>
        )}

        {activeTab === 'send' && <SendView />}
        {activeTab === 'receive' && <ReceiveView />}
        {activeTab === 'devices' && <DevicesView />}
        {activeTab === 'settings' && <SettingsView />}
      </main>

      {/* Toasts */}
      {toasts.length > 0 && (
        <div className='fixed right-4 bottom-4 z-50 flex w-full max-w-xs flex-col gap-2'>
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className={`flex items-start justify-between gap-3 rounded-xl border p-3.5 shadow-lg ${
                toast.variant === 'error'
                  ? 'border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100'
                  : toast.variant === 'success'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-100'
                    : 'border-slate-200 bg-white text-slate-900 dark:border-slate-700 dark:bg-[#121722] dark:text-slate-100'
              }`}
            >
              <div className='min-w-0'>
                <p className='text-xs font-semibold'>{toast.title}</p>
                {toast.detail && <p className='mt-0.5 text-xs opacity-80'>{toast.detail}</p>}
              </div>
              <button
                type='button'
                aria-label='Dismiss toast'
                onClick={() => dismissToast(toast.id)}
                className='rounded p-0.5 opacity-60 hover:opacity-100'
              >
                <X className='h-3.5 w-3.5' />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
