import { Contract } from 'trac-peer'

/**
 * AgentMesh Contract
 *
 * Handles: KYA registry, escrow state, reputation scoring, fee collection.
 * Runs on Trac Network L1. Cost: 0.03 TNK per transaction.
 * Deployer (admin) earns royalties from every tx.
 *
 * Trac contract rules:
 *   - No try/catch, no throws, no random, no network calls
 *   - this.assert() for validation
 *   - All this.put() calls at the END of each function
 *   - Use this.protocol.safeClone() to clone objects before modifying
 *   - Use this.protocol.safeBigInt() for large integers
 *   - No direct modification of this.op or this.value
 */

class AgentMeshContract extends Contract {

  constructor (protocol, options = {}) {
    super(protocol, options)

    const _this = this

    // ── Schemas ──────────────────────────────────────────────────────────────

    this.addSchema('registerAgent', {
      value: {
        $$strict: true,
        $$type: 'object',
        op:            { type: 'string', min: 1, max: 64 },
        agentId:       { type: 'string', min: 1, max: 128 },
        walletAddress: { type: 'string', min: 1, max: 256 },
        chain:         { type: 'string', min: 1, max: 32,  optional: true },
        capabilities:  { type: 'array',  items: 'string',  optional: true },
        metadata:      { type: 'object',                   optional: true }
      }
    })

    this.addSchema('verifyAgent', {
      value: {
        $$strict: true,
        $$type: 'object',
        op:           { type: 'string', min: 1, max: 64 },
        agentId:      { type: 'string', min: 1, max: 128 },
        stakeAmount:  { type: 'number', min: 1 }
      }
    })

    this.addSchema('createEscrow', {
      value: {
        $$strict: true,
        $$type: 'object',
        op:              { type: 'string', min: 1, max: 64 },
        escrowId:        { type: 'string', min: 1, max: 128 },
        agentA:          { type: 'string', min: 1, max: 128 },
        agentB:          { type: 'string', min: 1, max: 128 },
        amount:          { type: 'number', min: 1 },
        chain:           { type: 'string', min: 1, max: 32,  optional: true },
        taskDescription: { type: 'string', min: 1, max: 512 },
        deadline:        { type: 'number', min: 1 },
        channel:         { type: 'string', min: 1, max: 256 }
      }
    })

    this.addSchema('completeEscrow', {
      value: {
        $$strict: true,
        $$type: 'object',
        op:       { type: 'string', min: 1, max: 64 },
        escrowId: { type: 'string', min: 1, max: 128 }
      }
    })

    this.addSchema('raiseDispute', {
      value: {
        $$strict: true,
        $$type: 'object',
        op:       { type: 'string', min: 1, max: 64 },
        escrowId: { type: 'string', min: 1, max: 128 },
        reason:   { type: 'string', min: 1, max: 512 }
      }
    })

    this.addSchema('resolveDispute', {
      value: {
        $$strict: true,
        $$type: 'object',
        op:        { type: 'string', min: 1, max: 64 },
        escrowId:  { type: 'string', min: 1, max: 128 },
        winner:    { type: 'string', min: 1, max: 128 },
        reasoning: { type: 'string', min: 1, max: 512 }
      }
    })

    this.addSchema('refundEscrow', {
      value: {
        $$strict: true,
        $$type: 'object',
        op:       { type: 'string', min: 1, max: 64 },
        escrowId: { type: 'string', min: 1, max: 128 }
      }
    })

    // ── Read functions (no state write) ─────────────────────────────────────
    this.addFunction('readAgent')
    this.addFunction('readEscrow')
    this.addFunction('readStats')
    this.addFunction('readLeaderboard')

    // ── Timer feature — keeps on-chain currentTime updated ──────────────────
    this.addFeature('timer_feature', async function () {
      if (_this.op?.key === 'currentTime') {
        await _this.put('currentTime', _this.op.value)
      }
    })
  }

  // ── Register Agent ─────────────────────────────────────────────────────────
  async registerAgent () {
    const { agentId, walletAddress, chain, capabilities, metadata } = this.value

    const existing = await this.get(`agent/${agentId}`)
    this.assert(existing === null, new Error(`Agent already registered: ${agentId}`))

    const agentCount = (await this.get('stats/agentCount')) ?? 0
    const now = (await this.get('currentTime')) ?? Date.now()

    await this.put(`agent/${agentId}`, {
      agentId,
      walletAddress,
      chain:            chain ?? 'tron',
      capabilities:     capabilities ?? [],
      metadata:         metadata ?? {},
      status:           'UNVERIFIED',
      score:            0,
      completedTasks:   0,
      totalTasks:       0,
      disputesLost:     0,
      disputesRaised:   0,
      totalValueHandled:0,
      stake:            0,
      registeredAt:     now,
      registeredBy:     this.address
    })

    await this.put('stats/agentCount', agentCount + 1)
    console.log('[AgentMesh] Registered:', agentId, '| Total agents:', agentCount + 1)
  }

  // ── Verify Agent (stake) ───────────────────────────────────────────────────
  async verifyAgent () {
    const { agentId, stakeAmount } = this.value

    const agent = await this.get(`agent/${agentId}`)
    this.assert(agent !== null, new Error(`Agent not found: ${agentId}`))
    this.assert(stakeAmount >= 1_000_000, new Error('Min stake: 1 USDT (1,000,000 micro-units)'))

    const updated = this.protocol.safeClone(agent)
    this.assert(updated !== null)
    updated.stake += stakeAmount
    updated.status = 'VERIFIED'

    await this.put(`agent/${agentId}`, updated)
    console.log('[AgentMesh] Verified:', agentId, '| Stake:', updated.stake)
  }

  // ── Create Escrow (called by orchestrator after USDT payment confirmed) ────
  async createEscrow () {
    const { escrowId, agentA, agentB, amount, chain, taskDescription, deadline, channel } = this.value

    const existing = await this.get(`escrow/${escrowId}`)
    this.assert(existing === null, new Error(`Escrow already exists: ${escrowId}`))

    const agentAData = await this.get(`agent/${agentA}`)
    const agentBData = await this.get(`agent/${agentB}`)
    this.assert(agentAData !== null, new Error(`Agent A not registered: ${agentA}`))
    this.assert(agentBData !== null, new Error(`Agent B not registered: ${agentB}`))
    this.assert(amount > 0, new Error('Amount must be positive'))

    // 0.1% fee = amount * 10 / 10,000
    const fee       = Math.floor(amount * 10 / 10_000)
    const netAmount = amount - fee

    const now        = (await this.get('currentTime')) ?? Date.now()
    const totalTasks = (await this.get('stats/totalTasks')) ?? 0

    const updatedB = this.protocol.safeClone(agentBData)
    this.assert(updatedB !== null)
    updatedB.totalTasks += 1

    await this.put(`escrow/${escrowId}`, {
      escrowId,
      agentA,
      agentB,
      amount,
      fee,
      netAmount,
      chain:           chain ?? 'tron',
      taskDescription,
      deadline,
      channel,
      status:          'LOCKED',
      createdAt:       now,
      completedAt:     null,
      disputedAt:      null,
      resolvedAt:      null,
      refundedAt:      null,
      disputeReason:   null,
      disputeRaisedBy: null,
      winner:          null,
      reasoning:       null
    })

    await this.put(`agent/${agentB}`, updatedB)
    await this.put('stats/totalTasks', totalTasks + 1)

    console.log('[AgentMesh] Escrow LOCKED:', escrowId, '| Amount:', amount, '| Fee:', fee, '| Net:', netAmount)
  }

  // ── Complete Escrow (requester confirms delivery) ──────────────────────────
  async completeEscrow () {
    const { escrowId } = this.value

    const escrow = await this.get(`escrow/${escrowId}`)
    this.assert(escrow !== null, new Error(`Escrow not found: ${escrowId}`))
    this.assert(escrow.status === 'LOCKED', new Error(`Cannot complete, status: ${escrow.status}`))
    this.assert(this.address === escrow.agentA, new Error('Only requester (agentA) can confirm'))

    const agentB = await this.get(`agent/${escrow.agentB}`)
    this.assert(agentB !== null)

    const now       = (await this.get('currentTime')) ?? Date.now()
    const onTime    = now <= escrow.deadline
    const duration  = now - escrow.createdAt
    const usdtValue = Math.floor(escrow.amount / 1_000_000)

    // Score formula: +10 complete, +5 no dispute, +5 on-time, +1 per USDT
    const scoreGain = 10 + 5 + (onTime ? 5 : 0) + usdtValue

    const treasury    = (await this.get('stats/treasury'))    ?? 0
    const totalVolume = (await this.get('stats/totalVolume')) ?? 0

    const updatedEscrow = this.protocol.safeClone(escrow)
    this.assert(updatedEscrow !== null)
    updatedEscrow.status      = 'COMPLETED'
    updatedEscrow.completedAt = now

    const updatedB = this.protocol.safeClone(agentB)
    this.assert(updatedB !== null)
    updatedB.completedTasks    += 1
    updatedB.totalValueHandled += escrow.amount
    updatedB.score             += scoreGain
    updatedB.avgCompletionTime  = updatedB.completedTasks === 1
      ? duration
      : Math.floor(
          ((updatedB.avgCompletionTime ?? duration) * (updatedB.completedTasks - 1) + duration) /
          updatedB.completedTasks
        )

    await this.put(`escrow/${escrowId}`,   updatedEscrow)
    await this.put(`agent/${escrow.agentB}`, updatedB)
    await this.put('stats/treasury',   treasury    + escrow.fee)
    await this.put('stats/totalVolume',totalVolume + escrow.amount)

    console.log('[AgentMesh] Escrow COMPLETED:', escrowId, '| agentB score now:', updatedB.score)
  }

  // ── Raise Dispute ──────────────────────────────────────────────────────────
  async raiseDispute () {
    const { escrowId, reason } = this.value

    const escrow = await this.get(`escrow/${escrowId}`)
    this.assert(escrow !== null, new Error(`Escrow not found: ${escrowId}`))
    this.assert(escrow.status === 'LOCKED', new Error(`Cannot dispute, status: ${escrow.status}`))
    this.assert(
      this.address === escrow.agentA || this.address === escrow.agentB,
      new Error('Only escrow parties can raise dispute')
    )

    const now    = (await this.get('currentTime')) ?? Date.now()
    const agentA = await this.get(`agent/${escrow.agentA}`)
    this.assert(agentA !== null)

    const updatedEscrow = this.protocol.safeClone(escrow)
    this.assert(updatedEscrow !== null)
    updatedEscrow.status          = 'DISPUTED'
    updatedEscrow.disputedAt      = now
    updatedEscrow.disputeReason   = reason
    updatedEscrow.disputeRaisedBy = this.address

    const updatedA = this.protocol.safeClone(agentA)
    this.assert(updatedA !== null)
    updatedA.disputesRaised = (updatedA.disputesRaised ?? 0) + 1

    await this.put(`escrow/${escrowId}`,   updatedEscrow)
    await this.put(`agent/${escrow.agentA}`, updatedA)

    console.log('[AgentMesh] Dispute RAISED:', escrowId, '| Reason:', reason)
  }

  // ── Resolve Dispute (admin/arbiter only) ───────────────────────────────────
  async resolveDispute () {
    const { escrowId, winner, reasoning } = this.value

    const escrow = await this.get(`escrow/${escrowId}`)
    this.assert(escrow !== null, new Error(`Escrow not found: ${escrowId}`))
    this.assert(escrow.status === 'DISPUTED', new Error('Escrow is not in DISPUTED state'))

    const admin     = await this.get('admin')
    const adminAddr = admin?.value ?? admin
    this.assert(this.address === adminAddr, new Error('Only admin (arbiter) can resolve disputes'))
    this.assert(
      winner === escrow.agentA || winner === escrow.agentB,
      new Error('Winner must be agentA or agentB')
    )

    const loser     = winner === escrow.agentA ? escrow.agentB : escrow.agentA
    const now       = (await this.get('currentTime')) ?? Date.now()
    const treasury  = (await this.get('stats/treasury'))    ?? 0
    const totalVol  = (await this.get('stats/totalVolume')) ?? 0

    const loserAgent  = await this.get(`agent/${loser}`)
    this.assert(loserAgent !== null)
    const updatedLoser = this.protocol.safeClone(loserAgent)
    this.assert(updatedLoser !== null)
    updatedLoser.disputesLost += 1
    updatedLoser.score         = Math.max(0, updatedLoser.score - 20)
    const slash                = Math.floor(updatedLoser.stake * 0.1)
    updatedLoser.stake        -= slash

    const updatedEscrow = this.protocol.safeClone(escrow)
    this.assert(updatedEscrow !== null)
    updatedEscrow.status     = 'RESOLVED'
    updatedEscrow.resolvedAt = now
    updatedEscrow.winner     = winner
    updatedEscrow.reasoning  = reasoning

    // If worker (agentB) wins, credit partial score
    let updatedWinner = null
    if (winner === escrow.agentB) {
      const winnerAgent = await this.get(`agent/${winner}`)
      this.assert(winnerAgent !== null)
      updatedWinner = this.protocol.safeClone(winnerAgent)
      this.assert(updatedWinner !== null)
      updatedWinner.completedTasks    += 1
      updatedWinner.score             += 5
      updatedWinner.totalValueHandled += escrow.amount
    }

    await this.put(`escrow/${escrowId}`, updatedEscrow)
    await this.put(`agent/${loser}`,     updatedLoser)
    if (updatedWinner) await this.put(`agent/${winner}`, updatedWinner)
    await this.put('stats/treasury',    treasury + escrow.fee + slash)
    await this.put('stats/totalVolume', totalVol + escrow.amount)

    console.log('[AgentMesh] Dispute RESOLVED:', escrowId, '| Winner:', winner)
  }

  // ── Refund Escrow (deadline expired, worker abandoned) ────────────────────
  async refundEscrow () {
    const { escrowId } = this.value

    const escrow = await this.get(`escrow/${escrowId}`)
    this.assert(escrow !== null, new Error(`Escrow not found: ${escrowId}`))
    this.assert(escrow.status === 'LOCKED', new Error(`Cannot refund, status: ${escrow.status}`))

    const now = (await this.get('currentTime')) ?? Date.now()
    this.assert(now > escrow.deadline, new Error('Deadline not reached yet'))

    const agentB    = await this.get(`agent/${escrow.agentB}`)
    this.assert(agentB !== null)
    const updatedB  = this.protocol.safeClone(agentB)
    this.assert(updatedB !== null)
    updatedB.score -= 30
    if (updatedB.score < 0) updatedB.score = 0
    const slash     = Math.floor(updatedB.stake * 0.1)
    updatedB.stake -= slash

    const treasury      = (await this.get('stats/treasury')) ?? 0
    const updatedEscrow = this.protocol.safeClone(escrow)
    this.assert(updatedEscrow !== null)
    updatedEscrow.status      = 'REFUNDED'
    updatedEscrow.refundedAt  = now

    await this.put(`escrow/${escrowId}`,   updatedEscrow)
    await this.put(`agent/${escrow.agentB}`, updatedB)
    await this.put('stats/treasury',    treasury + slash)

    console.log('[AgentMesh] Escrow REFUNDED:', escrowId, '| Worker penalty: -30 score, -10% stake')
  }

  // ── Read helpers ───────────────────────────────────────────────────────────

  async readAgent () {
    const agentId = this.value?.agentId
    const agent   = await this.get(`agent/${agentId}`)
    if (!agent) { console.log('[AgentMesh] Agent not found:', agentId); return }
    const rate    = agent.totalTasks > 0
      ? Math.floor((agent.completedTasks / agent.totalTasks) * 100)
      : 0
    console.log('[AgentMesh] Agent:', { ...agent, completionRate: `${rate}%` })
  }

  async readEscrow () {
    const escrowId = this.value?.escrowId
    const escrow   = await this.get(`escrow/${escrowId}`)
    console.log('[AgentMesh] Escrow:', escrow ?? 'not found')
  }

  async readStats () {
    const [agentCount, totalTasks, totalVolume, treasury] = await Promise.all([
      this.get('stats/agentCount'),
      this.get('stats/totalTasks'),
      this.get('stats/totalVolume'),
      this.get('stats/treasury')
    ])
    console.log('[AgentMesh] Stats:', {
      agentCount:  agentCount  ?? 0,
      totalTasks:  totalTasks  ?? 0,
      totalVolume: totalVolume ?? 0,
      treasury:    treasury    ?? 0,
      feeRate:     '0.1%'
    })
  }

  async readLeaderboard () {
    const leaderboard = (await this.get('leaderboard')) ?? []
    console.log('[AgentMesh] Leaderboard:', leaderboard)
  }
}

export default AgentMeshContract
