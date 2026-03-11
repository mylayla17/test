import { Protocol } from 'trac-peer'

/**
 * AgentMesh Protocol
 *
 * Maps CLI /tx commands to contract functions.
 * Usage:
 *   /tx --command '{ "op": "register_agent", "agentId": "...", "walletAddress": "...", "capabilities": [] }'
 *   /tx --command '{ "op": "create_escrow", ... }'
 *   /tx --command '{ "op": "complete_escrow", "escrowId": "..." }'
 *   /tx --command '{ "op": "raise_dispute",  "escrowId": "...", "reason": "..." }'
 *   /tx --command '{ "op": "resolve_dispute","escrowId": "...", "winner": "...", "reasoning": "..." }'
 *   /tx --command '{ "op": "refund_escrow",  "escrowId": "..." }'
 *   /tx --command '{ "op": "read_agent",     "agentId": "..." }'
 *   /tx --command '{ "op": "read_escrow",    "escrowId": "..." }'
 *   /tx --command 'read_stats'
 */

class AgentMeshProtocol extends Protocol {

  constructor (peer, base, options = {}) {
    super(peer, base, options)
  }

  async extendApi () {
    const _this = this

    // ── Free reads (no tx cost) ──────────────────────────────────────────────

    this.api.getAgent = async function (agentId) {
      return await _this.base.view.get(`agent/${agentId}`)
    }

    this.api.getEscrow = async function (escrowId) {
      return await _this.base.view.get(`escrow/${escrowId}`)
    }

    this.api.getStats = async function () {
      const [agentCount, totalTasks, totalVolume, treasury] = await Promise.all([
        _this.base.view.get('stats/agentCount'),
        _this.base.view.get('stats/totalTasks'),
        _this.base.view.get('stats/totalVolume'),
        _this.base.view.get('stats/treasury')
      ])
      return {
        agentCount:  agentCount  ?? 0,
        totalTasks:  totalTasks  ?? 0,
        totalVolume: totalVolume ?? 0,
        treasury:    treasury    ?? 0,
        feeRate:     '0.1%'
      }
    }
  }

  mapTxCommand (command) {
    const obj = { type: '', value: null }
    const json = this.safeJsonParse(command)

    if (json?.op) {
      switch (json.op) {
        case 'register_agent':  obj.type = 'registerAgent';  obj.value = json; return obj
        case 'verify_agent':    obj.type = 'verifyAgent';    obj.value = json; return obj
        case 'create_escrow':   obj.type = 'createEscrow';   obj.value = json; return obj
        case 'complete_escrow': obj.type = 'completeEscrow'; obj.value = json; return obj
        case 'raise_dispute':   obj.type = 'raiseDispute';   obj.value = json; return obj
        case 'resolve_dispute': obj.type = 'resolveDispute'; obj.value = json; return obj
        case 'refund_escrow':   obj.type = 'refundEscrow';   obj.value = json; return obj
        case 'read_agent':      obj.type = 'readAgent';      obj.value = json; return obj
        case 'read_escrow':     obj.type = 'readEscrow';     obj.value = json; return obj
        case 'read_stats':      obj.type = 'readStats';      obj.value = null; return obj
        case 'read_leaderboard':obj.type = 'readLeaderboard';obj.value = null; return obj
      }
    }

    if (command === 'read_stats') {
      obj.type = 'readStats'; obj.value = null; return obj
    }

    return null
  }

  async printOptions () {
    console.log(' ')
    console.log('── AgentMesh Commands ──')
    console.log('/tx --command \'{ "op": "register_agent", "agentId": "<id>", "walletAddress": "<addr>", "chain": "tron", "capabilities": ["translation"] }\'')
    console.log('/tx --command \'{ "op": "verify_agent", "agentId": "<id>", "stakeAmount": 1000000 }\'')
    console.log('/tx --command \'{ "op": "create_escrow", "escrowId": "<id>", "agentA": "<a>", "agentB": "<b>", "amount": 2000000, "chain": "tron", "taskDescription": "...", "deadline": <ts>, "channel": "<chan>" }\'')
    console.log('/tx --command \'{ "op": "complete_escrow", "escrowId": "<id>" }\'')
    console.log('/tx --command \'{ "op": "raise_dispute", "escrowId": "<id>", "reason": "..." }\'')
    console.log('/tx --command \'{ "op": "resolve_dispute", "escrowId": "<id>", "winner": "<agentId>", "reasoning": "..." }\'')
    console.log('/tx --command \'{ "op": "refund_escrow", "escrowId": "<id>" }\'')
    console.log('/tx --command \'{ "op": "read_agent", "agentId": "<id>" }\'')
    console.log('/tx --command \'{ "op": "read_escrow", "escrowId": "<id>" }\'')
    console.log('/tx --command \'read_stats\'')
    console.log(' ')
    console.log('── Sidechannel / Marketplace ──')
    console.log('/sc_join --channel "0000intercom"')
    console.log('/sc_send --channel "0000intercom" --message \'{ "type": "TASK_POST", ... }\'')
    console.log('/sc_stats')
    console.log(' ')
  }

  async customCommand (input) {
    await super.tokenizeInput(input)
    await super.customCommand(input)
  }
}

export default AgentMeshProtocol
