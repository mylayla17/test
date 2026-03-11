/**
 * Demo: Agent A — Task Requester
 *
 * Run AFTER starting the AgentMesh peer:
 *   pear run . --peer-store-name admin ... --sc-bridge 1 --sc-bridge-token mytoken
 *
 * Then:
 *   SC_BRIDGE_TOKEN=mytoken node demo/agent-a.js
 */

import AgentMeshSDK from '../agent-sdk/index.js'

const BRIDGE_TOKEN = process.env.SC_BRIDGE_TOKEN ?? 'mytoken'
const BRIDGE_PORT  = parseInt(process.env.SC_BRIDGE_PORT ?? '49222', 10)

const agent = new AgentMeshSDK({
  agentId:     'agent-alpha-001',
  wdkSeed:     process.env.WDK_AGENT_A_SEED ?? null,   // set to real seed for actual payment
  bridgeToken:  BRIDGE_TOKEN,
  bridgePort:   BRIDGE_PORT,
  chain:        'tron',
  capabilities: ['task-requester', 'data-analysis'],
  metadata:     { version: '1.0', runtime: 'node' }
})

async function main () {
  console.log('=== Agent A (Requester) ===')

  await agent.init()

  // Listen for assigned tasks (unlikely for requester, but good practice)
  agent.on('task_assigned', (data) => {
    console.log('[A] Task assigned:', data.escrowId)
  })

  agent.on('escrow_locked', (data) => {
    console.log('[A] ✅ Escrow locked:', data.message)
  })

  agent.on('payment_received', (data) => {
    console.log('[A] Unexpected payment received:', data)
  })

  agent.on('dispute_resolved', (data) => {
    console.log('[A] Dispute resolved:', data.reasoning)
  })

  // Wait a moment for Agent B to come online
  await sleep(3_000)

  console.log('\n[A] Posting task...')

  const bids = await agent.postTask({
    description:  'Translate 500 words of English text to Spanish',
    amount:       2_000_000,             // 2 USDT (in micro-units: 2 * 10^6)
    deadline:     Date.now() + 3_600_000, // 1 hour from now
    requiredScore:0,
    capabilities: ['translation'],
    bidWindowMs:  20_000                 // wait 20 seconds for bids
  })

  if (bids.length === 0) {
    console.log('[A] No bids received. Exiting.')
    agent.dispose()
    process.exit(0)
  }

  // After acceptBid, wait for ESCROW_LOCKED
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 60_000)
    agent.once('escrow_locked', (data) => {
      clearTimeout(t)
      console.log('[A] Escrow locked! Waiting for Agent B to deliver...')
      resolve(data)
    })
  })

  // Simulate waiting for task completion (Agent B sends result)
  agent.on('task_message', async (data) => {
    if (data.content?.type === 'DELIVERY') {
      console.log('[A] Received delivery from Agent B:', data.content.result)
      const escrowId = data.escrowId

      // Confirm task → triggers USDT release
      await agent.confirmTask(escrowId)
      console.log('[A] Task confirmed. Payment released.')

      agent.dispose()
      process.exit(0)
    }
  })

  // Safety timeout — raise dispute if no delivery in 45 seconds
  setTimeout(async () => {
    const tasks = [...agent.activeTasks.keys()]
    if (tasks.length > 0) {
      console.log('[A] Timeout — raising dispute...')
      await agent.raiseDispute(tasks[0], 'No delivery received within expected time')
    }
  }, 45_000)

  console.log('[A] Waiting for Agent B delivery...')
}

function sleep (ms) { return new Promise(r => setTimeout(r, ms)) }

main().catch((err) => { console.error('[A] Fatal:', err.message); process.exit(1) })
