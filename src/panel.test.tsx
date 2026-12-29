// Declarative UI panel tests (`src/panel.test.tsx`) using `orca/testing`.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { LarkStateSnapshot, LarkTaskItem } from './protocol'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function createSampleTask(): LarkTaskItem {
  return {
    guid: '11111111-1111-4111-8111-111111111111',
    taskId: 't100001',
    summary: '实现 Lark 任务在 Orca 中启动工作树与 Agent',
    description: '支持像 Linear/Jira 一样查看任务并启动工作区。',
    completed: false,
    status: 'todo',
    dueAtMs: 1794508800000,
    dueIsAllDay: true,
    createdAtMs: 1794100000000,
    updatedAtMs: 1794180000000,
    completedAtMs: null,
    url: 'https://applink.larkoffice.com/client/todo/task?guid=11111111-1111-4111-8111-111111111111',
    creator: { id: 'ou_1', name: 'Alex', role: 'creator' },
    assignees: [{ id: 'ou_1', name: 'Alex', role: 'assignee' }],
    followers: [],
    tasklistGuids: ['tl_1'],
    tasklistNames: ['Orca 研发清单'],
    subtaskCount: 1,
    subtasks: [
      {
        guid: 'sub_1',
        summary: '编写插件面板与 Worker',
        completed: false,
        completedAtMs: null
      }
    ],
    comments: [],
    source: 'lark-cli',
    suggestedBranch: 'lark-t100001-orca-agent',
    linkedWorkspaces: []
  }
}

test('renders task list, opens task workspace drawer, and starts Orca worktree with agent', async () => {
  const sampleTask = createSampleTask()
  let startCalledWith: unknown = null

  const snapshot: LarkStateSnapshot = {
    auth: {
      mode: 'lark-cli',
      connected: true,
      cliInstalled: true,
      cliPath: '/Users/me/.bun/bin/lark-cli',
      appId: 'cli_test',
      brand: 'lark',
      userName: 'Alex',
      userOpenId: 'ou_1',
      userTokenStatus: 'ready',
      botReady: true,
      missingScopes: [],
      consoleUrl: null,
      pendingVerificationUrl: null,
      pendingUserCode: null,
      message: '已连接 Lark 账号 Alex'
    },
    tasks: [sampleTask],
    tasklists: [{ guid: 'tl_1', name: 'Orca 研发清单', creatorName: null, updatedAtMs: null }],
    repos: [
      {
        id: 'repo-1',
        name: 'lark-orca-task',
        path: '/Users/me/Desktop/temp/lark-orca-task',
        kind: 'git',
        defaultBaseRef: 'main'
      }
    ],
    workspaces: [
      {
        id: 'ws-1',
        name: 'lark-orca-task',
        path: '/Users/me/Desktop/temp/lark-orca-task',
        branch: 'main',
        kind: 'worktree'
      }
    ],
    activeContext: {
      branch: 'main',
      displayName: 'lark-orca-task'
    },
    defaultAgent: 'codex',
    branchPrefix: 'lark-',
    customPromptTemplate: '$lark-task\n\n$other-prompt',
    lastSyncedAtMs: 1794180000000,
    syncWarning: null
  }

  const host = mockHost({
    requests: {
      'lark.snapshot': () => snapshot,
      'lark.task.detail': () => ({ task: sampleTask, warning: null }),
      'lark.work.start': (input) => {
        startCalledWith = input
        return {
          ok: true,
          mode: 'worktree',
          workspaceId: 'repo-1::/Users/me/orca/workspaces/lark-t100001-orca-agent',
          worktreePath: '/Users/me/orca/workspaces/lark-t100001-orca-agent',
          branchName: 'lark-t100001-orca-agent',
          agentHandle: 'term-agent-1',
          message: '已创建工作树 lark-t100001-orca-agent 并启动 codex',
          task: sampleTask
        }
      }
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /Lark 任务/ }))
  assert.ok(panel.find({ text: /实现 Lark 任务在 Orca 中启动工作树与 Agent/ }))

  // Click the task item to open the Task Workspace Detail view
  await panel.press({ text: /实现 Lark 任务在 Orca 中启动工作树与 Agent/ })
  assert.ok(panel.find({ text: '← 返回列表' }))
  assert.ok(panel.find({ text: '创建工作树并启动 Agent' }))
  // Launch worktree & agent
  await panel.press({ text: '创建工作树并启动 Agent' })
  assert.ok(startCalledWith)
  assert.ok(panel.find({ text: /已创建工作树 lark-t100001-orca-agent 并启动 codex/ }))

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('automatically updates auth state and refreshes tasks when auth.completed arrives', async () => {
  const sampleTask = createSampleTask()
  let connected = false
  let lastForceRefresh = false

  const buildSnap = (): LarkStateSnapshot => ({
    auth: {
      mode: 'lark-cli',
      connected,
      cliInstalled: true,
      cliPath: '/Users/me/.bun/bin/lark-cli',
      appId: 'cli_test',
      brand: 'lark',
      userName: connected ? 'Alice' : 'Alex',
      userOpenId: connected ? 'ou_alice' : 'ou_1',
      userTokenStatus: connected ? 'ready' : 'expired',
      botReady: true,
      missingScopes: [],
      consoleUrl: null,
      pendingVerificationUrl: null,
      pendingUserCode: null,
      message: connected ? '已连接 Lark 账号 Alice' : 'Lark 用户授权已过期，请重新登录'
    },
    tasks: connected ? [sampleTask] : [],
    tasklists: [],
    repos: [],
    workspaces: [],
    activeContext: null,
    defaultAgent: 'codex',
    branchPrefix: 'lark-',
    customPromptTemplate: '$lark-task\n\n$other-prompt',
    lastSyncedAtMs: connected ? 1794180000000 : null,
    syncWarning: null
  })

  const host = mockHost({
    requests: {
      'lark.snapshot': (input) => {
        lastForceRefresh = Boolean(input?.forceRefresh)
        return buildSnap()
      }
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: /待重新授权/ }))
  assert.ok(panel.find({ text: /一键登录 Lark 授权/ }))

  connected = true
  await panel.post('lark.state.changed', {
    reason: 'auth.completed',
    updatedAtMs: Date.now(),
    auth: buildSnap().auth,
    message: '已连接 Lark 账号 Alice'
  })

  assert.equal(lastForceRefresh, true)
  assert.ok(panel.find({ text: 'Alice' }))
  assert.ok(panel.find({ text: /实现 Lark 任务在 Orca 中启动工作树与 Agent/ }))
  assert.equal(panel.find({ text: /待重新授权/ }), null)

  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})
