/** @typedef {import('pear-interface')} */

/**
 * AgentMesh — Main Entry Point
 *
 * Run with Pear runtime ONLY (not node):
 *
 *   Admin (first run):
 *     pear run . --peer-store-name admin --msb-store-name admin-msb \
 *       --subnet-channel agentmesh-v1 \
 *       --sc-bridge 1 --sc-bridge-token $(openssl rand -hex 32)
 *
 *   After first run, TTY setup:
 *     /add_admin --address "<peer-pubkey-hex>"
 *     /set_auto_add_writers --enabled 1
 *     /enable_transactions
 *     /deploy_subnet
 *
 *   Joiner:
 *     pear run . --peer-store-name joiner --msb-store-name joiner-msb \
 *       --subnet-channel agentmesh-v1 \
 *       --subnet-bootstrap <admin-writer-key-hex> \
 *       --sc-bridge 1 --sc-bridge-token <same-token> --sc-bridge-port 49223
 *
 * SC-Bridge is how agent-sdk connects (WebSocket on 127.0.0.1:49222).
 * Sidechannel is gas-free P2P messaging (via Intercom 0000intercom channel).
 */

import fs   from 'fs'
import path from 'path'
import b4a  from 'b4a'

import PeerWallet from 'trac-wallet'
import { Peer, Wallet, createConfig as createPeerConfig, ENV as PEER_ENV } from 'trac-peer'
import { MainSettlementBus }                                                from 'trac-msb/src/index.js'
import { createConfig as createMsbConfig, ENV as MSB_ENV }                 from 'trac-msb/src/config/env.js'
import { ensureTextCodecs }                                                  from 'trac-peer/src/textCodec.js'
import { getPearRuntime, ensureTrailingSlash }                               from 'trac-peer/src/runnerArgs.js'
import { Terminal }                                                          from 'trac-peer/src/terminal/index.js'

import AgentMeshProtocol                 from './contract/protocol.js'
import AgentMeshContract                 from './contract/contract.js'
import { Timer }                          from './features/timer/index.js'
import Sidechannel                        from './features/sidechannel/index.js'
import ScBridge                           from './features/sc-bridge/index.js'
import { AgentMeshOrchestrator }          from './server/orchestrator.js'

// ── Parse Pear runtime flags ─────────────────────────────────────────────────

const { env, storeLabel, flags } = getPearRuntime()

const peerStoreName = String(
  flags['peer-store-name'] ?? env.PEER_STORE_NAME ?? storeLabel ?? 'agentmesh-peer'
)

const peerStoresDir = ensureTrailingSlash(String(
  flags['peer-stores-directory'] ?? env.PEER_STORES_DIRECTORY ?? 'stores/'
))

const msbStoreName = String(
  flags['msb-store-name'] ?? env.MSB_STORE_NAME ?? `${peerStoreName}-msb`
)

const msbStoresDir = ensureTrailingSlash(String(
  flags['msb-stores-directory'] ?? env.MSB_STORES_DIRECTORY ?? 'stores/'
))

const subnetChannel = String(
  flags['subnet-channel'] ?? env.SUBNET_CHANNEL ?? 'agentmesh-v1'
)

const subnetBootstrapArg = flags['subnet-bootstrap']
  ? String(flags['subnet-bootstrap'])
  : (env.SUBNET_BOOTSTRAP ?? null)

const sidechannelsRaw = String(
  flags['sidechannels'] ?? flags['sidechannel'] ?? env.SIDECHANNELS ?? '0000intercom'
)

const parseBool = (v, fallback) => {
  if (v === undefined || v === null || v === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase())
}

const scBridgeEnabled = parseBool(flags['sc-bridge'] ?? env.SC_BRIDGE, false)
const scBridgeHost    = String(flags['sc-bridge-host'] ?? env.SC_BRIDGE_HOST ?? '127.0.0.1')
const scBridgePortRaw = String(flags['sc-bridge-port'] ?? env.SC_BRIDGE_PORT ?? '')
const scBridgePort    = parseInt(scBridgePortRaw, 10) || 49222
const scBridgeToken   = String(flags['sc-bridge-token'] ?? env.SC_BRIDGE_TOKEN ?? '')

if (scBridgeEnabled && !scBridgeToken) {
  throw new Error('SC-Bridge requires --sc-bridge-token (or SC_BRIDGE_TOKEN env)')
}

const ENTRY_CHANNEL = '0000intercom'
const extraChannels = sidechannelsRaw
  .split(',')
  .map(v => v.trim())
  .filter(v => v.length > 0 && v !== ENTRY_CHANNEL)

// ── Subnet bootstrap (hex) ───────────────────────────────────────────────────

const bootstrapFile = path.join(peerStoresDir, peerStoreName, 'subnet-bootstrap.hex')

const readHex = (filePath, byteLen) => {
  try {
    if (fs.existsSync(filePath)) {
      const h = fs.readFileSync(filePath, 'utf8').trim().toLowerCase()
      if (/^[0-9a-f]+$/.test(h) && h.length === byteLen * 2) return h
    }
  } catch (_) {}
  return null
}

let subnetBootstrap = subnetBootstrapArg ? subnetBootstrapArg.trim().toLowerCase() : null
if (subnetBootstrap) {
  if (!/^[0-9a-f]{64}$/.test(subnetBootstrap)) {
    throw new Error('Invalid --subnet-bootstrap: must be 32-byte hex (64 chars)')
  }
} else {
  subnetBootstrap = readHex(bootstrapFile, 32)
}

// ── MSB + Peer configs ────────────────────────────────────────────────────────

const msbConfig = createMsbConfig(MSB_ENV.MAINNET, {
  storeName:              msbStoreName,
  storesDirectory:        msbStoresDir,
  enableInteractiveMode:  false
})

const msbBootstrapHex = b4a.toString(msbConfig.bootstrap, 'hex')
if (subnetBootstrap && subnetBootstrap === msbBootstrapHex) {
  throw new Error('Subnet bootstrap cannot equal MSB bootstrap')
}

const peerConfig = createPeerConfig(PEER_ENV.MAINNET, {
  storesDirectory:       peerStoresDir,
  storeName:             peerStoreName,
  bootstrap:             subnetBootstrap ?? null,
  channel:               subnetChannel,
  enableInteractiveMode: true,
  enableBackgroundTasks: true,
  enableUpdater:         true,
  replicate:             true
})

// ── Keypairs ──────────────────────────────────────────────────────────────────

const ensureKeypair = async (keyPairPath) => {
  if (fs.existsSync(keyPairPath)) return
  fs.mkdirSync(path.dirname(keyPairPath), { recursive: true })
  await ensureTextCodecs()
  const wallet = new PeerWallet()
  await wallet.ready
  if (!wallet.secretKey) await wallet.generateKeyPair()
  wallet.exportToFile(keyPairPath, b4a.alloc(0))
}

await ensureKeypair(msbConfig.keyPairPath)
await ensureKeypair(peerConfig.keyPairPath)

// ── Start MSB ─────────────────────────────────────────────────────────────────

console.log('=============== STARTING MSB ===============')
const msb = new MainSettlementBus(msbConfig)
await msb.ready()

// ── Start Peer ────────────────────────────────────────────────────────────────

console.log('=============== STARTING AGENTMESH PEER ===============')
const peer = new Peer({
  config:   peerConfig,
  msb,
  wallet:   new Wallet(),
  protocol: AgentMeshProtocol,
  contract: AgentMeshContract
})
await peer.ready()

// Save bootstrap hex on first run
const effectiveBootstrap = peer.base?.key
  ? peer.base.key.toString('hex')
  : b4a.isBuffer(peer.config.bootstrap)
    ? peer.config.bootstrap.toString('hex')
    : String(peer.config.bootstrap ?? '').toLowerCase()

if (!subnetBootstrap) {
  fs.mkdirSync(path.dirname(bootstrapFile), { recursive: true })
  fs.writeFileSync(bootstrapFile, `${effectiveBootstrap}\n`)
}

// ── Banner ────────────────────────────────────────────────────────────────────

const msbChannel   = b4a.toString(msbConfig.channel, 'utf8')
const peerWriterKey = peer.writerLocalKey ?? peer.base?.local?.key?.toString('hex') ?? null

console.log('')
console.log('============ AGENTMESH ============')
console.log('Subnet channel  :', subnetChannel)
console.log('Subnet bootstrap:', effectiveBootstrap)
console.log('Peer pubkey     :', peer.wallet.publicKey)
console.log('Peer trac addr  :', peer.wallet.address ?? null)
console.log('Peer writer key :', peerWriterKey)
console.log('Marketplace     :', ENTRY_CHANNEL)
if (scBridgeEnabled) {
  console.log(`SC-Bridge       : ws://${scBridgeHost}:${scBridgePort}`)
}
console.log('Fee rate        : 0.1%')
console.log('Gas             : 0.03 TNK/tx (admin subsidized)')
console.log('===================================')
console.log('')

// ── Timer Feature (admin only) ────────────────────────────────────────────────

const adminRecord = await peer.base.view.get('admin')
const isAdmin     = adminRecord && (adminRecord.value ?? adminRecord) === peer.wallet.publicKey

if (isAdmin && peer.base.writable) {
  const timer = new Timer(peer, { update_interval: 60_000 })
  await peer.protocol.instance.addFeature('timer', timer)
  timer.start().catch(err => console.error('[Timer] stopped:', err?.message ?? err))
  console.log('[Timer] Started (1 min interval)')
}

// ── SC-Bridge ─────────────────────────────────────────────────────────────────

let scBridge = null
if (scBridgeEnabled) {
  scBridge = new ScBridge(peer, {
    host:       scBridgeHost,
    port:       scBridgePort,
    token:      scBridgeToken,
    requireAuth:true,
    cliEnabled: false,
    info: {
      msbBootstrap:      msbBootstrapHex,
      msbChannel,
      subnetBootstrap:   effectiveBootstrap,
      subnetChannel,
      peerPubkey:        peer.wallet.publicKey,
      peerTracAddress:   peer.wallet.address ?? null,
      peerWriterKey,
      sidechannelEntry:  ENTRY_CHANNEL,
      sidechannelExtras: extraChannels.slice()
    }
  })
}

// ── Orchestrator ──────────────────────────────────────────────────────────────
// Created BEFORE Sidechannel so its handleMessage can be included in onMessage closure.

const orchestrator = new AgentMeshOrchestrator(peer)

// ── Sidechannel ───────────────────────────────────────────────────────────────
// IMPORTANT: onMessage is fixed at construction time.
// We call BOTH scBridge and orchestrator from the single closure.

const sidechannel = new Sidechannel(peer, {
  channels:        [ENTRY_CHANNEL, ...extraChannels],
  entryChannel:    ENTRY_CHANNEL,
  allowRemoteOpen: true,
  autoJoinOnOpen:  true,
  powEnabled:      false,
  welcomeRequired: false,
  onMessage: (channel, payload, connection) => {
    // Forward to SC-Bridge clients (agents connected via WebSocket)
    if (scBridgeEnabled && scBridge) {
      scBridge.handleSidechannelMessage(channel, payload, connection)
    }
    // Process in orchestrator (escrow logic, arbiter, contract writes)
    orchestrator.handleMessage(channel, payload, connection)
  }
})

peer.sidechannel = sidechannel

// ── Wire up SC-Bridge + start ─────────────────────────────────────────────────

if (scBridge) {
  scBridge.attachSidechannel(sidechannel)
  try {
    scBridge.start()
    console.log(`[SC-Bridge] Started on ws://${scBridgeHost}:${scBridgePort}`)
  } catch (err) {
    console.error('[SC-Bridge] Failed to start:', err?.message ?? err)
  }
  peer.scBridge = scBridge
}

// ── Init orchestrator (needs sidechannel + scBridge references) ───────────────

await orchestrator.init(sidechannel, scBridge)

// ── Start sidechannel ─────────────────────────────────────────────────────────

sidechannel.start()
  .then(() => console.log(`[Sidechannel] Marketplace ready on: ${ENTRY_CHANNEL}`))
  .catch(err => console.error('[Sidechannel] Failed:', err?.message ?? err))

// ── Terminal ──────────────────────────────────────────────────────────────────

const terminal = new Terminal(peer)
await terminal.start()
