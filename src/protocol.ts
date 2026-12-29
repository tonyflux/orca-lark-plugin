// Panel <-> Worker typed contract for Lark Tasks plugin (strict JsonValue: null instead of undefined).
export type LarkLocale = 'zh' | 'en'
export type LarkTaskFilter = 'assigned' | 'related' | 'linked' | 'tasklists' | 'done'
export type LarkCompletionFilter = 'incomplete' | 'all' | 'completed'
export type PromptTemplateId = 'implementation' | 'bug' | 'test-plan' | 'pr-summary' | 'custom'
export type StartWorkMode = 'worktree' | 'workspace-agent'

export interface LarkMember {
  id: string
  name: string
  role: 'assignee' | 'follower' | 'creator' | 'editor'
}

export interface LarkSubtask {
  guid: string
  summary: string
  completed: boolean
  completedAtMs: number | null
}

export interface LarkComment {
  id: string
  content: string
  creatorName: string
  creatorKind?: 'self' | 'unknown'
  createdAtMs: number
}

export interface LarkTasklistSummary {
  guid: string
  name: string
  creatorName: string | null
  updatedAtMs: number | null
}

export interface LinkedWorkspaceAgent {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
}

export interface LinkedWorkspaceInfo {
  workspaceId: string
  name: string
  path: string
  branch: string | null
  kind: 'worktree' | 'folder'
  repoId: string | null
  linkedAtMs: number
  agents: LinkedWorkspaceAgent[]
}

export interface LarkTaskItem {
  guid: string
  taskId: string
  summary: string
  description: string
  completed: boolean
  status: 'todo' | 'done'
  dueAtMs: number | null
  dueIsAllDay: boolean
  createdAtMs: number
  updatedAtMs: number
  completedAtMs: number | null
  url: string
  creator: LarkMember | null
  assignees: LarkMember[]
  followers: LarkMember[]
  tasklistGuids: string[]
  tasklistNames: string[]
  subtaskCount: number
  subtasks: LarkSubtask[]
  comments: LarkComment[]
  source: 'lark-cli' | 'openapi' | 'local'
  suggestedBranch: string
  linkedWorkspaces: LinkedWorkspaceInfo[]
}

export interface OrcaRepoTarget {
  id: string
  name: string
  path: string
  kind: 'git' | 'folder'
  defaultBaseRef: string | null
}

export interface OrcaWorkspaceTarget {
  id: string
  name: string
  path: string
  branch: string | null
  kind: 'worktree' | 'folder'
}

export interface ActiveWorkspaceContext {
  branch: string
  displayName: string
}

export interface LarkAuthState {
  mode: 'lark-cli' | 'openapi' | 'local-only'
  connected: boolean
  cliInstalled: boolean
  cliPath: string | null
  appId: string | null
  brand: 'lark' | 'feishu'
  userName: string | null
  userOpenId: string | null
  userTokenStatus: 'ready' | 'expired' | 'missing' | 'openapi-token'
  botReady: boolean
  missingScopes: string[]
  consoleUrl: string | null
  pendingVerificationUrl: string | null
  pendingUserCode: string | null
  message: string
}

export interface LarkStateSnapshot {
  auth: LarkAuthState
  tasks: LarkTaskItem[]
  tasklists: LarkTasklistSummary[]
  repos: OrcaRepoTarget[]
  workspaces: OrcaWorkspaceTarget[]
  activeContext: ActiveWorkspaceContext | null
  defaultAgent: string
  branchPrefix: string
  customPromptTemplate: string
  lastSyncedAtMs: number | null
  syncWarning: string | null
}

export interface StartWorkInput {
  taskGuid: string
  mode: StartWorkMode
  agent: string
  prompt: string
  branchName: string
  worktreeName: string | null
  repoId: string | null
  workspaceId: string | null
  parentWorktree: 'active' | 'none'
}

export interface StartWorkResult {
  ok: boolean
  mode: StartWorkMode
  workspaceId: string | null
  worktreePath: string | null
  branchName: string | null
  agentHandle: string | null
  message: string
  task: LarkTaskItem | null
}

declare module 'orca' {
  interface PluginRequests {
    'lark.locale': {
      input: { locale: LarkLocale }
      output: { ok: true }
    }
    'lark.snapshot': {
      input:
        | {
            filter?: LarkTaskFilter
            completion?: LarkCompletionFilter
            query?: string
            tasklistGuid?: string | null
            forceRefresh?: boolean
            cacheOnly?: boolean
          }
        | undefined
      output: LarkStateSnapshot
    }
    'lark.task.detail': {
      input: { taskGuid: string; refreshRemote: boolean }
      output: { task: LarkTaskItem | null; warning: string | null }
    }
    'lark.task.create': {
      input: {
        summary: string
        description: string | null
        due: string | null
        tasklistGuid: string | null
        assignToMe: boolean
        urlOrGuid: string | null
      }
      output: { task: LarkTaskItem; warning: string | null }
    }
    'lark.task.update': {
      input: {
        taskGuid: string
        summary: string | null
        description: string | null
        due: string | null
      }
      output: { task: LarkTaskItem; warning: string | null }
    }
    'lark.task.openInClient': {
      input: { taskGuid: string; url: string | null; taskId: string | null }
      output: { ok: boolean; deeplink: string; message: string }
    }
    'lark.task.toggleStatus': {
      input: { taskGuid: string; completed: boolean }
      output: { task: LarkTaskItem; warning: string | null }
    }
    'lark.task.addSubtask': {
      input: { taskGuid: string; summary: string }
      output: { task: LarkTaskItem; warning: string | null }
    }
    'lark.task.addComment': {
      input: { taskGuid: string; content: string }
      output: { task: LarkTaskItem; warning: string | null }
    }
    'lark.task.deleteLocal': {
      input: { taskGuid: string }
      output: { ok: boolean }
    }
    'lark.work.start': {
      input: StartWorkInput
      output: StartWorkResult
    }
    'lark.work.openWorkspace': {
      input: { workspaceId: string }
      output: { opened: boolean }
    }
    'lark.work.linkWorkspace': {
      input: { taskGuid: string; workspaceId: string }
      output: { task: LarkTaskItem | null }
    }
    'lark.work.unlinkWorkspace': {
      input: { taskGuid: string; workspaceId: string }
      output: { task: LarkTaskItem | null }
    }
    'lark.prompt.saveTemplate': {
      input: { template: string }
      output: { ok: boolean }
    }
    'lark.auth.status': {
      input: { notify?: boolean } | undefined
      output: {
        auth: LarkAuthState
        changed: boolean
      }
    }
    'lark.auth.startDeviceLogin': {
      input: { scope?: string | null } | undefined
      output: {
        ok: boolean
        verificationUrl: string | null
        userCode: string | null
        message: string
        auth: LarkAuthState
      }
    }
    'lark.auth.saveCredentials': {
      input: {
        brand: 'lark' | 'feishu'
        appId: string
        appSecret: string | null
        userAccessToken: string | null
      }
      output: { auth: LarkAuthState; message: string }
    }
  }

  interface PluginPanelEvents {
    'lark.state.changed': {
      reason: string
      updatedAtMs: number
      auth?: LarkAuthState
      message?: string | null
    }
  }
}
