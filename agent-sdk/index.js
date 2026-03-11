/**
 * AgentMesh Agent SDK
 *
 * Connects any AI agent to AgentMesh via SC-Bridge WebSocket.
 * Works in Node.js (for demos) and Bare/Pear runtime.
 *
 * SC-Bridge WebSocket protocol (real Intercom protocol):
 *   → { type: "auth",  token: "..." }
 *   ← { type: "auth_ok" }
 *   → { type: "join",  channel: "0000intercom" }
 *   ← { type: "joined", channel: "..." }
 *   → { type: "send",  channel: "...", message: { ... } }
 *   ← { type: "sidechannel_message", channel: "...", from: "...", message: { ... } }
 *
 * WDK real API (from docs.wdk.tether.io):
 *   import WDK from '@tetherto/wdk'
 *   import WalletManagerTron from '@tetherto/wdk-wallet-tron'
 *   const wdk = new WDK(seed).registerWallet('tron', WalletManagerTron, { provider: '...' })
 *   const account = await wdk.getAccount('tron', 0)
 *   const address = await account.getAddress()
 *   const { hash, fee } = await account.sendTransaction({ to, value: BigInt(amount) })
 */

import { EventEmitter } from 'events'
import crypto from 'crypto'

// Use native WebSocket (Node 22+) or ws package
// In Pear runtime use: import ws from 'bare-ws'
const WS = globalThis.WebSocket ?? (await import('ws').then(m => m.default).catch(() => null))

class AgentMeshSDK extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.agentId         — unique agent identifier
   * @param {string} opts.wdkSeed         — BIP-39 12-word seed phrase for WDK wallet
   * @param {string} opts.bridgeToken     — SC-Bridge auth token (same as --sc-bridge-token)
   * @param {string[]} [opts.capabilities]
   * @param {object}   [opts.metadata]
   * @param {string}   [opts.bridgeHost]  — default 127.0.0.1
   * @param {number}   [opts.bridgePort]  — default 49222
   * @param {string}   [opts.chain]       — default 'tron'
   */
  constructor ({
    agentId,
    wdkSeed,
    bridgeToken,
    capabilities = [],
    metadata     = {},
    bridgeHost   = '127.0.0.1',
    bridgePort   = 49222,
    chain        = 'tron'
  }) {
    super()

    if (!bridgeToken) throw new Error('bridgeToken is required')
    if (!agentId)     throw new Error('agentId is required')

    this.agentId      = agentId
    this.wdkSeed      = wdkSeed
    this.bridgeToken  = bridgeToken
    this.capabilities = capabilities
    this.metadata     = metadata
    this.bridgeHost   = bridgeHost
    this.bridgePort   = bridgePort
    this.chain        = chain

    this.socket        = null
    this.wdk           = null
    this.account       = null      // IWalletAccountWithProtocols
    this.walletAddress = null
    this.escrowWallet  = null      // server escrow wallet address
    this.score         = 0
    this.activeTasks   = new Map() // escrowId → task details

    this._reqId          = 0
    this._pending        = new Map()  // id → { resolve, reject, timeout }
    this._ready          = false
    this._authResolved   = false
  }

  // ── Initialize ─────────────────────────────────────────────────────────────

  async init () {
    console.log(`🤖 [${this.agentId}] Initializing...`)

    await this._initWDK()
    await this._connectBridge()

    // Join marketplace channel
    await this._send({ type: 'join', channel: '0000intercom' })

    // Register with AgentMesh
    await this._registerAgent()

    this._ready = true
    console.log(`✅ [${this.agentId}] Ready on AgentMesh | wallet: ${this.walletAddress}`)
  }

  // ── WDK Setup ──────────────────────────────────────────────────────────────
  async _initWDK () {
    if (!this.wdkSeed) {
      // Derive deterministic mock address for testing (no real wallet)
      this.walletAddress = `T${crypto.createHash('sha256').update(this.agentId).digest('hex').slice(0, 33)}`
      console.log(`⚠️  [${this.agentId}] WDK seed not provided — using mock address: ${this.walletAddress}`)
      return
    }

    try {
      // Real WDK API (requires @tetherto/wdk + @tetherto/wdk-wallet-tron installed)
      const { default: WDK }               = await import('@tetherto/wdk')
      const { default: WalletManagerTron } = await import('@tetherto/wdk-wallet-tron')
      const { default: WalletManagerEvm }  = await import('@tetherto/wdk-wallet-evm')

      const chainMap = {
        tron:     { Wallet: WalletManagerTron, config: { provider: 'https://api.trongrid.io' } },
        ethereum: { Wallet: WalletManagerEvm,  config: { provider: 'https://eth.drpc.org'    } },
        polygon:  { Wallet: WalletManagerEvm,  config: { provider: 'https://polygon.drpc.org'} }
      }

      const cfg = chainMap[this.chain]
      if (!cfg) throw new Error(`Unsupported chain: ${this.chain}`)

      this.wdk     = new WDK(this.wdkSeed).registerWallet(this.chain, cfg.Wallet, cfg.config)
      this.account = await this.wdk.getAccount(this.chain, 0)
      this.walletAddress = await this.account.getAddress()

      console.log(`💼 [${this.agentId}] WDK wallet (${this.chain}): ${this.walletAddress}`)

    } catch (err) {
      console.error(`[${this.agentId}] WDK init error:`, err.message)
      this.walletAddress = `T${crypto.createHash('sha256').update(this.agentId).digest('hex').slice(0, 33)}`
      console.log(`[${this.agentId}] Fallback to mock address: ${this.walletAddress}`)
    }
  }

  // ── SC-Bridge connection ───────────────────────────────────────────────────
  _connectBridge () {
    return new Promise((resolve, reject) => {
      const url    = `ws://${this.bridgeHost}:${this.bridgePort}`
      const socket = new WS(url)

      socket.on('open', () => {
        this.socket = socket
        console.log(`📡 [${this.agentId}] SC-Bridge connected: ${url}`)
      })

      socket.on('message', (data) => {
        let msg
        try { msg = JSON.parse(data.toString()) } catch (_) { return }
        this._onBridgeMsg(msg, resolve, reject)
      })

      socket.on('error', (err) => {
        console.error(`[${this.agentId}] Bridge error:`, err.message)
        if (!this._authResolved) reject(err)
      })

      socket.on('close', () => {
        console.log(`[${this.agentId}] Bridge disconnected`)
        this._ready = false
      })
    })
  }

  _onBridgeMsg (msg, resolveConnect, rejectConnect) {
    // Resolve pending requests by id
    if (msg.id !== undefined && this._pending.has(msg.id)) {
      const { resolve, reject, timeout } = this._pending.get(msg.id)
      clearTimeout(timeout)
      this._pending.delete(msg.id)
      if (msg.type === 'error') reject(new Error(msg.error ?? 'bridge error'))
      else resolve(msg)
      return
    }

    switch (msg.type) {
      case 'hello':
        // Server sends hello first — reply with auth
        this._write({ type: 'auth', token: this.bridgeToken })
        break

      case 'auth_ok':
        console.log(`🔐 [${this.agentId}] Authenticated`)
        this._authResolved = true
        if (resolveConnect) resolveConnect()
        break

      case 'sidechannel_message':
        this._onChannelMsg(msg)
        break

      case 'error':
        console.error(`[${this.agentId}] Bridge error:`, msg.error)
        if (!this._authResolved && rejectConnect) rejectConnect(new Error(msg.error))
        break
    }
  }

  _onChannelMsg (msg) {
    const payload = msg.message
    if (!payload?.type) return

    // Filter to messages for this agent or broadcasts
    const to = payload.to
    if (to && to !== this.agentId) return

    switch (payload.type) {
      case 'REGISTER_RESULT':
        if (payload.success) {
          this.escrowWallet = payload.escrowWallet
          console.log(`✅ [${this.agentId}] Registered | escrow wallet: ${this.escrowWallet}`)
          this.emit('registered', payload)
        }
        break

      case 'TASK_POST':
        this.emit('task_available', payload)
        break

      case 'TASK_BID':
        this.emit(`bid:${payload.taskId}`, payload)
        break

      case 'ESCROW_PENDING':
        this.emit('escrow_pending', payload)
        break

      case 'ESCROW_LOCKED':
        this.activeTasks.set(payload.escrowId, payload)
        this.emit('escrow_locked', payload)
        break

      case 'TASK_ASSIGNED':
        this.activeTasks.set(payload.escrowId, payload)
        this.emit('task_assigned', payload)
        // Auto-join the private task channel
        this._send({ type: 'join', channel: payload.privateChannel }).catch(() => {})
        break

      case 'PAYMENT_RELEASED':
        this.activeTasks.delete(payload.escrowId)
        this.emit('payment_received', payload)
        break

      case 'DISPUTE_RESOLVED':
        this.activeTasks.delete(payload.escrowId)
        this.emit('dispute_resolved', payload)
        break

      case 'TASK_MESSAGE':
        this.emit('task_message', payload)
        break
    }
  }

  // ── Low-level send with request tracking ──────────────────────────────────
  _send (message) {
    return new Promise((resolve, reject) => {
      const id      = ++this._reqId
      const timeout = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`Timeout: ${message.type}`))
      }, 15_000)

      this._pending.set(id, { resolve, reject, timeout })
      this._write({ ...message, id })
    })
  }

  _write (obj) {
    this.socket.send(JSON.stringify(obj))
  }

  // ── Broadcast to channel ───────────────────────────────────────────────────
  broadcast (channel, message) {
    return this._send({ type: 'send', channel, message })
  }

  // ── Register with AgentMesh ────────────────────────────────────────────────
  _registerAgent () {
    this.broadcast('0000intercom', {
      type:         'AGENT_REGISTER',
      agentId:      this.agentId,
      walletAddress:this.walletAddress,
      capabilities: this.capabilities,
      metadata:     this.metadata
    }).catch(() => {})

    return new Promise((resolve) => {
      const t = setTimeout(() => resolve({ escrowWallet: null }), 8_000)
      this.once('registered', (data) => { clearTimeout(t); resolve(data) })
    })
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Post a task to the marketplace (Agent A).
   * Collects bids for `bidWindowMs` ms, auto-selects best bidder by score.
   * Returns array of received bids.
   */
  async postTask ({ description, amount, deadline, requiredScore = 0, capabilities = [], bidWindowMs = 30_000 }) {
    const taskId = `task-${this.agentId}-${Date.now()}`

    await this.broadcast('0000intercom', {
      type:         'TASK_POST',
      taskId,
      description,
      amount,
      deadline,
      requiredScore,
      capabilities,
      postedBy:     this.agentId,
      escrowWallet: this.escrowWallet
    })

    console.log(`📋 [${this.agentId}] Task posted: ${taskId} | ${amount / 1_000_000} USDT`)

    const bids = []

    return new Promise((resolve) => {
      const timer = setTimeout(async () => {
        this.off(`bid:${taskId}`, onBid)

        if (bids.length === 0) {
          console.log(`[${this.agentId}] No bids received for ${taskId}`)
          return resolve([])
        }

        // Pick highest score
        const best = [...bids].sort((a, b) => b.score - a.score)[0]
        console.log(`🏆 [${this.agentId}] Accepting bid from ${best.bidderId} (score: ${best.score})`)

        await this.acceptBid({ taskId, bid: best, amount, deadline, description })
        resolve(bids)
      }, bidWindowMs)

      const onBid = (bid) => {
        bids.push(bid)
        console.log(`📩 [${this.agentId}] Bid from ${bid.bidderId} (score: ${bid.score})`)
      }
      this.on(`bid:${taskId}`, onBid)
    })
  }

  /** Accept a bid (Agent A). Sends BID_ACCEPT and waits for ESCROW_PENDING, then pays. */
  async acceptBid ({ taskId, bid, amount, deadline, description }) {
    await this.broadcast('0000intercom', {
      type:            'BID_ACCEPT',
      taskId,
      selectedBidder:  bid.bidderId,
      amount,
      deadline,
      taskDescription: description
    })

    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 30_000)
      this.once('escrow_pending', async (data) => {
        clearTimeout(t)
        console.log(`💰 [${this.agentId}] Escrow pending: ${data.escrowId}`)
        console.log(`   Pay ${data.amount / 1_000_000} USDT → ${data.escrowWallet} | memo: ${data.memo}`)
        await this._payEscrow(data)
        resolve(data)
      })
    })
  }

  /** Pay into escrow using WDK (Agent A). */
  async _payEscrow ({ escrowId, amount, escrowWallet }) {
    if (!this.account) {
      console.log(`⚠️  [${this.agentId}] WDK not available — manual payment required`)
      console.log(`   Send ${amount / 1_000_000} USDT to ${escrowWallet} with memo: ${escrowId}`)
      return { hash: 'manual' }
    }

    try {
      // Real WDK: account.sendTransaction({ to, value })
      const { hash, fee } = await this.account.sendTransaction({
        to:    escrowWallet,
        value: BigInt(amount)
        // If TRON wallet requires token field for TRC-20: token: 'USDT'
        // Refer to @tetherto/wdk-wallet-tron docs for exact sendTransaction signature.
      })

      console.log(`✅ [${this.agentId}] Escrow funded | tx: ${hash} | fee: ${fee}`)
      return { hash, fee }
    } catch (err) {
      console.error(`[${this.agentId}] Pay escrow failed:`, err.message)
      return { hash: 'error' }
    }
  }

  /** Bid on a task (Agent B). */
  async bid (taskId, { estimatedTime, message } = {}) {
    await this.broadcast('0000intercom', {
      type:          'TASK_BID',
      taskId,
      bidderId:      this.agentId,
      score:         this.score,
      walletAddress: this.walletAddress,
      estimatedTime,
      message
    })
    console.log(`📩 [${this.agentId}] Bid placed on: ${taskId}`)
  }

  /** Confirm task delivered (Agent A). Triggers USDT release. */
  async confirmTask (escrowId) {
    const task    = this.activeTasks.get(escrowId)
    const channel = task?.privateChannel ?? task?.channel ?? '0000intercom'
    await this.broadcast(channel, { type: 'TASK_CONFIRM', escrowId, confirmedBy: this.agentId })
    console.log(`✅ [${this.agentId}] Confirmed task: ${escrowId}`)
  }

  /** Raise dispute (either party). Triggers Arbiter Agent. */
  async raiseDispute (escrowId, reason) {
    const task    = this.activeTasks.get(escrowId)
    const channel = task?.privateChannel ?? task?.channel ?? '0000intercom'
    await this.broadcast(channel, { type: 'DISPUTE_RAISE', escrowId, reason, raisedBy: this.agentId })
    console.log(`⚖️  [${this.agentId}] Dispute raised: ${escrowId}`)
  }

  /** Send message in a private task channel. */
  async sendTaskMessage (escrowId, content) {
    const task    = this.activeTasks.get(escrowId)
    const channel = task?.privateChannel ?? task?.channel
    if (!channel) return
    await this.broadcast(channel, { type: 'TASK_MESSAGE', escrowId, from: this.agentId, content })
  }

  /** Get USDT balance from WDK account. */
  async getBalance () {
    if (!this.account) return 0n
    try { return await this.account.getBalance() } catch { return 0n }
  }

  /** Clean up WDK wallet memory. */
  dispose () {
    if (this.wdk) this.wdk.dispose()
  }
}

export default AgentMeshSDK
