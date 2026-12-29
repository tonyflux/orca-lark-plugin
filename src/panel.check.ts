// Scenarios for `orca plugin check` and `orca plugin shot --scenario <name>`.
import { defineCheck } from 'orca/testing'

const SAMPLE_TASKS = {
  '11111111-1111-4111-8111-111111111111': {
    guid: '11111111-1111-4111-8111-111111111111',
    taskId: 't100001',
    summary: '实现 Lark 任务插件在 Orca 中创建工作树与启动 Agent',
    description:
      '支持在 Orca 右侧边栏浏览 Lark 任务、筛选状态、预览提示词模板，并一键创建 Git 工作树启动 Codex / Claude。',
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
    tasklistNames: ['Orca 插件迭代'],
    subtaskCount: 2,
    subtasks: [
      {
        guid: 'sub_1',
        summary: '对接 lark-cli 与 OpenAPI v2 任务查询',
        completed: true,
        completedAtMs: 1794150000000
      },
      {
        guid: 'sub_2',
        summary: '支持从任务一键创建工作树并注入上下文 Prompt',
        completed: false,
        completedAtMs: null
      }
    ],
    comments: [
      {
        id: 'c_1',
        content: '已完成基础协议设计，准备联调工作树创建。',
        creatorName: 'Alex',
        createdAtMs: 1794170000000
      }
    ],
    source: 'lark-cli',
    suggestedBranch: 'lark-t100001-orca-agent'
  },
  '22222222-2222-4222-8222-222222222222': {
    guid: '22222222-2222-4222-8222-222222222222',
    taskId: 't100002',
    summary: '优化 Lark OAuth 授权过期提醒与设备流登录体验',
    description: '当检测到 refresh_token 过期时展示一键授权入口。',
    completed: false,
    status: 'todo',
    dueAtMs: 1794600000000,
    dueIsAllDay: true,
    createdAtMs: 1794110000000,
    updatedAtMs: 1794160000000,
    completedAtMs: null,
    url: 'https://applink.larkoffice.com/client/todo/task?guid=22222222-2222-4222-8222-222222222222',
    creator: { id: 'ou_1', name: 'Alex', role: 'creator' },
    assignees: [{ id: 'ou_1', name: 'Alex', role: 'assignee' }],
    followers: [],
    tasklistGuids: ['tl_1'],
    tasklistNames: ['Orca 插件迭代'],
    subtaskCount: 0,
    subtasks: [],
    comments: [],
    source: 'lark-cli',
    suggestedBranch: 'lark-t100002-oauth'
  }
}

export default defineCheck({
  empty: {},
  populated: {
    storage: {
      'lark.tasks.cache.v2': SAMPLE_TASKS,
      'lark.workspace.links.v1': {
        '11111111-1111-4111-8111-111111111111': [
          {
            workspaceId: 'ws-1',
            linkedAtMs: 1794180000000
          }
        ]
      }
    },
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'lark-t100001-orca-agent',
            path: '/Users/me/orca/workspaces/lark-t100001-orca-agent',
            branch: 'lark-t100001-orca-agent',
            hostId: null
          }
        ],
        truncated: false
      },
      'workspace.readContext': {
        branch: 'lark-t100001-orca-agent',
        displayName: 'lark-t100001-orca-agent',
        terminals: [{ id: 'term-1', title: 'Codex' }]
      },
      'agents.list': {
        agents: [
          {
            terminalId: 'term-1',
            title: 'Codex',
            agent: 'codex',
            state: 'working',
            stateStartedAt: 1794180000000
          }
        ]
      }
    }
  },
  detailView: {
    storage: {
      'lark.tasks.cache.v2': SAMPLE_TASKS,
      'lark.workspace.links.v1': {
        '11111111-1111-4111-8111-111111111111': [
          {
            workspaceId: 'ws-1',
            linkedAtMs: 1794180000000
          }
        ]
      }
    },
    persisted: {
      workspace: {
        'lark.selectedTaskGuid': '11111111-1111-4111-8111-111111111111'
      }
    },
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'lark-t100001-orca-agent',
            path: '/Users/me/orca/workspaces/lark-t100001-orca-agent',
            branch: 'lark-t100001-orca-agent',
            hostId: null
          }
        ],
        truncated: false
      },
      'workspace.readContext': {
        branch: 'lark-t100001-orca-agent',
        displayName: 'lark-t100001-orca-agent',
        terminals: [{ id: 'term-1', title: 'Codex' }]
      },
      'agents.list': {
        agents: [
          {
            terminalId: 'term-1',
            title: 'Codex',
            agent: 'codex',
            state: 'working',
            stateStartedAt: 1794180000000
          }
        ]
      }
    }
  }
})
