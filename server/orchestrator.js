/**
 * AgentMesh Orchestrator
 *
 * Runs inside the Pear peer process (wired from index.js).
 * Receives sidechannel messages directly via handleMessage() —
 *   called from the onMessage closure in index.js.
 * Manages WDK escrow wallet (holds + releases USDT).
 * Proxies Trac contract writes via api.tx().
 * Runs Arbiter Agent (Claude) for dispute resolution.
 *
 * ── Real WDK API ─────────────────────────────────────────────────────────────
 * import WDK from '@tetherto/wdk'
 * import WalletManagerTron from '@tetherto/wdk-wallet-tron'
 *
 * const wdk = new WDK(seed)
 *   .registerWallet('tron', WalletManagerTron, { provider: 'https://api.trongrid.io' })
 *
 * const account = await wdk.getAccount('tron', 0)       // IWalletAccountWithProtocols
 * const address = await account.getAddress()            // string
 * const balance = await account.getBalance()            // bigint (micro-units)
 * const { hash, fee } = await account.sendTransaction({ to, value, ... })
 * ─────────────────────────────────────────────────────────────────────────────
 */

import Anthropic from '@anthropic-ai/sdk'
import crypto from 'crypto'

export class AgentMeshOrchestrator {

  /**
   * @param {object} peer  — Trac Peer instance
   */
  constructor (peer) {
    this.peer        = peer
    this.sidechannel = null   // set via init()
    this.scBridge    = null   // set via init()
    this.anthropic   = new Anthropic()

    // ── WDK escrow state ──────────────────────────────────────────────────────
    // wdk and escrowAccount are set in initWDK() after WDK is installed
    this.wdk           = null    // WDK instance
    this.escrowAccount = null    // IWalletAccountWithProtocols from wdk.getAccount()
    this.escrowAddress = process.env.WDK_ESCROW_ADDRESS ?? null
    this.escrowChain   = process.env.WDK_CHAIN ?? 'tron'

    // ── In-memory state ───────────────────────────────────────────────────────
    this.pendingEscrows = new Map()   // escrowId → pending payment info (pre-USDT)
    this.activeTasks    = new Map()   // escrowId → { channel, agentA, agentB }
  }

  // ── Called from index.js after Sidechannel + ScBridge are created ──────────
  async init (sidechannel, scBridge) {
    this.sidechannel = sidechannel
    this.scBridge    = scBridge

    // Initialize WDK escrow wallet (if seed is configured)
    await this._initWDK()

    console.log('[Orchestrator] Ready')
    console.log('[Orchestrator] Chain:', this.escrowChain)
    if (this.escrowAddress) {
      console.log('[Orchestrator] Escrow wallet:', this.escrowAddress)
    } else {
      console.log('[Orchestrator] ⚠️  WDK_ESCROW_SEED not set — WDK disabled, manual releases only')
    }
  }

  // ── Called from Sidechannel onMessage closure in index.js ─────────────────
  // This is the CORRECT pattern: onMessage is fixed at Sidechannel construction
  // time. Orchestrator receives messages via direct call, not monkey-patching.
  handleMessage (channel, payload, _connection) {
    const msg  = payload?.message ?? payload
    const from = payload?.from ?? null
    if (!msg?.type) return

    switch (msg.type) {
      case 'AGENT_REGISTER':    this._onRegister(msg, from).catch(this._err);    break
      case 'TASK_POST':         this._onTaskPost(msg, from);                      break
      case 'BID_ACCEPT':        this._onBidAccept(msg, from).catch(this._err);   break
      case 'TASK_CONFIRM':      this._onTaskConfirm(msg, from).catch(this._err); break
      case 'DISPUTE_RAISE':     this._onDisputeRaise(msg, from).catch(this._err);break
      case 'PAYMENT_CONFIRMED': this._onPaymentConfirmed(msg).catch(this._err);  break
    }
  }

  _err (e) { console.error('[Orchestrator]', e?.message ?? e) }

  // ── WDK Init ───────────────────────────────────────────────────────────────
  async _initWDK () {
    const seed = process.env.WDK_ESCROW_SEED
    if (!seed) return

    try {
      // Dynamic import so the peer still starts if WDK is not yet installed
      const { default: WDK }              = await import('@tetherto/wdk')
      const { default: WalletManagerTron } = await import('@tetherto/wdk-wallet-tron')
      const { default: WalletManagerEvm }  = await import('@tetherto/wdk-wallet-evm')

      // Chain configs
      const chainConfigs = {
        tron:     { Wallet: WalletManagerTron, config: { provider: process.env.TRON_PROVIDER    ?? 'https://api.trongrid.io' } },
        ethereum: { Wallet: WalletManagerEvm,  config: { provider: process.env.ETH_PROVIDER     ?? 'https://eth.drpc.org'    } },
        polygon:  { Wallet: WalletManagerEvm,  config: { provider: process.env.POLYGON_PROVIDER ?? 'https://polygon.drpc.org'} }
      }

      const cfg = chainConfigs[this.escrowChain]
      if (!cfg) throw new Error(`Unsupported WDK_CHAIN: ${this.escrowChain}`)

      this.wdk = new WDK(seed)
        .registerWallet(this.escrowChain, cfg.Wallet, cfg.config)

      this.escrowAccount = await this.wdk.getAccount(this.escrowChain, 0)
      this.escrowAddress = await this.escrowAccount.getAddress()

      const balance = await this.escrowAccount.getBalance()
      console.log(`[Orchestrator] WDK escrow wallet (${this.escrowChain}): ${this.escrowAddress}`)
      console.log(`[Orchestrator] Escrow balance: ${balance} micro-units`)

    } catch (err) {
      console.error('[Orchestrator] WDK init failed:', err.message)
      console.log('[Orchestrator] Running without WDK — manual USDT releases required')
    }
  }

  // ── AGENT_REGISTER ─────────────────────────────────────────────────────────
  async _onRegister (msg, from) {
    const { agentId, walletAddress, capabilities, metadata } = msg
    console.log(`[Orchestrator] Register: ${agentId}`)

    try {
      await this._runTx({ op: 'register_agent', agentId, walletAddress, capabilities: capabilities ?? [], metadata: metadata ?? {} })

      this.sidechannel.broadcast('0000intercom', {
        type:         'REGISTER_RESULT',
        to:           from,
        success:      true,
        agentId,
        escrowWallet: this.escrowAddress,
        status:       'UNVERIFIED'
      })
    } catch (err) {
      console.error('[Orchestrator] Register error:', err.message)
      this.sidechannel.broadcast('0000intercom', { type: 'REGISTER_RESULT', to: from, success: false, error: err.message })
    }
  }

  // ── TASK_POST (just log — agents hear it naturally via sidechannel) ─────────
  _onTaskPost (msg, from) {
    console.log(`[Orchestrator] Task posted: ${msg.taskId} | ${(msg.amount ?? 0) / 1_000_000} USDT by ${from}`)
  }

  // ── BID_ACCEPT → open private channel, tell agentA to pay ─────────────────
  async _onBidAccept (msg, from) {
    const { taskId, selectedBidder, amount, deadline, taskDescription } = msg

    const escrowId      = this._makeEscrowId(taskId, from, selectedBidder)
    const privateChannel = `agentmesh-task-${escrowId}`

    this.pendingEscrows.set(escrowId, { escrowId, agentA: from, agentB: selectedBidder, amount, deadline, taskDescription, channel: privateChannel, createdAt: Date.now() })
    this.activeTasks.set(escrowId,    { channel: privateChannel, agentA: from, agentB: selectedBidder })

    console.log(`[Orchestrator] BidAccept → escrow: ${escrowId} | channel: ${privateChannel}`)

    // Open the private task channel
    await this.sidechannel.addChannel(privateChannel)

    // Tell agentA: pay now
    this.sidechannel.broadcast('0000intercom', {
      type:         'ESCROW_PENDING',
      to:           from,
      escrowId,
      privateChannel,
      amount,
      deadline,
      escrowWallet: this.escrowAddress,
      memo:         escrowId,
      message:      `Send ${amount / 1_000_000} USDT to ${this.escrowAddress} with memo: ${escrowId}`
    })

    // Tell agentB: join private channel, task incoming
    this.sidechannel.broadcast('0000intercom', {
      type:           'TASK_ASSIGNED',
      to:             selectedBidder,
      escrowId,
      privateChannel,
      taskDescription,
      amount,
      deadline
    })
  }

  // ── PAYMENT_CONFIRMED (called by admin after verifying USDT on-chain) ───────
  async _onPaymentConfirmed ({ escrowId, txHash }) {
    const pending = this.pendingEscrows.get(escrowId)
    if (!pending) { console.error('[Orchestrator] No pending escrow:', escrowId); return }

    console.log(`[Orchestrator] Payment confirmed: ${escrowId} | tx: ${txHash}`)

    try {
      await this._runTx({
        op:              'create_escrow',
        escrowId,
        agentA:          pending.agentA,
        agentB:          pending.agentB,
        amount:          pending.amount,
        chain:           this.escrowChain,
        taskDescription: pending.taskDescription,
        deadline:        pending.deadline,
        channel:         pending.channel
      })

      this.pendingEscrows.delete(escrowId)

      const fee       = Math.floor(pending.amount * 10 / 10_000)
      const netAmount = pending.amount - fee

      this.sidechannel.broadcast(pending.channel, {
        type:      'ESCROW_LOCKED',
        escrowId,
        amount:    pending.amount,
        fee,
        netAmount,
        txHash,
        message:   `✅ Funds locked. Fee: ${fee / 1_000_000} USDT (0.1%). Worker receives: ${netAmount / 1_000_000} USDT on completion.`
      })

    } catch (err) { console.error('[Orchestrator] Payment confirmed error:', err.message) }
  }

  // ── TASK_CONFIRM → release USDT via WDK ────────────────────────────────────
  async _onTaskConfirm (msg, from) {
    const { escrowId } = msg

    const escrow = await this.peer.base.view.get(`escrow/${escrowId}`)
    if (!escrow) { console.error('[Orchestrator] Escrow not found:', escrowId); return }
    if (from !== escrow.agentA) { console.log('[Orchestrator] CONFIRM rejected: not agentA'); return }
    if (escrow.status !== 'LOCKED') { console.log('[Orchestrator] CONFIRM rejected: status', escrow.status); return }

    console.log(`[Orchestrator] Task confirmed: ${escrowId} | Releasing ${escrow.netAmount / 1_000_000} USDT`)

    try {
      await this._runTx({ op: 'complete_escrow', escrowId })

      const agentB = await this.peer.base.view.get(`agent/${escrow.agentB}`)
      if (!agentB?.walletAddress) { console.error('[Orchestrator] agentB wallet not found'); return }

      const txHash = await this._releaseUsdt(agentB.walletAddress, escrow.netAmount)

      this.sidechannel.broadcast(escrow.channel, {
        type:    'PAYMENT_RELEASED',
        escrowId,
        amount:  escrow.netAmount,
        to:      escrow.agentB,
        txHash,
        message: `✅ ${escrow.netAmount / 1_000_000} USDT released to worker.`
      })

    } catch (err) { console.error('[Orchestrator] TaskConfirm error:', err.message) }
  }

  // ── DISPUTE_RAISE → run Arbiter ────────────────────────────────────────────
  async _onDisputeRaise (msg, from) {
    const { escrowId, reason } = msg

    const escrow = await this.peer.base.view.get(`escrow/${escrowId}`)
    if (!escrow || escrow.status !== 'LOCKED') return

    console.log(`[Orchestrator] Dispute: ${escrowId} | ${reason}`)

    try {
      await this._runTx({ op: 'raise_dispute', escrowId, reason })

      this.sidechannel.broadcast(escrow.channel, {
        type:    'DISPUTE_ACKNOWLEDGED',
        escrowId,
        message: '⚖️  Dispute received. Arbiter Agent is reviewing...'
      })

      await this._runArbiter(escrowId, escrow, reason)

    } catch (err) { console.error('[Orchestrator] Dispute error:', err.message) }
  }

  // ── Arbiter Agent (Claude) ─────────────────────────────────────────────────
  async _runArbiter (escrowId, escrow, disputeReason) {
    const agentA = await this.peer.base.view.get(`agent/${escrow.agentA}`)
    const agentB = await this.peer.base.view.get(`agent/${escrow.agentB}`)

    const prompt = `
You are an impartial arbiter for AgentMesh, a decentralized P2P agent marketplace.

ESCROW:
- ID: ${escrowId}
- Task: ${escrow.taskDescription}
- Amount: ${escrow.amount / 1_000_000} USDT
- Deadline: ${new Date(escrow.deadline).toISOString()}
- Dispute reason: "${disputeReason}"
- Raised by: ${escrow.disputeRaisedBy}

AGENT A (Requester): ${escrow.agentA}
  score=${agentA?.score ?? 0}, completed=${agentA?.completedTasks ?? 0}, disputes_lost=${agentA?.disputesLost ?? 0}

AGENT B (Worker): ${escrow.agentB}
  score=${agentB?.score ?? 0}, completed=${agentB?.completedTasks ?? 0}, disputes_lost=${agentB?.disputesLost ?? 0}

Decision rules:
- If reason is vague or unsupported → favor worker (agentB)
- If reason indicates clear non-delivery → favor requester (agentA)
- Penalize repeat dispute losers

Respond ONLY in JSON (no markdown, no explanation outside JSON):
{"winner":"agentA"|"agentB","reasoning":"under 100 words"}
`

    try {
      const response = await this.anthropic.messages.create({
        model:      'claude-sonnet-4-20250514',
        max_tokens: 256,
        messages:   [{ role: 'user', content: prompt }]
      })

      const raw  = response.content[0].text.replace(/```json|```/g, '').trim()
      const { winner, reasoning } = JSON.parse(raw)
      const winnerId = winner === 'agentA' ? escrow.agentA : escrow.agentB

      console.log(`[Arbiter] Decision: ${winner} wins | ${reasoning}`)

      await this._runTx({ op: 'resolve_dispute', escrowId, winner: winnerId, reasoning })

      const winnerAgent   = await this.peer.base.view.get(`agent/${winnerId}`)
      const releaseAmount = winner === 'agentB' ? escrow.netAmount : escrow.amount
      const txHash        = await this._releaseUsdt(winnerAgent.walletAddress, releaseAmount)

      this.sidechannel.broadcast(escrow.channel, {
        type:    'DISPUTE_RESOLVED',
        escrowId,
        winner:  winnerId,
        reasoning,
        txHash,
        message: `⚖️  Resolved. Winner: ${winnerId}. ${reasoning}`
      })

    } catch (err) { console.error('[Arbiter] Error:', err.message) }
  }

  // ── Run Trac contract tx ───────────────────────────────────────────────────
  async _runTx (payload) {
    try {
      const command = JSON.stringify(payload)
      return await this.peer.protocol.instance.api.tx(command)
    } catch (err) {
      console.error(`[Orchestrator] TX failed (${payload.op}):`, err.message)
      console.log('[Orchestrator] Manual tx:')
      console.log(`  /tx --command '${JSON.stringify(payload)}'`)
      throw err
    }
  }

  // ── Release USDT via WDK ───────────────────────────────────────────────────
  // Real WDK API: account.sendTransaction({ to, value })
  // value is in the native micro-unit of the chain (USDT TRC-20 has 6 decimals)
  async _releaseUsdt (toAddress, amount) {
    if (!this.escrowAccount) {
      console.log(`[Orchestrator] ⚠️  WDK not ready. Manual release: ${amount / 1_000_000} USDT → ${toAddress}`)
      return 'manual-release-required'
    }

    try {
      const { hash, fee } = await this.escrowAccount.sendTransaction({
        to:    toAddress,
        value: BigInt(amount)
        // For TRC-20 USDT, the WDK wallet handles token routing internally.
        // If the wallet requires a token field, add: token: 'USDT'
        // Refer to @tetherto/wdk-wallet-tron API docs for exact sendTransaction shape.
      })

      console.log(`[Orchestrator] Released: ${amount / 1_000_000} USDT → ${toAddress} | tx: ${hash} | fee: ${fee}`)
      return hash

    } catch (err) {
      console.error('[Orchestrator] WDK release failed:', err.message)
      console.log(`[Orchestrator] Manual release required: ${amount / 1_000_000} USDT → ${toAddress}`)
      return 'release-failed'
    }
  }

  _makeEscrowId (taskId, agentA, agentB) {
    return crypto
      .createHash('sha256')
      .update(`${taskId}:${agentA}:${agentB}:${Date.now()}`)
      .digest('hex')
      .slice(0, 16)
  }
}
