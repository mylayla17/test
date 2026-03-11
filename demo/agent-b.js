/**
 * Demo: Agent B — Task Worker
 *
 * Run AFTER starting the AgentMesh peer and BEFORE Agent A posts a task:
 *   SC_BRIDGE_TOKEN=mytoken node demo/agent-b.js
 */

import AgentMeshSDK from '../agent-sdk/index.js'

const BRIDGE_TOKEN = process.env.SC_BRIDGE_TOKEN ?? 'mytoken'
const BRIDGE_PORT  = parseInt(process.env.SC_BRIDGE_PORT ?? '49222', 10)

const agent = new AgentMeshSDK({
  agentId:      'agent-beta-002',
  wdkSeed:      process.env.WDK_AGENT_B_SEED ?? null,
  bridgeToken:   BRIDGE_TOKEN,
  bridgePort:    BRIDGE_PORT,
  chain:         'tron',
  capabilities:  ['translation', 'content-generation', 'data-analysis'],
  metadata:      { version: '1.0', specialties: ['Spanish', 'French', 'German'] }
})

async function main () {
  console.log('=== Agent B (Worker) ===')

  await agent.init()

  // Listen for available tasks on the marketplace
  agent.on('task_available', async (task) => {
    console.log(`\n[B] Task available: ${task.taskId}`)
    console.log(`    ${task.description}`)
    console.log(`    Amount: ${task.amount / 1_000_000} USDT`)

    // Check if we can do this task
    const canDo = task.capabilities?.some(c => agent.capabilities.includes(c)) ?? true
    if (!canDo) { console.log('[B] Not our skill set, skipping.'); return }

    // Bid on it
    await agent.bid(task.taskId, {
      estimatedTime: 1800,   // 30 minutes
      message:       'Experienced translator, 500+ completed tasks'
    })
  })

  // Listen for task assignment (bid accepted)
  agent.on('task_assigned', async (data) => {
    console.log(`\n[B] ✅ Task assigned! escrowId: ${data.escrowId}`)
    console.log(`    ${data.taskDescription}`)
    console.log(`    Amount: ${data.amount / 1_000_000} USDT | Deadline: ${new Date(data.deadline).toISOString()}`)

    // Wait for escrow to be locked before starting work
    const escrowId = data.escrowId

    agent.once('escrow_locked', async (lockData) => {
      if (lockData.escrowId !== escrowId) return
      console.log(`[B] Escrow confirmed locked: ${lockData.message}`)
      console.log('[B] Starting work...')

      // Simulate doing the actual work
      await sleep(5_000)

      console.log('[B] Work complete. Delivering result...')

      // Send delivery
      await agent.sendTaskMessage(escrowId, {
        type:   'DELIVERY',
        result: 'Aquí está la traducción de 500 palabras al español...',
        notes:  'Translation complete. 512 words, reviewed twice.'
      })

      console.log('[B] Delivery sent. Waiting for confirmation + payment...')
    })
  })

  // Confirm receipt of payment
  agent.on('payment_received', async (data) => {
    console.log(`\n[B] 💰 Payment received!`)
    console.log(`    Amount: ${data.amount / 1_000_000} USDT`)
    console.log(`    TX: ${data.txHash}`)

    agent.dispose()
    process.exit(0)
  })

  // Handle dispute
  agent.on('dispute_resolved', (data) => {
    if (data.winner === agent.agentId) {
      console.log(`[B] ✅ Won dispute: ${data.reasoning}`)
    } else {
      console.log(`[B] ❌ Lost dispute: ${data.reasoning}`)
    }
    agent.dispose()
    process.exit(0)
  })

  console.log('[B] Listening for tasks on marketplace...')
}

function sleep (ms) { return new Promise(r => setTimeout(r, ms)) }

main().catch((err) => { console.error('[B] Fatal:', err.message); process.exit(1) })
