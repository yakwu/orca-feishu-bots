import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, describe, test } from 'orca/testing'
import {
  parseAntigravitySessionLog,
  parseClaudeSessionLog,
  parseCodexSessionLog,
  UsageTracker
} from './usage-tracker'

const createdDirs: string[] = []

async function makeTempDir(prefix = 'feishu-usage-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function createSessionDb(dbPath: string, rows: Array<{ sessionId: string; nativeId: string; record: Record<string, unknown> }>) {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL,
      adopted_native_id TEXT
    );
  `)
  const stmt = db.prepare('INSERT INTO agent_session_records (session_id, record_json, adopted_native_id) VALUES (?, ?, ?)')
  for (const r of rows) {
    stmt.run(r.sessionId, JSON.stringify(r.record), r.nativeId)
  }
  db.close()
}

function createOrchestrationDb(dbPath: string) {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      created_by_terminal_handle TEXT,
      status TEXT,
      created_at TEXT
    );
    CREATE TABLE dispatch_contexts (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      creator_handle TEXT,
      creator_orca_session_id TEXT,
      assignee_orca_session_id TEXT,
      process_incarnation TEXT,
      host_scope TEXT,
      status TEXT,
      created_at TEXT
    );
    CREATE TABLE message_dispatch_provenance (
      message_id TEXT PRIMARY KEY,
      dispatch_id TEXT,
      task_id TEXT
    );
    CREATE TABLE attempt_observation_facts (
      id TEXT PRIMARY KEY,
      dispatch_id TEXT,
      task_id TEXT
    );
    CREATE TABLE worker_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      state TEXT,
      agent_terminal_handle TEXT
    );
    CREATE TABLE worker_terminal_resources (
      id TEXT PRIMARY KEY,
      origin_dispatch_id TEXT,
      owner_dispatch_id TEXT,
      terminal_handle TEXT,
      process_incarnation TEXT,
      host_scope TEXT
    );
    CREATE TABLE worker_terminal_archives (
      dispatch_id TEXT PRIMARY KEY,
      content TEXT
    );
    CREATE TABLE remote_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      environment_id TEXT,
      creator_orca_session_id TEXT,
      creator_handle TEXT,
      created_at TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      type TEXT,
      from_handle TEXT,
      to_handle TEXT,
      created_at TEXT
    );
  `)
  return db
}

describe('UsageTracker native log parsers', () => {
  test('parses Claude JSONL with streaming message.id deduplication, turn slicing, and subagents/', async () => {
    const root = await makeTempDir()
    const sessionFile = join(root, 'sess-claude-1.jsonl')
    const subDir = join(root, 'sess-claude-1', 'subagents')
    await mkdir(subDir, { recursive: true })

    const lines = [
      // Earlier unrelated turn
      JSON.stringify({ type: 'user', timestamp: '2026-12-09T01:00:00Z', message: { role: 'user', content: 'req_old_turn hello' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T01:00:05Z',
        message: { id: 'msg_old', model: 'claude-sonnet-4-5', usage: { input_tokens: 9999, output_tokens: 500 } }
      }),
      // Target turn
      JSON.stringify({ type: 'user', timestamp: '2026-12-09T02:00:00Z', message: { role: 'user', content: 'request_id: req_target_1 please check' } }),
      // Streaming partial chunk 1 for msg_stream_1
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T02:00:03Z',
        message: {
          id: 'msg_stream_1',
          model: 'linkyrouter-ccmax/claude-sonnet-4-5-20250929',
          usage: {
            input_tokens: 100,
            output_tokens: 12,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 }
          }
        }
      }),
      // Streaming final chunk 2 for SAME msg_stream_1 (must overwrite chunk 1, NOT sum!)
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T02:00:05Z',
        message: {
          id: 'msg_stream_1',
          model: 'linkyrouter-ccmax/claude-sonnet-4-5-20250929',
          usage: {
            input_tokens: 100,
            output_tokens: 80,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 }
          }
        }
      }),
      // Tool result user message inside same turn (must NOT end turn!)
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-09T02:00:06Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] }
      }),
      // Second assistant message in same turn
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T02:00:10Z',
        message: { id: 'msg_turn_2', model: 'claude-sonnet-4-5', usage: { input_tokens: 50, output_tokens: 40, cache_read_input_tokens: 1200 } }
      }),
      // Next turn (must stop here)
      JSON.stringify({ type: 'user', timestamp: '2026-12-09T02:05:00Z', message: { role: 'user', content: 'req_next_turn another task' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-09T02:05:05Z',
        message: { id: 'msg_next', model: 'claude-sonnet-4-5', usage: { input_tokens: 8888, output_tokens: 888 } }
      })
    ]
    await writeFile(sessionFile, lines.join('\n'), 'utf8')

    // In-window subagent
    await writeFile(
      join(subDir, 'agent-sub1.jsonl'),
      [
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:07Z', message: { id: 'sub_m1', model: 'claude-haiku-4-5', usage: { input_tokens: 200, output_tokens: 50 } } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T02:00:08Z', message: { id: 'sub_m1', model: 'claude-haiku-4-5', usage: { input_tokens: 200, output_tokens: 100 } } })
      ].join('\n'),
      'utf8'
    )
    // Out-of-window subagent from earlier turn (must be excluded)
    await writeFile(
      join(subDir, 'agent-old.jsonl'),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T01:00:02Z', message: { id: 'sub_old', model: 'claude-haiku-4-5', usage: { input_tokens: 5000, output_tokens: 500 } } }),
      'utf8'
    )

    const parsed = await parseClaudeSessionLog(sessionFile, { anchorMarker: 'req_target_1' })
    assert.equal(parsed.found, true)
    const sonnet = parsed.byModel.get('claude-sonnet-4-5')!
    assert.equal(sonnet.input, 150) // 100 + 50 (not 250!)
    assert.equal(sonnet.output, 120) // 80 + 40 (not 12 + 80 + 40!)
    assert.equal(sonnet.cacheRead, 2200)
    assert.equal(sonnet.cacheWrite, 500)
    assert.equal(sonnet.cacheWrite5m, 300)
    assert.equal(sonnet.cacheWrite1h, 200)

    assert.equal(parsed.subagentNodes.length, 1)
    assert.equal(parsed.subagentNodes[0].name, 'agent-sub1')
    assert.equal(parsed.subagentNodes[0].byModel.get('claude-haiku-4-5')?.output, 100)
  })

  test('parses Antigravity transcript.jsonl and recursively attributes invoke_subagent conversations', async () => {
    const root = await makeTempDir()
    const mainConv = '11111111-1111-4111-8111-111111111111'
    const subConv = '22222222-2222-4222-8222-222222222222'
    const brainDir = join(root, 'agy-sessions', 'acc1', 'brain')
    const mainLog = join(brainDir, mainConv, '.system_generated', 'logs', 'transcript.jsonl')
    const subLog = join(brainDir, subConv, '.system_generated', 'logs', 'transcript.jsonl')
    await mkdir(join(brainDir, mainConv, '.system_generated', 'logs'), { recursive: true })
    await mkdir(join(brainDir, subConv, '.system_generated', 'logs'), { recursive: true })

    await writeFile(
      mainLog,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T03:00:00Z', content: 'req_agy_1 analyze' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-09T03:00:04Z',
          model: 'gemini-2.5-pro',
          input_tokens: 1000,
          cache_read_tokens: 4000,
          output_tokens: 250,
          tool_calls: [{ name: 'invoke_subagent' }]
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          created_at: '2026-12-09T03:00:05Z',
          content: `{"conversationId": "${subConv}"}`
        }),
        JSON.stringify({ step_index: 4, type: 'USER_INPUT', created_at: '2026-12-09T03:10:00Z', content: 'req_agy_2 next' }),
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T03:10:05Z', model: 'gemini-2.5-pro', input_tokens: 9000, output_tokens: 900 })
      ].join('\n'),
      'utf8'
    )

    await writeFile(
      subLog,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T03:00:05Z', content: 'research codebase' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-09T03:00:08Z',
          model: 'gemini-2.5-flash',
          input_tokens: 500,
          cache_read_tokens: 1500,
          output_tokens: 120
        })
      ].join('\n'),
      'utf8'
    )

    const parsed = await parseAntigravitySessionLog(mainLog, {
      anchorMarker: 'req_agy_1',
      agySessionsDir: join(root, 'agy-sessions')
    })
    assert.equal(parsed.found, true)
    assert.equal(parsed.byModel.get('gemini-2.5-pro')?.total, 5250)
    assert.equal(parsed.subagentNodes.length, 1)
    assert.equal(parsed.subagentNodes[0].byModel.get('gemini-2.5-flash')?.total, 2120)
  })

  test('parses Codex JSONL using monotonic total_token_usage deltas without double-counting duplicates', async () => {
    const root = await makeTempDir()
    const codexLog = join(root, 'rollout-2026-12-09-codex1.jsonl')

    await writeFile(
      codexLog,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-12-09T04:00:00Z', payload: { id: 'codex1' } }),
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-09T04:00:01Z', payload: { model: 'linkyrouter-codex/gpt-5.3-codex' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-09T04:00:02Z', payload: { type: 'message', role: 'user', content: 'req_codex_1 fix bug' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-09T04:00:05Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20 }
            }
          }
        }),
        // Duplicate heartbeat with same total_token_usage (delta must be 0!)
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-09T04:00:06Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20 }
            }
          }
        }),
        // Second call in same turn
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-09T04:00:09Z',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 1500, cached_input_tokens: 800, cache_write_input_tokens: 0, output_tokens: 250, reasoning_output_tokens: 50 }
            }
          }
        })
      ].join('\n'),
      'utf8'
    )

    const parsed = await parseCodexSessionLog(codexLog, { anchorMarker: 'req_codex_1' })
    assert.equal(parsed.found, true)
    const gpt = parsed.byModel.get('gpt-5.3')!
    assert.equal(gpt.input, 700) // 1500 - 800 cached
    assert.equal(gpt.cacheRead, 800)
    assert.equal(gpt.output, 250)
    assert.equal(gpt.reasoning, 50)
    assert.equal(gpt.total, 1750)
  })
})

describe('UsageTracker full-chain orchestration recursion & graceful degradation', () => {
  test('traces primary Bot -> handoff Bot -> dispatched Worker -> prevents cycles & flags remote nodes', async () => {
    const root = await makeTempDir()
    const appData = join(root, 'orca-appdata')
    const botsDir = join(root, 'orca-bots')
    const claudeDir = join(root, 'claude')
    const codexDir = join(root, 'codex')
    const agyDir = join(appData, 'agy-sessions')

    await mkdir(join(botsDir, 'bot-5'), { recursive: true })
    await writeFile(join(botsDir, 'bot-5', 'bot.json'), JSON.stringify({ id: 'b5', name: 'MainBot', agent: 'claude' }), 'utf8')

    // 1. Primary Bot (Claude) log
    const claudeProj = join(claudeDir, 'projects', '-Users-demo--orca-bots-bot-5')
    await mkdir(claudeProj, { recursive: true })
    await writeFile(
      join(claudeProj, 'native-primary.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-09T05:00:00Z', message: { role: 'user', content: 'request_id: req_chain_1 build feature' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-09T05:00:10Z', message: { id: 'p1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 200 } } })
      ].join('\n'),
      'utf8'
    )

    // 2. Handoff target Bot (Antigravity, reused session anchored by msg_handoff_1)
    const handoffNative = '33333333-3333-4333-8333-333333333333'
    const handoffLogDir = join(agyDir, 's1', 'brain', handoffNative, '.system_generated', 'logs')
    await mkdir(handoffLogDir, { recursive: true })
    await writeFile(
      join(handoffLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-09T01:00:00Z', content: 'earlier chat' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T01:00:05Z', model: 'gemini-2.5-pro', input_tokens: 99999, output_tokens: 9999 }),
        JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-12-09T05:00:12Z', content: '[msg_handoff_1] handle sub-work' }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-12-09T05:00:18Z', model: 'gemini-2.5-flash', input_tokens: 2000, cache_read_tokens: 500, output_tokens: 300 })
      ].join('\n'),
      'utf8'
    )

    // 3. Dispatched Worker (Codex, spawned by Handoff Bot via tasks + worker_terminal_resources)
    const workerCodexDir = join(codexDir, 'sessions', '2026', '12', '09')
    await mkdir(workerCodexDir, { recursive: true })
    await writeFile(
      join(workerCodexDir, 'rollout-2026-12-09-native-worker.jsonl'),
      [
        JSON.stringify({ type: 'turn_context', timestamp: '2026-12-09T05:00:20Z', payload: { model: 'gpt-5' } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-09T05:00:25Z',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { input_tokens: 3000, cached_input_tokens: 1000, output_tokens: 400 } }
          }
        })
      ].join('\n'),
      'utf8'
    )

    const baseMs = Date.parse('2026-12-09T05:00:00Z')
    createSessionDb(join(appData, 'agent-session-domain.db'), [
      {
        sessionId: 'sid-primary',
        nativeId: 'native-primary',
        record: {
          provider: 'claude',
          accountHome: { path: claudeDir },
          location: { executionHostId: 'local', workspaceId: 'folder:bot-5' },
          createdAt: baseMs - 60_000,
          updatedAt: baseMs + 20_000
        }
      },
      {
        sessionId: 'sid-handoff',
        nativeId: handoffNative,
        record: {
          provider: 'antigravity',
          location: { executionHostId: 'local', workspaceId: 'folder:bot-8' },
          createdAt: baseMs - 3_600_000, // Reused older session!
          updatedAt: baseMs + 30_000
        }
      },
      {
        sessionId: 'sid-worker',
        nativeId: 'native-worker',
        record: {
          provider: 'codex',
          accountHome: { path: codexDir },
          location: { executionHostId: 'local', workspaceId: 'wt:repo' },
          createdAt: baseMs + 20_000,
          updatedAt: baseMs + 30_000
        }
      }
    ])

    const odb = createOrchestrationDb(join(appData, 'orchestration.db'))
    // Primary -> Handoff Bot
    odb.prepare('INSERT INTO messages (id, type, from_handle, to_handle, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'msg_handoff_1',
      'handoff',
      'orca_session_id:sid-primary',
      'orca_session_id:sid-handoff',
      '2026-12-09 05:00:12'
    )
    // Cycle back: Handoff Bot -> Primary (must NOT loop or double-count!)
    odb.prepare('INSERT INTO messages (id, type, from_handle, to_handle, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'msg_cycle_back',
      'question',
      'orca_session_id:sid-handoff',
      'orca_session_id:sid-primary',
      '2026-12-09 05:00:15'
    )
    // Handoff Bot -> Local Worker via tasks + message_dispatch_provenance + worker_terminal_resources
    odb.prepare('INSERT INTO tasks (id, created_by_terminal_handle, status, created_at) VALUES (?, ?, ?, ?)').run(
      'task_w1',
      'orca_session_id:sid-handoff',
      'completed',
      '2026-12-09 05:00:19'
    )
    odb.prepare('INSERT INTO message_dispatch_provenance (message_id, dispatch_id, task_id) VALUES (?, ?, ?)').run(
      'msg_prov_1',
      'ctx_w1',
      'task_w1'
    )
    odb.prepare('INSERT INTO worker_terminal_resources (id, origin_dispatch_id, owner_dispatch_id, terminal_handle, process_incarnation, host_scope) VALUES (?, ?, ?, ?, ?, ?)').run(
      'res_w1',
      'ctx_w1',
      'ctx_w1',
      'structworker_1',
      'structured:sid-worker',
      '{"kind":"local","hostId":"local"}'
    )
    // Primary -> Remote Worker (must flag remoteNodes & unattributedCount without crashing)
    odb.prepare('INSERT INTO dispatch_contexts (id, task_id, creator_orca_session_id, host_scope, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'ctx_remote_1',
      'task_r1',
      'sid-primary',
      '{"kind":"remote","hostId":"linux-box"}',
      'completed',
      '2026-12-09 05:00:14'
    )
    odb.close()

    const tracker = new UsageTracker({
      orcaAppDataDir: appData,
      orcaBotsDir: botsDir,
      claudeConfigDir: claudeDir,
      codexHomeDir: codexDir,
      agySessionsDir: agyDir,
      now: () => baseMs + 60_000
    })

    const res = await tracker.attributeRequest({
      requestId: 'req_chain_1',
      targetBot: 'MainBot',
      createdAt: baseMs,
      completedAt: baseMs + 30_000,
      status: 'posted'
    })

    // Primary = 1000 + 200 = 1200
    assert.equal(res.primary.total, 1200)
    // Downstream = Handoff (2000 + 500 + 300 = 2800) + Worker (2000 in + 1000 cached + 400 out = 3400) = 6200
    assert.equal(res.downstream.total, 6200)
    assert.equal(res.total.total, 7400)
    assert.equal(res.byModel.length, 3)
    assert.equal(res.remoteNodes, 1)
    assert.equal(res.unattributedCount, 1)
    assert.ok(res.costUsd !== null && res.costUsd > 0)
    assert.equal(res.status, 'partial') // unattributed remote node present
  })

  test('silently degrades when Orca databases and log directories are missing', async () => {
    const emptyRoot = await makeTempDir()
    const tracker = new UsageTracker({
      orcaAppDataDir: join(emptyRoot, 'no-appdata'),
      orcaBotsDir: join(emptyRoot, 'no-bots'),
      claudeConfigDir: join(emptyRoot, 'no-claude'),
      codexHomeDir: join(emptyRoot, 'no-codex'),
      agySessionsDir: join(emptyRoot, 'no-agy'),
      now: () => 1_765_000_000_000
    })

    const res = await tracker.attributeRequest({
      requestId: 'req_missing_1',
      targetBot: 'GhostBot',
      createdAt: 1_765_000_000_000,
      status: 'posted'
    })

    assert.equal(res.status, 'pending')
    assert.equal(res.total.total, 0)
    assert.equal(res.costUsd, 0)
    assert.deepEqual(res.byModel, [])
  })
})
