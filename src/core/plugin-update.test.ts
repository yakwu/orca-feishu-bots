import { assert, describe, test } from 'orca/testing'
import { createUpdater, newerVersion, updateFeed } from './plugin-update'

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
    assert.ok(updateFeed({ ...git, ref: 'refs/tags/v1.0.0' })?.endsWith('/releases/latest'))
    assert.ok(updateFeed({ ...git, ref: 'v1.0.0' }))
    for (const ref of ['a'.repeat(40), 'main', 'v1.2.3-rc', undefined]) {
      assert.equal(updateFeed({ ...git, ref }), undefined)
    }
    assert.equal(updateFeed({ kind: 'local-path' }), undefined)
    assert.equal(updateFeed({ ...git, url: 'https://github.com/other/fork', ref: 'v1.0.0' }), undefined)
    assert.equal(updateFeed({ kind: 'marketplace', marketplace: { ...marketplace, ref: 'dev' } }), undefined)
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
    const codes = [1, 3]
    const updater = createUpdater(() => {}, async () => '1.0.0', async () => codes.shift() ?? 0)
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
      return 0
    })
    await updater.refresh('.')
    await updater.update()
    assert.equal(updater.state?.status, 'failed')
    await updater.update()
    assert.equal(updater.state, undefined)
  })
})
