import { assert, describe, test } from 'orca/testing'
import { createUpdater, latestCompatible, newerVersion, runUpdate, updateFeed, updateOutcome } from './plugin-update'

describe('Plugin updates', () => {
  test('compares stable versions numerically and ignores build metadata', () => {
    assert.equal(newerVersion('1.9.9', 'v1.10.0'), '1.10.0')
    assert.equal(newerVersion('1.9.9', '2.0.0+build.1'), '2.0.0')
    assert.equal(newerVersion('1.9.9', '1.9.10'), '1.9.10')
    for (const candidate of ['1.9.9+new', '1.8.99', '2.0.0-rc.1', '01.10.0', '2.0', '2x0x0', '2.0.0+_', null]) {
      assert.equal(newerVersion('1.9.9', candidate), undefined)
    }
    assert.equal(newerVersion('unknown', '2.0.0'), undefined)
  })

  test('uses only the matching catalog or upstream release feed', () => {
    const git = { kind: 'git', url: 'https://github.com/yakwu/orca-feishu-bots.git' }
    const marketplace = { url: 'https://github.com/stablyai/orca-community-plugins.git', ref: 'main' }
    assert.ok(updateFeed({ kind: 'marketplace', marketplace })?.endsWith('/orca-catalog.json'))
    assert.ok(updateFeed({ ...git, ref: 'refs/tags/v1.0.0' })?.endsWith('/git/matching-refs/tags/'))
    assert.ok(updateFeed({ ...git, ref: 'v1.0.0' }))
    for (const ref of ['a'.repeat(40), 'main', 'v1.2.3-rc', undefined]) {
      assert.equal(updateFeed({ ...git, ref }), undefined)
    }
    assert.equal(updateFeed({ kind: 'local-path' }), undefined)
    assert.equal(updateFeed({ ...git, url: 'https://github.com/other/fork', ref: 'v1.0.0' }), undefined)
    assert.equal(updateFeed({ kind: 'marketplace', marketplace: { ...marketplace, ref: 'dev' } }), undefined)
  })

  test('selects the highest stable tag and the highest compatible catalog release', () => {
    const releases = [
      { version: 'v1.12.0', minimumOrca: '1.4.313' },
      { version: 'v1.11.0', minimumOrca: '1.4.312' },
      { version: 'v2.0.0-rc.1' },
      { version: '1.9.0' }
    ]
    assert.equal(latestCompatible('1.0.0', releases, '1.4.312'), '1.11.0')
    assert.equal(latestCompatible('1.0.0', releases, 'unknown'), '1.9.0')
    assert.equal(latestCompatible('1.9.0', releases, '1.4.311'), undefined)
    const tags = releases.map(({ version }) => ({ version }))
    assert.equal(latestCompatible('1.0.0', tags.reverse()), '1.12.0')
  })

  test('aborts an in-flight check on disposal and discards a late result', async () => {
    let aborted = false
    let changes = 0
    const updater = createUpdater(() => { changes++ }, async (_, signal) => {
      signal.addEventListener('abort', () => { aborted = true })
      return '1.0.0'
    })
    const pending = updater.refresh('.')
    updater.stop()
    await pending
    assert.equal(aborted, true)
    assert.equal(changes, 0)
    assert.equal(updater.state, undefined)
  })

  test('distinguishes CLI results and suppresses raw diagnostics', () => {
    assert.equal(updateOutcome(0, '{"result":{"status":"up-to-date"}}'), 'up-to-date')
    assert.equal(updateOutcome(0, '{"result":{"status":"updated"}}'), 'updated')
    assert.equal(updateOutcome(0, '{'), 'invalid')
    assert.equal(updateOutcome(3, ''), 'approval')
    assert.equal(updateOutcome(1, '{"error":{"message":"fetch failed for private URL"}}'), 'network')
    assert.equal(updateOutcome(1, 'unexpected output'), 'failed')
  })

  test('releases the lock on timeout and ignores late child events after retry', async () => {
    let exit!: (code: number) => void
    let error!: (err: Error) => void
    let detached = false
    let changes = 0
    const launch = () => ({
      once(event: string, handler: (value: never) => void) {
        if (event === 'exit') exit = handler as typeof exit
        if (event === 'error') error = handler as typeof error
      },
      unref() { detached = true }
    })
    const updater = createUpdater(() => { changes++ }, async () => '1.0.0',
      async () => detached ? 'approval' : runUpdate(5, launch))
    await updater.refresh('.')
    await updater.update()
    assert.equal(updater.state?.reason, 'timeout')
    await updater.update()
    exit(0)
    error(new Error('late'))
    assert.equal(updater.state?.status, 'approval')
    assert.equal(changes, 5)
  })

  test('keeps the last successful check while offline and stops publishing on disposal', async () => {
    let offline = true
    let changes = 0
    const updater = createUpdater(() => { changes++ }, async () => {
      if (offline) throw new Error('offline')
      return '1.0.0'
    })
    await updater.refresh('.')
    assert.equal(changes, 0)
    offline = false
    await updater.refresh('.')
    offline = true
    await updater.refresh('.')
    assert.equal(updater.state?.latestVersion, '1.0.0')
    updater.stop()
    await updater.update()
    assert.equal(changes, 1)
  })

  test('locks during updates, retries errors and stops at approval', async () => {
    const codes: ('failed' | 'approval')[] = ['failed', 'approval']
    const updater = createUpdater(() => {}, async () => '1.0.0', async () => codes.shift() ?? 'updated')
    await updater.update()
    await updater.refresh('.')
    const first = updater.update()
    assert.equal(updater.state?.status, 'updating')
    await Promise.all([first, updater.update()])
    assert.equal(updater.state?.status, 'failed')
    assert.equal(codes.length, 1)
    await updater.update()
    await updater.update()
    assert.equal(updater.state?.status, 'approval')
  })

  test('surfaces launch errors and hides the action after success', async () => {
    let attempts = 0
    const updater = createUpdater(() => {}, async () => '1.0.0', async () => {
      if (++attempts === 1) throw new Error('ENOENT')
      return 'updated'
    })
    await updater.refresh('.')
    await updater.update()
    assert.equal(updater.state?.status, 'failed')
    await updater.update()
    assert.equal(updater.state, undefined)
  })
})
