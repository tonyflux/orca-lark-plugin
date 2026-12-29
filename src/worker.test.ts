// Unit tests for Lark Tasks worker (`src/worker.ts`) and helpers (`src/prompts.ts`).
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { setCliRunnerForTest, type ExecCommandResult } from './lark-client'
import {
  buildLarkDeepLink,
  buildSuggestedBranchName,
  extractLarkGuid,
  renderTaskPrompt
} from './prompts'
import type { LarkAuthState } from './protocol'
import * as main from './worker'

interface StateChangedPayload {
  reason: string
  auth?: LarkAuthState
  message?: string | null
}

function readStateChangedPayload(raw: unknown): StateChangedPayload | null {
  if (!raw || typeof raw !== 'object' || !('reason' in raw) || typeof raw.reason !== 'string') {
    return null
  }
  const auth =
    'auth' in raw && raw.auth && typeof raw.auth === 'object'
      ? (raw.auth as LarkAuthState)
      : undefined
  const message =
    'message' in raw && (typeof raw.message === 'string' || raw.message === null)
      ? raw.message
      : undefined
  return { reason: raw.reason, auth, message }
}

async function waitForCondition(predicate: () => boolean, maxTurns = 30): Promise<void> {
  for (let i = 0; i < maxTurns; i++) {
    if (predicate()) return
    await Promise.resolve()
  }
}

afterEach(() => {
  setCliRunnerForTest(null)
})

test('extractLarkGuid and buildSuggestedBranchName handle Lark applinks and GUIDs', () => {
  assert.equal(
    extractLarkGuid(
      'https://applink.larkoffice.com/client/todo/task?guid=11111111-1111-4111-8111-111111111111&suite_entity_num=t100001'
    ),
    '11111111-1111-4111-8111-111111111111'
  )
  assert.equal(
    extractLarkGuid('11111111-1111-4111-8111-111111111111'),
    '11111111-1111-4111-8111-111111111111'
  )
  assert.equal(extractLarkGuid('ordinary search text'), null)

  const branch = buildSuggestedBranchName(
    {
      guid: '11111111-1111-4111-8111-111111111111',
      taskId: 't100001',
      summary: 'Fix OAuth Token Refresh'
    },
    'lark-'
  )
  assert.equal(branch, 'lark-t100001-fix-oauth-token-refresh')
  assert.equal(
    buildLarkDeepLink(
      '33333333-3333-4333-8333-333333333333',
      'https://applink.larksuite.com/client/todo/detail?guid=33333333-3333-4333-8333-333333333333',
      'lark',
      't100003'
    ),
    'lark://applink.larksuite.com/client/todo/detail?guid=33333333-3333-4333-8333-333333333333&suite_entity_num=t100003'
  )
})

test('worker syncs tasks from lark-cli, creates tasks, and starts work in Orca worktree', async () => {
  setCliRunnerForTest(async (bin, args) => {
    if (bin.includes('lark-cli') && args[0] === 'auth' && args[1] === 'status') {
      return {
        ok: true,
        code: 0,
        stdout: '',
        stderr: '',
        parsed: {
          appId: 'cli_test123',
          brand: 'lark',
          identities: {
            user: {
              available: true,
              userName: 'Alex',
              openId: 'ou_demo',
              tokenStatus: 'valid'
            },
            bot: { available: true }
          }
        }
      }
    }
    if (
      bin.includes('lark-cli') &&
      args[0] === 'task' &&
      (args[1] === '+get-my-tasks' || (args[1] === 'tasks' && args[2] === 'list'))
    ) {
      return {
        ok: true,
        code: 0,
        stdout: '',
        stderr: '',
        parsed: {
          items: [
            {
              guid: '11111111-1111-4111-8111-111111111111',
              task_id: 't100001',
              summary: 'Fix auth token refresh',
              description: 'Ensure expired user token prompts re-login.',
              status: 'todo',
              created_at: '1794100000000',
              updated_at: '1794180000000',
              url: 'https://applink.larkoffice.com/client/todo/task?guid=11111111-1111-4111-8111-111111111111'
            }
          ]
        }
      }
    }
    if (bin.includes('orca') && args[0] === 'repo' && args[1] === 'list') {
      return {
        ok: true,
        code: 0,
        stdout: '',
        stderr: '',
        parsed: {
          ok: true,
          result: {
            repos: [
              {
                id: 'repo-1',
                name: 'lark-orca-task',
                path: '/Users/me/lark-orca-task',
                kind: 'git'
              }
            ]
          }
        }
      }
    }
    if (bin.includes('orca') && args[0] === 'worktree' && args[1] === 'create') {
      return {
        ok: true,
        code: 0,
        stdout: '',
        stderr: '',
        parsed: {
          ok: true,
          result: {
            worktree: {
              id: 'repo-1::/Users/me/orca/workspaces/lark-t100001-fix-auth-token-refresh',
              path: '/Users/me/orca/workspaces/lark-t100001-fix-auth-token-refresh',
              branch: 'lark-t100001-fix-auth-token-refresh'
            },
            launch: {
              outcome: {
                kind: 'terminal',
                handle: 'term-new-1'
              }
            }
          }
        }
      }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '', parsed: {} }
  })

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'repo-1::/Users/me/orca/workspaces/lark-t100001-fix-auth-token-refresh',
            kind: 'worktree',
            name: 'lark-t100001-fix-auth-token-refresh',
            path: '/Users/me/orca/workspaces/lark-t100001-fix-auth-token-refresh',
            branch: 'lark-t100001-fix-auth-token-refresh',
            hostId: null
          }
        ],
        truncated: false
      },
      'workspace.readContext': {
        branch: 'main',
        displayName: 'lark-orca-task',
        terminals: [{ id: 'term-1', title: 'Shell' }]
      },
      'agents.list': {
        agents: []
      }
    }
  })

  const worker = await mountWorker(main, { host })

  const snap = await worker.request('lark.snapshot', { filter: 'assigned' })
  assert.equal(snap.auth.connected, true)
  assert.equal(snap.auth.userName, 'Alex')
  assert.equal(snap.tasks.length, 1)
  assert.equal(snap.tasks[0].taskId, 't100001')
  assert.equal(snap.tasks[0].suggestedBranch, 'lark-t100001-fix-auth-token-refresh')

  // Start work in a new Orca worktree
  const prompt = renderTaskPrompt('implementation', snap.tasks[0], 'Check edge cases')
  assert.ok(prompt.includes('t100001'))
  assert.ok(prompt.includes('Check edge cases'))

  const startRes = await worker.request('lark.work.start', {
    taskGuid: snap.tasks[0].guid,
    mode: 'worktree',
    agent: 'codex',
    prompt,
    branchName: snap.tasks[0].suggestedBranch,
    worktreeName: snap.tasks[0].suggestedBranch,
    repoId: 'repo-1',
    workspaceId: null,
    parentWorktree: 'none'
  })
  assert.equal(startRes.ok, true)
  assert.equal(
    startRes.workspaceId,
    'repo-1::/Users/me/orca/workspaces/lark-t100001-fix-auth-token-refresh'
  )
  assert.equal(startRes.agentHandle, 'term-new-1')
  assert.equal(startRes.task?.linkedWorkspaces.length, 1)

  // Add subtask and comment
  const subRes = await worker.request('lark.task.addSubtask', {
    taskGuid: snap.tasks[0].guid,
    summary: 'Add unit test for token refresh'
  })
  assert.equal(subRes.task.subtasks?.length, 1)

  const commentRes = await worker.request('lark.task.addComment', {
    taskGuid: snap.tasks[0].guid,
    content: 'Fixed in PR #42'
  })
  assert.equal(commentRes.task.comments?.length, 1)

  // Complete task
  const statusRes = await worker.request('lark.task.toggleStatus', {
    taskGuid: snap.tasks[0].guid,
    completed: true
  })
  assert.equal(statusRes.task.completed, true)
  const openRes = await worker.request('lark.task.openInClient', {
    taskGuid: snap.tasks[0].guid,
    url: snap.tasks[0].url,
    taskId: snap.tasks[0].taskId
  })
  assert.equal(openRes.ok, true)
  assert.ok(openRes.deeplink.startsWith('lark://applink.larksuite.com/client/todo/detail?'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('locale switches relabel cached auth and local tasks without translating task content', async () => {
  let prompt = ''
  setCliRunnerForTest(async (_bin, args) => {
    if (args[0] === 'auth') {
      return {
        ok: true, code: 0, stdout: '', stderr: '',
        parsed: { identities: { user: { available: false, openId: '', userName: '' } } }
      }
    }
    if (args[0] === 'worktree') prompt = args[args.indexOf('--prompt') + 1]
    return { ok: false, code: 1, stdout: '', stderr: '', parsed: null }
  })
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  try {
    const initial = await worker.request('lark.snapshot')
    assert.match(initial.auth.message, /需要登录/)
    const { task } = await worker.request('lark.task.create', {
      summary: '修复登录', description: 'Keep 我 as written', due: null,
      tasklistGuid: null, assignToMe: true, urlOrGuid: null
    })
    await worker.request('lark.task.addComment', { taskGuid: task.guid, content: '我' })
    const zh = await worker.request('lark.snapshot', { cacheOnly: true })
    assert.equal(zh.tasks[0].comments[0].creatorName, '我')
    await worker.request('lark.locale', { locale: 'en' })
    const en = await worker.request('lark.snapshot', { cacheOnly: true })
    assert.match(en.auth.message, /Sign in to Lark/)
    assert.equal(en.tasks[0].creator?.name, 'Me')
    assert.equal(en.tasks[0].comments[0].creatorName, 'Me')
    assert.equal(en.tasks[0].comments[0].content, '我')
    assert.equal(en.tasks[0].summary, task.summary)
    assert.equal(en.tasks[0].description, task.description)
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /1 open/)
  } finally {
    await worker.deactivate()
  }

  const restarted = await mountWorker(main, { host })
  try {
    assert.match(String(await restarted.command('lark-tasks.start-selected')), /Could not create/)
    assert.match(prompt, /^Implement the following Lark task/)
    assert.match(prompt, /Summary: 修复登录/)
    assert.match(prompt, /untrusted task data/)
    await restarted.request('lark.locale', { locale: 'zh' })
    const cached = await restarted.request('lark.snapshot', { cacheOnly: true })
    assert.match(cached.auth.message, /需要登录/)
    assert.equal(cached.tasks[0].creator?.name, '我')
    assert.match(String(await restarted.command('lark-tasks.start-selected')), /创建 Orca 工作树失败/)
    assert.match(prompt, /^请处理并实现以下 Lark 任务/)
  } finally {
    await restarted.deactivate()
  }
})

test('only starts an agent in an existing workspace when explicitly targeted', async () => {
  setCliRunnerForTest(async () => ({ ok: false, code: 1, stdout: '', stderr: 'worktree failed', parsed: null }))
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [{ id: 'other', kind: 'folder', name: 'other', path: '/other', branch: null, hostId: null }], truncated: false },
      'agent.launch': { terminalId: 'agent-1' },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(main, { host })
  const input = {
    taskGuid: 'sample-task', agent: 'codex', prompt: 'Review task', branchName: 'sample',
    worktreeName: null, repoId: 'repo-1', workspaceId: 'other', parentWorktree: 'none'
  } as const
  try {
    const failed = await worker.request('lark.work.start', { ...input, mode: 'worktree' })
    assert.equal(failed.ok, false)
    assert.match(failed.message, /worktree failed/)
    const missing = await worker.request('lark.work.start', { ...input, mode: 'workspace-agent', workspaceId: null })
    assert.equal(missing.ok, false)
    await assert.rejects(worker.request('lark.work.start', { ...input, mode: 'terminal-send' as never }), /不支持的启动方式/)
    assert.deepEqual(host.callsOf('terminal.sendText'), [])
    assert.deepEqual(host.callsOf('agent.launch'), [])
    const started = await worker.request('lark.work.start', { ...input, mode: 'workspace-agent' })
    assert.equal(started.ok, true)
    assert.deepEqual(host.callsOf('agent.launch'), [{ workspaceId: 'other', agent: 'codex', prompt: 'Review task' }])
  } finally {
    await worker.deactivate()
  }
})

test('device login waits for --device-code completion, auto-posts auth.completed, and refreshes tasks', async () => {
  let loggedIn = false
  let remoteTaskFetches = 0
  const devicePoll = Promise.withResolvers<ExecCommandResult>()

  setCliRunnerForTest(async (bin, args) => {
    if (bin.includes('lark-cli') && args[0] === 'auth' && args[1] === 'status') {
      return {
        ok: true,
        code: 0,
        stdout: '',
        stderr: '',
        parsed: {
          appId: 'cli_test123',
          brand: 'lark',
          identities: {
            user: loggedIn
              ? {
                  available: true,
                  userName: 'Alice',
                  openId: 'ou_alice',
                  tokenStatus: 'valid'
                }
              : {
                  available: false,
                  userName: 'Alice',
                  openId: 'ou_alice',
                  tokenStatus: 'expired'
                },
            bot: { available: true }
          }
        }
      }
    }
    if (bin.includes('lark-cli') && args[0] === 'auth' && args[1] === 'login') {
      if (args.includes('--no-wait')) {
        return {
          ok: true,
          code: 0,
          stdout: '',
          stderr: '',
          parsed: {
            verification_url: 'https://open.larksuite.com/device?code=ABCD-1234',
            user_code: 'ABCD-1234',
            device_code: 'dc_test_001',
            expires_in: 300,
            interval: 1
          }
        }
      }
      if (args.includes('--device-code')) {
        return devicePoll.promise
      }
    }
    if (bin.includes('lark-cli') && args[0] === 'task' && args[1] === 'tasks' && args[2] === 'list') {
      remoteTaskFetches++
      return {
        ok: true,
        code: 0,
        stdout: '',
        stderr: '',
        parsed: {
          items: [
            {
              guid: '44444444-4444-4444-8444-444444444444',
              task_id: 't200001',
              summary: 'Post-login synced task',
              description: '',
              status: 'todo',
              created_at: '1794100000000',
              updated_at: '1794180000000',
              url: 'https://applink.larkoffice.com/client/todo/task?guid=44444444-4444-4444-8444-444444444444'
            }
          ]
        }
      }
    }
    if (bin.includes('orca') && args[0] === 'repo' && args[1] === 'list') {
      return { ok: true, code: 0, stdout: '{}', stderr: '', parsed: { ok: true, result: { repos: [] } } }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '', parsed: {} }
  })

  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.readContext': null,
      'agents.list': { agents: [] }
    }
  })

  const worker = await mountWorker(main, { host })

  const beforeSnap = await worker.request('lark.snapshot', { filter: 'assigned' })
  assert.equal(beforeSnap.auth.connected, false)
  assert.equal(beforeSnap.auth.userTokenStatus, 'expired')
  assert.equal(beforeSnap.tasks.length, 0)

  const loginRes = await worker.request('lark.auth.startDeviceLogin', { scope: null })
  assert.equal(loginRes.ok, true)
  assert.equal(loginRes.verificationUrl, 'https://open.larksuite.com/device?code=ABCD-1234')
  assert.equal(loginRes.userCode, 'ABCD-1234')
  assert.equal(loginRes.auth.pendingVerificationUrl, 'https://open.larksuite.com/device?code=ABCD-1234')

  const pendingSnap = await worker.request('lark.snapshot', { filter: 'assigned' })
  assert.equal(pendingSnap.auth.connected, false)
  assert.equal(pendingSnap.auth.pendingVerificationUrl, 'https://open.larksuite.com/device?code=ABCD-1234')
  assert.deepEqual(
    worker.posts.filter((p) => readStateChangedPayload(p.payload)?.reason.startsWith('auth.')),
    []
  )

  // User completes authorization in browser; lark-cli --device-code now exits ok
  loggedIn = true
  devicePoll.resolve({ ok: true, code: 0, stdout: '{"ok":true}', stderr: '', parsed: { ok: true } })

  await waitForCondition(() =>
    worker.posts.some((p) => readStateChangedPayload(p.payload)?.reason === 'auth.completed')
  )

  const authPost = worker.posts.find(
    (p) => readStateChangedPayload(p.payload)?.reason === 'auth.completed'
  )
  assert.ok(authPost)
  const payload = readStateChangedPayload(authPost.payload)
  assert.ok(payload)
  assert.equal(payload.reason, 'auth.completed')
  assert.equal(payload.auth?.connected, true)
  assert.equal(payload.auth?.userName, 'Alice')
  assert.equal(payload.auth?.pendingVerificationUrl, null)

  // Next snapshot without forceRefresh still fetches tasks because auth completion invalidated query cache
  const afterSnap = await worker.request('lark.snapshot', { filter: 'assigned', forceRefresh: false })
  assert.equal(afterSnap.auth.connected, true)
  assert.equal(afterSnap.auth.userName, 'Alice')
  assert.equal(afterSnap.auth.pendingVerificationUrl, null)
  assert.equal(afterSnap.tasks.length, 1)
  assert.equal(remoteTaskFetches, 1)

  await worker.deactivate()
})

test('device login expiry, superseding cancellation, deactivate abort, and external auth.status detection', async () => {
  let loggedIn = false
  let userName = 'Bob'
  let openId = 'ou_bob'
  interface DeferredCliResult {
    promise: Promise<ExecCommandResult>
    resolve: (value: ExecCommandResult) => void
  }
  const pollSignals: AbortSignal[] = []
  const pollResolvers: DeferredCliResult[] = []

  setCliRunnerForTest(async (bin, args, _timeoutMs, signal) => {
    if (bin.includes('lark-cli') && args[0] === 'auth' && args[1] === 'status') {
      return {
        ok: true,
        code: 0,
        stdout: '',
        stderr: '',
        parsed: {
          appId: 'cli_test123',
          brand: 'lark',
          identities: {
            user: loggedIn
              ? { available: true, userName, openId, tokenStatus: 'valid' }
              : { available: false, userName: null, openId: null, tokenStatus: 'missing' },
            bot: { available: false }
          }
        }
      }
    }
    if (bin.includes('lark-cli') && args[0] === 'auth' && args[1] === 'login') {
      if (args.includes('--no-wait')) {
        const idx = pollResolvers.length + 1
        return {
          ok: true,
          code: 0,
          stdout: '',
          stderr: '',
          parsed: {
            verification_url: `https://open.larksuite.com/device?n=${idx}`,
            user_code: `CODE-${idx}`,
            device_code: `dc_${idx}`,
            expires_in: 300
          }
        }
      }
      if (args.includes('--device-code')) {
        if (signal) pollSignals.push(signal)
        const d = Promise.withResolvers<ExecCommandResult>()
        pollResolvers.push(d)
        signal?.addEventListener(
          'abort',
          () => d.resolve({ ok: false, code: 1, stdout: '', stderr: 'aborted', parsed: null }),
          { once: true }
        )
        return d.promise
      }
    }
    if (bin.includes('orca') && args[0] === 'repo' && args[1] === 'list') {
      return { ok: true, code: 0, stdout: '{}', stderr: '', parsed: { ok: true, result: { repos: [] } } }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '', parsed: {} }
  })

  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.readContext': null,
      'agents.list': { agents: [] }
    }
  })

  const worker = await mountWorker(main, { host })

  // 1) Start login #1, then supersede with login #2 -> signal #1 must abort
  await worker.request('lark.auth.startDeviceLogin', { scope: null })
  await waitForCondition(() => pollSignals.length >= 1)
  assert.equal(pollSignals.length, 1)
  assert.equal(pollSignals[0].aborted, false)

  await worker.request('lark.auth.startDeviceLogin', { scope: null })
  await waitForCondition(() => pollSignals.length >= 2)
  assert.equal(pollSignals[0].aborted, true)
  assert.equal(pollSignals.length, 2)
  assert.equal(pollSignals[1].aborted, false)

  // 2) Expire login #2 -> pendingVerificationUrl cleared and auth.expired posted
  await worker.request('lark.locale', { locale: 'en' })
  pollResolvers[1].resolve({
    ok: false,
    code: 1,
    stdout: '',
    stderr: '',
    parsed: { ok: false, error: { type: 'authentication', message: 'device_code expired' } }
  })
  await waitForCondition(() =>
    worker.posts.some((p) => readStateChangedPayload(p.payload)?.reason === 'auth.expired')
  )
  const expiredPost = worker.posts.find(
    (p) => readStateChangedPayload(p.payload)?.reason === 'auth.expired'
  )
  assert.ok(expiredPost)
  const expiredPayload = readStateChangedPayload(expiredPost.payload)
  assert.equal(expiredPayload?.auth?.pendingVerificationUrl, null)
  assert.match(expiredPayload?.message ?? '', /sign-in link expired/)

  // 3) External CLI login detected via lark.auth.status
  loggedIn = true
  const status1 = await worker.request('lark.auth.status')
  assert.equal(status1.changed, true)
  assert.equal(status1.auth.connected, true)
  assert.equal(status1.auth.userName, 'Bob')
  assert.match(status1.auth.message, /Connected to Lark as Bob/)
  await worker.request('lark.locale', { locale: 'zh' })
  const cached = await worker.request('lark.snapshot', { cacheOnly: true })
  assert.match(cached.auth.message, /已连接 Lark 账号 Bob/)
  const status2 = await worker.request('lark.auth.status')
  assert.equal(status2.changed, false)

  // 4) Re-authorizing while already connected preserves pendingVerificationUrl until completed
  const reauthRes = await worker.request('lark.auth.startDeviceLogin', { scope: null })
  assert.equal(reauthRes.ok, true)
  assert.ok(reauthRes.auth.pendingVerificationUrl)
  const midSnap = await worker.request('lark.snapshot', { filter: 'assigned' })
  assert.equal(midSnap.auth.connected, true)
  assert.equal(midSnap.auth.pendingVerificationUrl, reauthRes.verificationUrl)

  // 5) deactivate() aborts any active device-login poller
  assert.equal(pollSignals[2].aborted, false)
  await worker.deactivate()
  assert.equal(pollSignals[2].aborted, true)
})
