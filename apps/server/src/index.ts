import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RelayZeroServer } from './relayServer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function resolveDefaultWebDist(): string | undefined {
  const candidates = [
    process.env.RELAYZERO_WEB_DIST,
    path.resolve(__dirname, '../../web/dist'),
    path.resolve(__dirname, '../../../apps/web/dist')
  ].filter((v): v is string => Boolean(v))

  return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.html')))
}

const port = Number(process.env.PORT || process.env.RELAYZERO_PORT || 8787)
const host = process.env.HOST || '0.0.0.0'
const webDistDir = resolveDefaultWebDist()

const server = new RelayZeroServer({ webDistDir, enableUdpDiscovery: true })
const bound = await server.listen(port, host)

console.log(
  `[RelayZero] Unlimited Blind Relay + Signaling running at http://${bound.host === '0.0.0.0' ? 'localhost' : bound.host}:${bound.port}`
)
if (webDistDir) {
  console.log(`[RelayZero] Serving web client bundle from ${webDistDir}`)
}

const shutdown = async () => {
  await server.close()
  process.exit(0)
}

process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
