import { afterEach, assert, describe, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { AppRegistrationClient } from './feishu/registration'
import type { FeishuClient, FeishuMessageHandler, FeishuStatusHandler } from './feishu/types'
import type { BotConnectionSnapshot } from './types'
import * as workerModule from './worker'

class StubFeishuClient implements FeishuClient {
  private status: BotConnectionSnapshot
  private onStatus?: FeishuStatusHandler

  constructor(botOpenId = 'ou_stub_bot') {
    this.status = { state: 'offline', since: 0, botOpenId, botInfoStatus: 'ok', botInfoRetryCount: 0 }
  }

  async start(_onMessage: FeishuMessageHandler, onStatus?: FeishuStatusHandler): Promise<void> {
    this.onStatus = onStatus
    this.status = { ...this.status, state: 'connected', since: Date.now() }
    this.onStatus?.(this.getStatus())
  }

  async stop(): Promise<void> {
    this.status = { ...this.status, state: 'offline', since: Date.now() }
    this.onStatus?.(this.getStatus())
  }

  getStatus(): BotConnectionSnapshot {
    return { ...this.status }
  }

  async refreshBotInfo() {
    return { openId: this.status.botOpenId }
  }
  async addReaction() {
    return 'rx_1'
  }
  async deleteReaction() {}
  async replyCard() {
    return { messageId: 'om_r1', repliedInThread: false }
  }
  async patchCard() {}
  async replyText() {
    return { messageId: 'om_t1', repliedInThread: false }
  }
  async sendCard() {
    return { messageId: 'om_s1' }
  }
  async getMessage() {
    return []
  }
}

let worker: TestWorker | undefined

afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
  workerModule.setWorkerTestOverrides(null)
})

describe('worker activation, RPCs, commands, and registration', () => {
  test('manages multi-bot CRUD, pairing, commands, and statusBar with zero host refusals', async () => {
    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () => new StubFeishuClient(),
      dispatcher: { dispatch: async () => ({ accepted: true, statusCode: 200 }) }
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
    })
    worker = await mountWorker(workerModule, { host })

    const initial = await worker.request('bridge.getSnapshot')
    assert.equal(initial.bots.length, 0)

    // Create bot 1
    const afterCreate = await worker.request('bot.create', {
      name: 'Coder',
      appId: 'cli_coder',
      appSecret: 'super_secret_coder',
      targetBot: 'CoderBot',
      webhookUrl: 'https://hooks.local/secret-coder-token'
    })
    assert.equal(afterCreate.bots.length, 1)
    assert.equal(afterCreate.bots[0].connection.state, 'connected')
    assert.equal(afterCreate.bots[0].hasAppSecret, true)
    assert.equal(afterCreate.bots[0].webhookConfigured, true)
    assert.ok(!JSON.stringify(afterCreate).includes('super_secret_coder'))
    assert.ok(!JSON.stringify(afterCreate).includes('secret-coder-token'))

    const botId = afterCreate.bots[0].id

    // Update bot 1
    const afterUpdate = await worker.request('bot.update', {
      botId,
      groupReplyMode: 'owner-dm',
      allowedChatIds: 'oc_grp_1'
    })
    assert.equal(afterUpdate.bots[0].groupReplyMode, 'owner-dm')
    assert.deepEqual(afterUpdate.bots[0].allowedChatIds, ['oc_grp_1'])

    // Generate pairing code & revoke
    const pair = await worker.request('owner.generateCode', { botId })
    assert.match(pair.code, /^\d{6}$/)
    assert.equal(pair.snapshot.bots[0].ownerPairing.pendingCode?.code, pair.code)

    const afterRevoke = await worker.request('owner.revoke', { botId })
    assert.equal(afterRevoke.bots[0].ownerPairing.pendingCode, undefined)

    // Commands
    const statusText = await worker.command('feishu-bots.status')
    assert.ok(typeof statusText === 'string' && statusText.includes('1/1 bots online'))

    const reconnectText = await worker.command('feishu-bots.reconnect')
    assert.ok(typeof reconnectText === 'string' && reconnectText.includes('1/1 online'))

    const pairCmd = await worker.command('feishu-bots.generate-pairing-code', { botId })
    assert.ok(typeof pairCmd === 'string' && pairCmd.includes('/pair '))

    // Disconnect & Delete
    const afterDisc = await worker.request('bot.disconnect', { botId })
    assert.equal(afterDisc.bots[0].connection.state, 'offline')

    const afterDel = await worker.request('bot.delete', { botId })
    assert.equal(afterDel.bots.length, 0)

    assert.ok(worker.host.callsOf('statusBar.update').length > 0)
    assert.deepEqual(worker.refusals, [])
  })

  test('completes one-click registration, stores secret, prebinds owner, and connects bot', async () => {
    let poll = 0
    const regClient = new AppRegistrationClient({
      sleep: async () => undefined,
      fetchImpl: (async () => {
        poll++
        if (poll === 1) {
          return new Response(
            JSON.stringify({
              device_code: 'dev_1234',
              user_code: 'USER99',
              verification_uri_complete: 'https://open.feishu.cn/page/launcher?user_code=USER99',
              expire_in: 300,
              interval: 1
            })
          )
        }
        return new Response(
          JSON.stringify({
            client_id: 'cli_oneclick',
            client_secret: 'sec_oneclick_xyz',
            user_info: { open_id: 'ou_creator_oneclick', tenant_brand: 'feishu' }
          })
        )
      }) as typeof fetch
    })

    workerModule.setWorkerTestOverrides({
      runtimeFilePath: null,
      clientFactory: () => new StubFeishuClient(),
      registrationClient: regClient
    })

    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      settings: { callbackPort: 0, requestTimeoutSec: 300, autoConnect: true }
    })
    worker = await mountWorker(workerModule, { host })

    const reg = await worker.request('registration.start', { name: 'QuickBot', targetBot: 'QuickOrca' })
    assert.equal(reg.state, 'waiting')
    assert.ok(reg.verificationUrl?.includes('USER99'))

    for (let i = 0; i < 30; i++) {
      const snap = await worker.request('bridge.getSnapshot')
      if (snap.registration.state === 'succeeded') break
      await new Promise((r) => setTimeout(r, 15))
    }

    const finalSnap = await worker.request('bridge.getSnapshot')
    assert.equal(finalSnap.registration.state, 'succeeded')
    assert.equal(finalSnap.bots.length, 1)
    assert.equal(finalSnap.bots[0].appId, 'cli_oneclick')
    assert.equal(finalSnap.bots[0].ownerStatus, 'awaiting_first_dm')
    assert.equal(finalSnap.bots[0].connection.state, 'connected')
    assert.ok(!JSON.stringify(finalSnap).includes('sec_oneclick_xyz'))
    assert.deepEqual(worker.refusals, [])
  })
})
