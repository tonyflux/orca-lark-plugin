// Declarative Orca sidebar panel for Lark Tasks, modeled after Orca's native TaskPage & IssueWorkspace.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  Input,
  KeyValue,
  List,
  ListItem,
  Markdown,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type IconName,
  type PanelContext,
  type Tone
} from 'orca'
import {
  buildSuggestedBranchName,
  cleanTaskSummaryForDisplay,
  DEFAULT_CUSTOM_TEMPLATE,
  formatLocalTime,
  PROMPT_TEMPLATES,
  renderTaskPrompt
} from './prompts'
import type {
  LarkCompletionFilter,
  LarkStateSnapshot,
  LarkTaskFilter,
  LarkTaskItem,
  PromptTemplateId,
  StartWorkMode
} from './protocol'

const AGENT_OPTIONS = [
  { value: 'codex', label: 'Codex' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'omp', label: 'OMP' },
  { value: 'pi', label: 'Pi' },
  { value: 'grok', label: 'Grok' },
  { value: 'opencode', label: 'OpenCode' }
] as const

const COMPLETION_OPTIONS = [
  { value: 'incomplete', label: '待办' },
  { value: 'all', label: '全部' },
  { value: 'completed', label: '已完成' }
] as const

const START_MODE_SELECT_OPTIONS = [
  { value: 'worktree', label: '新建 Git 工作树并启动 Agent' },
  { value: 'workspace-agent', label: '在现有工作区启动新 Agent' }
] as const

// Persisted & session atoms
const snapshotAtom = atom<LarkStateSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyActionAtom = atom<string | null>(null)
const bannerAtom = atom<{ tone: Tone; text: string } | null>(null)

const activeFilterAtom = atom<LarkTaskFilter>('lark.filter', 'assigned', { persist: 'plugin' })
const completionFilterAtom = atom<LarkCompletionFilter>('lark.completion', 'incomplete', {
  persist: 'plugin'
})
const searchQueryAtom = atom<string>('lark.search', '')
const selectedTasklistGuidAtom = atom<string>('lark.tasklistGuid', '')

const selectedTaskGuidAtom = atom<string | null>('lark.selectedTaskGuid', null, {
  persist: 'workspace'
})
const showCreateCardAtom = atom<boolean>('lark.showCreate', false)
const showConnectionCardAtom = atom<boolean>('lark.showConnect', false)
const editingTaskAtom = atom<boolean>('lark.editingTask', false)

// Create task form atoms
const newTaskSummaryAtom = atom<string>('lark.new.summary', '')
const newTaskDescAtom = atom<string>('lark.new.desc', '')
const newTaskDueAtom = atom<string>('lark.new.due', '')
const newTaskUrlAtom = atom<string>('lark.new.url', '')
const newTaskAssignMeAtom = atom<boolean>('lark.new.assignMe', true)

// Edit task form atoms
const editSummaryAtom = atom<string>('lark.edit.summary', '')
const editDescAtom = atom<string>('lark.edit.desc', '')
const editDueAtom = atom<string>('lark.edit.due', '')

// Subtask & comment draft atoms
const newSubtaskSummaryAtom = atom<string>('lark.subtask.draft', '')
const newCommentContentAtom = atom<string>('lark.comment.draft', '')

// Start work composer atoms
const startModeAtom = atom<StartWorkMode>('lark.start.mode', 'worktree', { persist: 'plugin' })
const selectedAgentAtom = atom<string>('lark.start.agent', 'codex', { persist: 'plugin' })
const selectedRepoIdAtom = atom<string>('lark.start.repoId', '')
const selectedWorkspaceIdAtom = atom<string>('lark.start.workspaceId', '')
const branchNameDraftAtom = atom<string>('lark.start.branch', '')
const parentLineageAtom = atom<'none' | 'active'>('lark.start.parent', 'none', {
  persist: 'plugin'
})
const promptTemplateIdAtom = atom<PromptTemplateId>('lark.start.templateId', 'implementation', {
  persist: 'plugin'
})
const customTemplateDraftAtom = atom<string>(
  'lark.start.customTemplate',
  DEFAULT_CUSTOM_TEMPLATE,
  { persist: 'plugin' }
)
const extraPromptAtom = atom<string>('lark.start.extraPrompt', '')
const linkExistingWsIdAtom = atom<string>('lark.link.wsId', '')

// Connection settings form atoms
const authBrandAtom = atom<'lark' | 'feishu'>('lark.auth.brand', 'lark')
const authAppIdAtom = atom<string>('lark.auth.appId', '')
const authAppSecretAtom = atom<string>('lark.auth.appSecret', '')
const authUserTokenAtom = atom<string>('lark.auth.userToken', '')

function syncTaskIntoEditorAndStartAtoms(
  task: LarkTaskItem | null,
  snap: LarkStateSnapshot | null
): void {
  if (!task) return
  set(editSummaryAtom, task.summary)
  set(editDescAtom, task.description)
  set(editDueAtom, task.dueAtMs ? formatLocalTime(task.dueAtMs, true) : '')
  const prefix = snap?.branchPrefix || 'lark-'
  set(
    branchNameDraftAtom,
    task.suggestedBranch || buildSuggestedBranchName(task, prefix)
  )
}

export async function refreshSnapshot(forceRefresh = false): Promise<void> {
  set(loadingAtom, true)
  try {
    const snap = await plugin.request('lark.snapshot', {
      filter: read(activeFilterAtom),
      completion: read(completionFilterAtom),
      query: read(searchQueryAtom),
      tasklistGuid: read(selectedTasklistGuidAtom) || null,
      forceRefresh
    })
    set(snapshotAtom, snap)
    set(authBrandAtom, snap.auth.brand)
    if (snap.auth.appId) set(authAppIdAtom, snap.auth.appId)
    if (snap.defaultAgent && !read(selectedAgentAtom)) {
      set(selectedAgentAtom, snap.defaultAgent)
    }
    if (snap.customPromptTemplate) {
      set(customTemplateDraftAtom, snap.customPromptTemplate)
    }
    if (!read(selectedRepoIdAtom) && snap.repos.length > 0) {
      const firstGitRepo = snap.repos.find((r) => r.kind === 'git') ?? snap.repos[0]
      set(selectedRepoIdAtom, firstGitRepo.id)
    }
    if (!read(selectedWorkspaceIdAtom) && snap.workspaces.length > 0) {
      const activeWs = snap.workspaces.find(
        (w) =>
          snap.activeContext &&
          (w.branch === snap.activeContext.branch || w.name === snap.activeContext.displayName)
      )
      set(selectedWorkspaceIdAtom, (activeWs ?? snap.workspaces[0]).id)
    }

    const currentGuid = read(selectedTaskGuidAtom)
    if (currentGuid) {
      const found = snap.tasks.find((t) => t.guid === currentGuid) ?? null
      if (found) {
        syncTaskIntoEditorAndStartAtoms(found, snap)
      }
    }
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '加载 Lark 任务失败'
    })
  } finally {
    set(loadingAtom, false)
  }
}

async function selectTask(taskGuid: string | null): Promise<void> {
  set(selectedTaskGuidAtom, taskGuid)
  set(editingTaskAtom, false)
  if (!taskGuid) return
  const snap = read(snapshotAtom)
  const localTask = snap?.tasks.find((t) => t.guid === taskGuid) ?? null
  if (localTask) {
    syncTaskIntoEditorAndStartAtoms(localTask, snap)
  }
  try {
    const res = await plugin.request('lark.task.detail', {
      taskGuid,
      refreshRemote: Boolean(snap?.auth.connected && localTask?.source !== 'local')
    })
    if (res.task && snap) {
      const nextTasks = snap.tasks.some((t) => t.guid === res.task!.guid)
        ? snap.tasks.map((t) => (t.guid === res.task!.guid ? res.task! : t))
        : [res.task, ...snap.tasks]
      const nextSnap = { ...snap, tasks: nextTasks }
      set(snapshotAtom, nextSnap)
      syncTaskIntoEditorAndStartAtoms(res.task, nextSnap)
    }
  } catch {
    // Keep cached task view
  }
}

async function handleOpenInLarkClient(task: LarkTaskItem): Promise<void> {
  try {
    const res = await plugin.request('lark.task.openInClient', {
      taskGuid: task.guid,
      url: task.url || null,
      taskId: task.taskId || null
    })
    if (!res.ok) {
      set(bannerAtom, { tone: 'warning', text: res.message })
    }
  } catch {
    try {
      await shell.openExternal(task.url)
    } catch {
      // Ignore if cancelled
    }
  }
}

async function handleCreateTask(): Promise<void> {
  const summary = read(newTaskSummaryAtom).trim()
  const urlOrGuid = read(newTaskUrlAtom).trim()
  if (!summary && !urlOrGuid) {
    set(bannerAtom, { tone: 'warning', text: '请输入任务标题，或粘贴 Lark 任务链接 / GUID' })
    return
  }
  set(busyActionAtom, 'create')
  try {
    const res = await plugin.request('lark.task.create', {
      summary: summary || `Lark 导入任务 ${urlOrGuid.slice(-8)}`,
      description: read(newTaskDescAtom).trim() || null,
      due: read(newTaskDueAtom).trim() || null,
      tasklistGuid: read(selectedTasklistGuidAtom) || null,
      assignToMe: read(newTaskAssignMeAtom),
      urlOrGuid: urlOrGuid || null
    })
    set(newTaskSummaryAtom, '')
    set(newTaskDescAtom, '')
    set(newTaskDueAtom, '')
    set(newTaskUrlAtom, '')
    set(showCreateCardAtom, false)
    set(bannerAtom, {
      tone: 'success',
      text:
        res.warning ||
        `已添加任务「${cleanTaskSummaryForDisplay(res.task.summary).slice(0, 28)}」`
    })
    await refreshSnapshot(false)
    await selectTask(res.task.guid)
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '创建 Lark 任务失败'
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleSaveTaskEdit(taskGuid: string): Promise<void> {
  const summary = read(editSummaryAtom).trim()
  if (!summary) {
    set(bannerAtom, { tone: 'warning', text: '任务标题不能为空' })
    return
  }
  set(busyActionAtom, 'edit')
  try {
    const res = await plugin.request('lark.task.update', {
      taskGuid,
      summary,
      description: read(editDescAtom),
      due: read(editDueAtom).trim() || null
    })
    set(editingTaskAtom, false)
    set(bannerAtom, {
      tone: res.warning ? 'warning' : 'success',
      text: res.warning || '任务详情已保存'
    })
    await refreshSnapshot(false)
    syncTaskIntoEditorAndStartAtoms(res.task, read(snapshotAtom))
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '更新任务失败'
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleToggleTaskStatus(task: LarkTaskItem): Promise<void> {
  set(busyActionAtom, 'status')
  try {
    const nextCompleted = !task.completed
    const res = await plugin.request('lark.task.toggleStatus', {
      taskGuid: task.guid,
      completed: nextCompleted
    })
    set(bannerAtom, {
      tone: 'success',
      text: res.warning || (nextCompleted ? '已标记任务为完成' : '已重新打开任务')
    })
    await refreshSnapshot(false)
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '更改任务状态失败'
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleAddSubtask(taskGuid: string): Promise<void> {
  const summary = read(newSubtaskSummaryAtom).trim()
  if (!summary) return
  set(busyActionAtom, 'subtask')
  try {
    await plugin.request('lark.task.addSubtask', { taskGuid, summary })
    set(newSubtaskSummaryAtom, '')
    await refreshSnapshot(false)
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '添加子任务失败'
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleAddComment(taskGuid: string): Promise<void> {
  const content = read(newCommentContentAtom).trim()
  if (!content) return
  set(busyActionAtom, 'comment')
  try {
    const res = await plugin.request('lark.task.addComment', { taskGuid, content })
    set(newCommentContentAtom, '')
    set(bannerAtom, {
      tone: res.warning ? 'warning' : 'success',
      text: res.warning || '评论已发送'
    })
    await refreshSnapshot(false)
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '发送评论失败'
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleStartWork(task: LarkTaskItem): Promise<void> {
  const snap = read(snapshotAtom)
  const mode = read(startModeAtom)
  const agent = read(selectedAgentAtom) || snap?.defaultAgent || 'codex'
  const templateId = read(promptTemplateIdAtom)
  const customTemplate = read(customTemplateDraftAtom)
  const extraPrompt = read(extraPromptAtom)
  const prompt = renderTaskPrompt(templateId, task, extraPrompt, customTemplate)
  const branchName =
    read(branchNameDraftAtom).trim() ||
    task.suggestedBranch ||
    buildSuggestedBranchName(task, snap?.branchPrefix || 'lark-')

  set(busyActionAtom, 'start-work')
  try {
    if (templateId === 'custom') {
      await plugin.request('lark.prompt.saveTemplate', { template: customTemplate })
    }
    const res = await plugin.request('lark.work.start', {
      taskGuid: task.guid,
      mode,
      agent,
      prompt,
      branchName,
      worktreeName: branchName,
      repoId: read(selectedRepoIdAtom) || null,
      workspaceId: read(selectedWorkspaceIdAtom) || null,
      parentWorktree: read(parentLineageAtom)
    })
    set(bannerAtom, {
      tone: res.ok ? 'success' : 'danger',
      text: res.message
    })
    await refreshSnapshot(false)
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '启动工作区失败'
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleDeviceLogin(scope?: string): Promise<void> {
  set(busyActionAtom, 'login')
  try {
    const res = await plugin.request('lark.auth.startDeviceLogin', {
      scope: scope ?? null
    })
    const currentSnap = read(snapshotAtom)
    if (currentSnap && res.auth) {
      set(snapshotAtom, { ...currentSnap, auth: res.auth })
    }
    set(bannerAtom, {
      tone: res.ok ? 'accent' : 'warning',
      text: res.message
    })
    if (res.ok && res.verificationUrl) {
      try {
        await shell.openExternal(res.verificationUrl)
      } catch {
        // User can also click the verification URL button directly
      }
    }
    if (!currentSnap || (res.auth.connected && !res.auth.pendingVerificationUrl)) {
      await refreshSnapshot(Boolean(res.auth.connected))
    }
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '启动 Lark 授权失败'
    })
  } finally {
    set(busyActionAtom, null)
  }
}

async function handleSaveCredentials(): Promise<void> {
  set(busyActionAtom, 'save-creds')
  try {
    const res = await plugin.request('lark.auth.saveCredentials', {
      brand: read(authBrandAtom),
      appId: read(authAppIdAtom),
      appSecret: read(authAppSecretAtom) || null,
      userAccessToken: read(authUserTokenAtom) || null
    })
    set(authAppSecretAtom, '')
    set(authUserTokenAtom, '')
    set(bannerAtom, {
      tone: res.auth.connected ? 'success' : 'accent',
      text: res.message
    })
    await refreshSnapshot(true)
  } catch (err) {
    set(bannerAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : '保存 Lark 配置失败'
    })
  } finally {
    set(busyActionAtom, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('lark.state.changed', (ev) => {
      const reason = ev?.reason ?? ''
      if (ev?.auth) {
        const currentSnap = read(snapshotAtom)
        if (currentSnap) {
          set(snapshotAtom, { ...currentSnap, auth: ev.auth })
        }
        if (reason === 'auth.completed' || (reason === 'auth.changed' && ev.auth.connected)) {
          set(bannerAtom, {
            tone: 'success',
            text: ev.message || ev.auth.message || 'Lark 授权登录成功'
          })
        } else if (reason === 'auth.failed' || reason === 'auth.expired') {
          set(bannerAtom, {
            tone: 'danger',
            text: ev.message || 'Lark 授权未完成，请重试'
          })
        }
      } else if (ev?.message && (reason === 'auth.failed' || reason === 'auth.expired')) {
        set(bannerAtom, {
          tone: 'danger',
          text: ev.message
        })
      }
      const force =
        reason === 'command.refresh' ||
        (reason.startsWith('auth.') &&
          (ev?.auth
            ? ev.auth.connected
            : reason === 'auth.completed' ||
              reason === 'auth.changed' ||
              reason === 'auth.updated'))
      void refreshSnapshot(force)
    })
  )
  ctx.subscriptions.push(
    on('workspace.changed', () => {
      void refreshSnapshot(false)
    })
  )
  ctx.subscriptions.push(
    on('agent.status.changed', () => {
      void refreshSnapshot(false)
    })
  )
  void refreshSnapshot(false)
}

function renderAgentStateBadge(state: 'working' | 'blocked' | 'waiting' | 'done') {
  if (state === 'working') return <Badge tone="accent">运行中</Badge>
  if (state === 'blocked') return <Badge tone="danger">需确认</Badge>
  if (state === 'waiting') return <Badge tone="warning">等待输入</Badge>
  return <Badge tone="success">已完成</Badge>
}

interface TaskVisualStyle {
  icon: IconName
  tone: 'accent' | 'success' | 'warning' | 'danger'
  solid: boolean
  tag: string
}

/** Assigns a colorful, varied icon badge and semantic tag to each Lark task so the list looks vivid and scannable. */
function resolveTaskVisual(t: LarkTaskItem): TaskVisualStyle {
  if (t.completed) {
    return { icon: 'check', tone: 'success', solid: true, tag: '已完成' }
  }
  if (t.linkedWorkspaces.length > 0) {
    return { icon: 'branch', tone: 'accent', solid: true, tag: '已关联工作区' }
  }
  if (t.dueAtMs && t.dueAtMs < Date.now()) {
    return { icon: 'warning', tone: 'danger', solid: true, tag: '已逾期' }
  }
  const text = `${t.summary} ${t.description}`
  if (/故障|卡在|失败|报错|异常|bug|invalid|排查|慢|丢了|问题/i.test(text)) {
    return { icon: 'bug', tone: 'danger', solid: false, tag: '缺陷排查' }
  }
  if (/gitlab|github|proto|接口|cli|sdk|api|gcid|代码|实现|逻辑/i.test(text)) {
    return { icon: 'code', tone: 'accent', solid: false, tag: '代码研发' }
  }
  if (/数据|统计|人数|订单|收益|分成|金额|cpa|cps|上报|日志/i.test(text)) {
    return { icon: 'bar-chart-3', tone: 'success', solid: false, tag: '数据统计' }
  }
  if (/证书|域名|服务器|rds|pod|监控|es|ip|轮转|配置|部署/i.test(text)) {
    return { icon: 'cloud', tone: 'warning', solid: false, tag: '运维配置' }
  }
  if (/优化|需求|方案|评估|讨论|引导|设计/i.test(text)) {
    return { icon: 'lightbulb', tone: 'accent', solid: false, tag: '需求优化' }
  }
  const fallbackPalette: readonly TaskVisualStyle[] = [
    { icon: 'zap', tone: 'warning', solid: false, tag: '待办' },
    { icon: 'rocket', tone: 'accent', solid: false, tag: '待办' },
    { icon: 'layers', tone: 'success', solid: false, tag: '待办' },
    { icon: 'wrench', tone: 'danger', solid: false, tag: '待办' }
  ]
  const codeSum = t.guid.charCodeAt(0) + t.guid.charCodeAt(1) + t.guid.charCodeAt(2)
  return fallbackPalette[codeSum % fallbackPalette.length]
}

function buildTaskSubtitle(t: LarkTaskItem, tag: string): string {
  const parts: string[] = [t.taskId, tag]
  if (t.linkedWorkspaces.length > 0) {
    const ws = t.linkedWorkspaces[0]
    const working = ws.agents.some((a) => a.state === 'working')
    parts.push(`${working ? '⚡ ' : ''}${ws.name}`)
  } else if (!t.completed && t.dueAtMs) {
    const overdue = t.dueAtMs < Date.now()
    parts.push(`${overdue ? '逾期 ' : '截止 '}${formatLocalTime(t.dueAtMs, 'short-date')}`)
  }
  parts.push(formatLocalTime(t.createdAtMs, 'short-date'))
  return parts.join(' · ')
}

function renderTaskRow(t: LarkTaskItem) {
  const visual = resolveTaskVisual(t)
  const cleanTitle = cleanTaskSummaryForDisplay(t.summary)
  const hasWs = t.linkedWorkspaces.length > 0

  return (
    <Box
      key={t.guid}
      direction="row"
      align="center"
      gap="xs"
      paddingX="xs"
      border={hasWs ? 'accent' : true}
      radius="md"
      background={hasWs ? 'accent' : 'card'}
    >
      {/* Left: Colorful category icon button */}
      <Box
        background={visual.tone}
        border={visual.tone}
        radius="md"
        shrink={false}
      >
        <IconButton
          icon={visual.icon}
          label={`${visual.tag}: ${cleanTitle}`}
          tooltip={`${visual.tag} · 点击查看任务详情`}
          size="xs"
          variant={visual.solid ? 'solid' : 'ghost'}
          tone={visual.tone}
          onPress={() => void selectTask(t.guid)}
        />
      </Box>

      {/* Center: Clickable title + metadata row */}
      <Box grow>
        <List label={cleanTitle}>
          <ListItem
            title={cleanTitle}
            description={buildTaskSubtitle(t, visual.tag)}
            onPress={() => void selectTask(t.guid)}
          />
        </List>
      </Box>

      {/* Right: Vivid quick-action icon buttons */}
      <Row gap="xs">
        <Box
          background={hasWs ? 'success' : 'accent'}
          border={hasWs ? 'success' : 'accent'}
          radius="sm"
          shrink={false}
        >
          <IconButton
            icon={hasWs ? 'play' : 'rocket'}
            label={hasWs ? `打开已关联工作区: ${cleanTitle}` : `从任务启动工作区: ${cleanTitle}`}
            tooltip={hasWs ? '打开已关联的 Orca 工作区' : '从该任务启动工作区 & Agent'}
            size="xs"
            variant={hasWs ? 'solid' : 'ghost'}
            tone={hasWs ? 'success' : 'accent'}
            onPress={() => {
              if (hasWs) {
                void plugin.request('lark.work.openWorkspace', {
                  workspaceId: t.linkedWorkspaces[0].workspaceId
                })
              } else {
                void selectTask(t.guid)
              }
            }}
          />
        </Box>
        <IconButton
          icon="open-external"
          label={`在 Lark 中打开: ${cleanTitle}`}
          tooltip="直接拉起 Lark 桌面客户端打开任务"
          size="xs"
          variant="ghost"
          onPress={() => void handleOpenInLarkClient(t)}
        />
      </Row>
    </Box>
  )
}

function renderTaskWorkspaceDetail(task: LarkTaskItem, snap: LarkStateSnapshot) {
  const isEditing = read(editingTaskAtom)
  const busy = read(busyActionAtom)
  const startMode = read(startModeAtom)
  const selectedAgent = read(selectedAgentAtom) || snap.defaultAgent || 'codex'
  const templateId = read(promptTemplateIdAtom)
  const customTemplate = read(customTemplateDraftAtom)
  const extraPrompt = read(extraPromptAtom)
  const branchDraft =
    read(branchNameDraftAtom) ||
    task.suggestedBranch ||
    buildSuggestedBranchName(task, snap.branchPrefix)
  const renderedPrompt = renderTaskPrompt(templateId, task, extraPrompt, customTemplate)
  const visual = resolveTaskVisual(task)

  const repoOptions =
    snap.repos.length > 0
      ? snap.repos.map((r) => ({
          value: r.id,
          label: `${r.name} (${r.kind === 'folder' ? '目录' : 'Git'})`
        }))
      : [{ value: '', label: '当前项目 (自动推断)' }]

  const workspaceOptions =
    snap.workspaces.length > 0
      ? snap.workspaces.map((w) => ({
          value: w.id,
          label: `${w.name}${w.branch ? ` [${w.branch}]` : ''}`
        }))
      : [{ value: '', label: '暂无可用工作区', disabled: true }]

  const kvItems = [
    { label: '任务标识', value: task.taskId, code: true },
    { label: '任务 GUID', value: task.guid, code: true },
    {
      label: '状态',
      value: task.completed ? '已完成' : '待办',
      tone: (task.completed ? 'success' : 'accent') as Tone
    },
    {
      label: '负责人',
      value:
        task.assignees.length > 0
          ? task.assignees.map((a) => a.name || a.id).join(', ')
          : '未分配'
    },
    {
      label: '截止时间',
      value: task.dueAtMs ? formatLocalTime(task.dueAtMs, task.dueIsAllDay) : '未设置',
      tone: (task.dueAtMs && !task.completed && task.dueAtMs < Date.now()
        ? 'danger'
        : 'neutral') as Tone
    },
    { label: '建议分支', value: branchDraft, code: true }
  ]

  const cleanTitle = cleanTaskSummaryForDisplay(task.summary)

  return (
    <Stack gap="sm">
      {/* Compact Top Navigation Bar */}
      <Row justify="between" align="center" wrap>
        <Button
          variant="outline"
          size="xs"
          onPress={() => void selectTask(null)}
        >
          ← 返回列表
        </Button>
        <Row gap="xs" align="center">
          <Button
            variant="outline"
            size="xs"
            icon="open-external"
            tooltip="直接拉起本地 Lark 桌面客户端打开任务详情"
            onPress={() => void handleOpenInLarkClient(task)}
          >
            在 Lark 中打开
          </Button>
          <Button
            variant={task.completed ? 'outline' : 'solid'}
            tone={task.completed ? 'neutral' : 'success'}
            size="xs"
            icon="check"
            disabled={busy === 'status'}
            onPress={() => void handleToggleTaskStatus(task)}
          >
            {task.completed ? '重开' : '完成'}
          </Button>
          <IconButton
            icon="edit"
            label="编辑任务"
            tooltip="编辑标题、描述与截止日期"
            size="xs"
            variant={isEditing ? 'solid' : 'ghost'}
            onPress={() => {
              syncTaskIntoEditorAndStartAtoms(task, snap)
              set(editingTaskAtom, !isEditing)
            }}
          />
          {task.source === 'local' ? (
            <IconButton
              icon="delete"
              label="删除本地任务"
              tooltip="删除本地任务"
              size="xs"
              tone="danger"
              variant="ghost"
              onPress={async () => {
                await plugin.request('lark.task.deleteLocal', {
                  taskGuid: task.guid
                })
                await selectTask(null)
                await refreshSnapshot(false)
              }}
            />
          ) : null}
        </Row>
      </Row>

      {/* Task Content Box */}
      <Box padding="sm" border radius="md" background="card" gap="xs">
        {isEditing ? (
          <Stack gap="xs">
            <Input
              label="任务标题"
              value={read(editSummaryAtom)}
              onChange={(v) => set(editSummaryAtom, v)}
            />
            <Textarea
              label="任务描述 (支持 Markdown)"
              rows={4}
              value={read(editDescAtom)}
              onChange={(v) => set(editDescAtom, v)}
            />
            <Input
              label="截止日期 (YYYY-MM-DD)"
              placeholder="2026-12-31"
              value={read(editDueAtom)}
              onChange={(v) => set(editDueAtom, v)}
            />
            <Row gap="xs">
              <Button
                variant="solid"
                tone="accent"
                size="xs"
                icon="check"
                disabled={busy === 'edit'}
                onPress={() => void handleSaveTaskEdit(task.guid)}
              >
                保存修改
              </Button>
              <Button
                variant="ghost"
                size="xs"
                onPress={() => set(editingTaskAtom, false)}
              >
                取消
              </Button>
            </Row>
          </Stack>
        ) : (
          <Stack gap="xs">
            <Row justify="between" align="center" wrap>
              <Row gap="xs" align="center">
                <Badge tone="neutral">{task.taskId}</Badge>
                <Badge tone={visual.tone}>{visual.tag}</Badge>
                <Badge tone={task.completed ? 'success' : 'accent'}>
                  {task.completed ? '已完成' : '待办'}
                </Badge>
              </Row>
              <Text muted size="xs">
                创建于 {formatLocalTime(task.createdAtMs, 'date')}
                {task.dueAtMs ? ` · 截止 ${formatLocalTime(task.dueAtMs, 'date')}` : ''}
              </Text>
            </Row>
            <Text weight="semibold" size="sm">
              {cleanTitle}
            </Text>
            {task.description.trim() ? (
              <Markdown
                content={task.description.replace(/^\s*\[卡片消息\]\s*/i, '').trim()}
              />
            ) : task.summary.includes('\n') ? (
              <Markdown content={task.summary} />
            ) : null}
          </Stack>
        )}
      </Box>

      {/* Linked Workspaces Box (shown prominently when linked) */}
      {task.linkedWorkspaces.length > 0 ? (
        <Box padding="sm" border="accent" radius="md" background="muted" gap="xs">
          <Row justify="between" align="center">
            <Text size="xs" weight="semibold" tone="accent">
              已关联的 Orca 工作区 ({task.linkedWorkspaces.length})
            </Text>
          </Row>
          {task.linkedWorkspaces.map((ws) => (
            <Box
              key={ws.workspaceId}
              padding="xs"
              border
              radius="sm"
              background="card"
              gap="xs"
            >
              <Row justify="between" align="center" wrap>
                <Text weight="semibold" size="xs" truncate>
                  {ws.name}
                </Text>
                <Row gap="xs">
                  <Button
                    variant="solid"
                    tone="accent"
                    size="xs"
                    icon="play"
                    onPress={() => {
                      void plugin.request('lark.work.openWorkspace', {
                        workspaceId: ws.workspaceId
                      })
                    }}
                  >
                    打开工作区
                  </Button>
                  <IconButton
                    icon="close"
                    label="取消关联此工作区"
                    size="xs"
                    variant="ghost"
                    onPress={() => {
                      void plugin
                        .request('lark.work.unlinkWorkspace', {
                          taskGuid: task.guid,
                          workspaceId: ws.workspaceId
                        })
                        .then(() => refreshSnapshot(false))
                    }}
                  />
                </Row>
              </Row>
              {ws.branch ? (
                <Text muted size="xs" truncate>
                  分支: {ws.branch}
                </Text>
              ) : null}
              {ws.agents.length > 0 ? (
                <Row gap="xs" align="center" wrap>
                  {ws.agents.map((ag, idx) => (
                    <Row key={`${ag.terminalId ?? idx}`} gap="xs" align="center">
                      <Text size="xs" weight="medium">
                        {ag.title || ag.agent || 'Agent'}
                      </Text>
                      {renderAgentStateBadge(ag.state)}
                      <RelativeTime at={ag.stateStartedAt} format="short" muted />
                    </Row>
                  ))}
                </Row>
              ) : null}
            </Box>
          ))}
        </Box>
      ) : null}

      {/* Streamlined Start Work Composer */}
      <Card
        title={
          task.linkedWorkspaces.length > 0
            ? '再启动一个工作树或发送提示词'
            : '从任务开始工作 (启动工作区 & Agent)'
        }
      >
        <Stack gap="xs">
          <Select
            label="启动方式"
            value={startMode}
            options={START_MODE_SELECT_OPTIONS}
            onChange={(v) => set(startModeAtom, v as StartWorkMode)}
          />

          <Grid columns={2} gap="xs">
            {startMode === 'worktree' ? (
              <Select
                label="目标项目"
                value={read(selectedRepoIdAtom)}
                options={repoOptions}
                onChange={(v) => set(selectedRepoIdAtom, v)}
              />
            ) : (
              <Select
                label="目标工作区"
                value={read(selectedWorkspaceIdAtom)}
                options={workspaceOptions}
                onChange={(v) => set(selectedWorkspaceIdAtom, v)}
              />
            )}
            <Select
              label="AI Agent"
              value={selectedAgent}
              options={AGENT_OPTIONS}
              onChange={(v) => set(selectedAgentAtom, v)}
            />
          </Grid>

          {startMode === 'worktree' ? (
            <Input
              label="工作树 / 分支名称"
              value={branchDraft}
              placeholder="lark-t100003-feature"
              onChange={(v) => set(branchNameDraftAtom, v)}
            />
          ) : null}

          <Select
            label="提示词模板"
            value={templateId}
            options={PROMPT_TEMPLATES.map((p) => ({ value: p.id, label: p.label }))}
            onChange={(v) => set(promptTemplateIdAtom, v as PromptTemplateId)}
          />

          {templateId === 'custom' ? (
            <Textarea
              label="自定义模板 ($lark-task 表示任务快照，$other-prompt 表示附加说明)"
              rows={3}
              value={customTemplate}
              onChange={(v) => set(customTemplateDraftAtom, v)}
            />
          ) : null}

          <Input
            label="附加说明 (可选)"
            placeholder="补充特定文件、仓库约束或实现要求..."
            value={extraPrompt}
            onChange={(v) => set(extraPromptAtom, v)}
          />

          <Collapsible title="预览提示词与高级设置">
            <Stack gap="xs">
              {startMode === 'worktree' ? (
                <Select
                  label="父工作树层级"
                  value={read(parentLineageAtom)}
                  options={[
                    { value: 'none', label: '独立顶层工作树 (--no-parent，推荐)' },
                    { value: 'active', label: '嵌套在当前工作树下 (--parent-worktree active)' }
                  ]}
                  onChange={(v) => set(parentLineageAtom, v as 'none' | 'active')}
                />
              ) : null}
              <CodeView
                label="Agent Prompt Preview"
                code={renderedPrompt}
                language="markdown"
                wrap
                maxHeight="sm"
              />
            </Stack>
          </Collapsible>

          <Button
            variant="solid"
            tone="accent"
            icon="rocket"
            disabled={busy === 'start-work'}
            onPress={() => void handleStartWork(task)}
          >
            {busy === 'start-work'
              ? '正在启动工作区...'
              : startMode === 'worktree'
                ? '创建工作树并启动 Agent'
                : '在工作区启动 Agent'}
          </Button>
        </Stack>
      </Card>

      {/* Subtasks Section */}
      <Collapsible
        title={`子任务 (${task.subtasks.length || task.subtaskCount})`}
        defaultOpen={task.subtasks.length > 0}
      >
        <Stack gap="xs">
          {task.subtasks.length > 0 ? (
            <List label="子任务列表">
              {task.subtasks.map((sub) => (
                <ListItem
                  key={sub.guid}
                  icon={sub.completed ? 'check' : 'flag'}
                  title={sub.summary}
                  description={sub.completed ? '已完成' : '待办'}
                />
              ))}
            </List>
          ) : (
            <Text muted size="xs">
              暂无子任务。
            </Text>
          )}
          <Row gap="xs" align="end">
            <Box grow>
              <Input
                label="新增子任务"
                labelHidden
                placeholder="输入子任务标题，按回车添加..."
                value={read(newSubtaskSummaryAtom)}
                onChange={(v) => set(newSubtaskSummaryAtom, v)}
                onSubmit={() => void handleAddSubtask(task.guid)}
              />
            </Box>
            <Button
              variant="outline"
              size="xs"
              icon="add"
              disabled={busy === 'subtask'}
              onPress={() => void handleAddSubtask(task.guid)}
            >
              添加
            </Button>
          </Row>
        </Stack>
      </Collapsible>

      {/* Comments Section */}
      <Collapsible
        title={`Lark 评论 (${task.comments.length})`}
        defaultOpen={task.comments.length > 0}
      >
        <Stack gap="xs">
          {task.comments.length > 0 ? (
            <Stack gap="xs">
              {task.comments.map((c) => (
                <Box key={c.id} padding="xs" border radius="sm" background="card">
                  <Row justify="between">
                    <Text size="xs" weight="semibold">
                      {c.creatorName}
                    </Text>
                    <RelativeTime at={c.createdAtMs} format="short" muted />
                  </Row>
                  <Text size="xs">{c.content}</Text>
                </Box>
              ))}
            </Stack>
          ) : (
            <Text muted size="xs">
              暂无评论。完成开发后可在此回复 PR 链接与改动摘要。
            </Text>
          )}
          <Textarea
            label="发表 Lark 任务评论"
            labelHidden
            placeholder="输入评论或完成总结 (Cmd+Enter 提交)..."
            rows={2}
            value={read(newCommentContentAtom)}
            onChange={(v) => set(newCommentContentAtom, v)}
            onSubmit={() => void handleAddComment(task.guid)}
          />
          <Row justify="end">
            <Button
              variant="outline"
              size="xs"
              icon="add"
              disabled={busy === 'comment'}
              onPress={() => void handleAddComment(task.guid)}
            >
              发表评论
            </Button>
          </Row>
        </Stack>
      </Collapsible>

      {/* Task Attributes & Manual Link */}
      <Collapsible title="任务元数据与手动关联工作区">
        <Stack gap="sm">
          <KeyValue label="Lark 任务属性" items={kvItems} />
          {snap.workspaces.length > 0 ? (
            <Stack gap="xs">
              <Select
                label="手动关联已有工作区"
                value={read(linkExistingWsIdAtom) || snap.workspaces[0].id}
                options={workspaceOptions}
                onChange={(v) => set(linkExistingWsIdAtom, v)}
              />
              <Button
                variant="outline"
                size="xs"
                icon="link"
                onPress={() => {
                  const wsId = read(linkExistingWsIdAtom) || snap.workspaces[0]?.id
                  if (!wsId) return
                  void plugin
                    .request('lark.work.linkWorkspace', {
                      taskGuid: task.guid,
                      workspaceId: wsId
                    })
                    .then(() => refreshSnapshot(false))
                }}
              >
                关联所选工作区
              </Button>
            </Stack>
          ) : null}
        </Stack>
      </Collapsible>
    </Stack>
  )
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const loading = read(loadingAtom)
  const busy = read(busyActionAtom)
  const banner = read(bannerAtom)
  const activeFilter = read(activeFilterAtom)
  const completionFilter = read(completionFilterAtom)
  const searchQuery = read(searchQueryAtom)
  const selectedTaskGuid = read(selectedTaskGuidAtom)
  const showCreate = read(showCreateCardAtom)
  const showConnect = read(showConnectionCardAtom)

  const selectedTask =
    snap && selectedTaskGuid
      ? snap.tasks.find((t) => t.guid === selectedTaskGuid) ?? null
      : null

  const tasks = snap?.tasks ?? []
  const linkedTasks = tasks.filter((t) => t.linkedWorkspaces.length > 0)

  return (
    <Stack gap="sm">
      {/* Compact Header Bar — Never overflows narrow sidebars */}
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Lark 任务</Heading>
          {snap ? (
            <Badge
              tone={
                snap.auth.connected
                  ? 'success'
                  : snap.auth.userTokenStatus === 'expired'
                    ? 'warning'
                    : 'neutral'
              }
            >
              {snap.auth.connected
                ? snap.auth.userName || '已连接'
                : snap.auth.userTokenStatus === 'expired'
                  ? '待重新授权'
                  : '本地模式'}
            </Badge>
          ) : null}
        </Row>
        <Row gap="xs" align="center">
          <Button
            variant="outline"
            size="xs"
            icon="add"
            onPress={() => {
              set(showCreateCardAtom, !showCreate)
              if (selectedTaskGuid) set(selectedTaskGuidAtom, null)
            }}
          >
            新建
          </Button>
          <IconButton
            icon="settings"
            label="Lark 连接与授权设置"
            tooltip="Lark 连接与授权设置"
            size="xs"
            variant={showConnect ? 'solid' : 'ghost'}
            onPress={() => set(showConnectionCardAtom, !showConnect)}
          />
          <IconButton
            icon="refresh"
            label="刷新 Lark 任务"
            tooltip="从 Lark 同步最新任务"
            size="xs"
            variant="ghost"
            disabled={loading}
            onPress={() => void refreshSnapshot(true)}
          />
        </Row>
      </Row>

      {/* Compact Summary Strip */}
      {snap && !selectedTask ? (
        <Row justify="between" align="center">
          <Text size="xs" muted truncate>
            共 {tasks.length} 项任务
            {linkedTasks.length > 0 ? ` · ${linkedTasks.length} 项已关联工作树` : ''}
          </Text>
          {snap.lastSyncedAtMs ? (
            <Text size="xs" muted>
              <RelativeTime at={snap.lastSyncedAtMs} format="short" muted />
            </Text>
          ) : null}
        </Row>
      ) : null}

      {/* Feedback Banner */}
      {banner ? (
        <Callout tone={banner.tone} title="提示">
          <Row justify="between" align="center">
            <Text size="xs">{banner.text}</Text>
            <Button variant="ghost" size="xs" onPress={() => set(bannerAtom, null)}>
              关闭
            </Button>
          </Row>
        </Callout>
      ) : null}

      {/* Missing Scopes or Expired Auth Prompt */}
      {snap && !snap.auth.connected && !showConnect ? (
        <Callout
          tone={snap.auth.userTokenStatus === 'expired' ? 'warning' : 'neutral'}
          title={
            snap.auth.userTokenStatus === 'expired'
              ? snap.auth.userName
                ? `Lark 授权已过期 (${snap.auth.userName})`
                : 'Lark 授权已过期'
              : '连接 Lark 同步个人任务'
          }
          icon="info"
        >
          <Stack gap="xs">
            <Text size="xs">{snap.auth.message}</Text>
            {snap.auth.pendingVerificationUrl ? (
              <Stack gap="xs">
                {snap.auth.pendingUserCode ? (
                  <Text size="xs">
                    设备验证码: <Code>{snap.auth.pendingUserCode}</Code>（授权完成后自动更新）
                  </Text>
                ) : (
                  <Text size="xs">正在等待浏览器完成授权（完成后自动更新）</Text>
                )}
                <Row gap="xs" wrap>
                  <Button
                    variant="solid"
                    tone="accent"
                    size="xs"
                    icon="open-external"
                    onPress={() => {
                      if (snap.auth.pendingVerificationUrl) {
                        void shell.openExternal(snap.auth.pendingVerificationUrl)
                      }
                    }}
                  >
                    打开授权页面
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    icon="refresh"
                    onPress={() => void refreshSnapshot(true)}
                  >
                    立即检查状态
                  </Button>
                </Row>
              </Stack>
            ) : (
              <Row gap="xs" wrap>
                {snap.auth.cliInstalled ? (
                  <Button
                    variant="solid"
                    tone="accent"
                    size="xs"
                    icon="plug"
                    disabled={busy === 'login'}
                    onPress={() => void handleDeviceLogin()}
                  >
                    {busy === 'login' ? '正在获取授权链接...' : '一键登录 Lark 授权'}
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  size="xs"
                  icon="settings"
                  onPress={() => set(showConnectionCardAtom, true)}
                >
                  配置 Token
                </Button>
              </Row>
            )}
          </Stack>
        </Callout>
      ) : null}

      {/* Connection & OAuth Card */}
      {showConnect && snap ? (
        <Card
          title="Lark 连接设置"
          description="支持通过本地 lark-cli 一键设备授权，或直接配置 Lark User Access Token"
        >
          <Stack gap="sm">
            <Text size="xs" muted>
              {snap.auth.message}
            </Text>

            {snap.auth.pendingVerificationUrl ? (
              <Callout tone="accent" title="等待浏览器确认授权">
                <Stack gap="xs">
                  {snap.auth.pendingUserCode ? (
                    <Text size="xs">
                      设备验证码: <Code>{snap.auth.pendingUserCode}</Code>
                    </Text>
                  ) : null}
                  <Row gap="xs" wrap>
                    <Button
                      variant="solid"
                      tone="accent"
                      size="xs"
                      icon="open-external"
                      onPress={() => {
                        if (snap.auth.pendingVerificationUrl) {
                          void shell.openExternal(snap.auth.pendingVerificationUrl)
                        }
                      }}
                    >
                      打开授权页面
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      icon="refresh"
                      onPress={() => void refreshSnapshot(true)}
                    >
                      我已完成授权
                    </Button>
                  </Row>
                </Stack>
              </Callout>
            ) : null}

            {snap.auth.cliInstalled ? (
              <Row gap="xs" wrap>
                <Button
                  variant="solid"
                  tone="accent"
                  size="xs"
                  icon="plug"
                  disabled={busy === 'login'}
                  onPress={() => void handleDeviceLogin()}
                >
                  {busy === 'login' ? '正在启动授权...' : '通过 lark-cli 重新授权'}
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  onPress={() =>
                    void handleDeviceLogin(
                      'task:task:read task:task:write task:tasklist:read task:tasklist:write'
                    )
                  }
                >
                  申请任务读写权限
                </Button>
              </Row>
            ) : null}

            <Separator />

            <Select
              label="Lark 域名区域"
              value={read(authBrandAtom)}
              options={[
                { value: 'lark', label: 'Lark 国际版 (larksuite.com)' },
                { value: 'feishu', label: 'Lark 中国区 (feishu.cn)' }
              ]}
              onChange={(v) => set(authBrandAtom, v as 'lark' | 'feishu')}
            />
            <Input
              label="个人访问令牌 (User Access Token，可选)"
              type="password"
              placeholder="u-xxxxxxxx"
              value={read(authUserTokenAtom)}
              onChange={(v) => set(authUserTokenAtom, v)}
            />
            <Row gap="xs">
              <Button
                variant="outline"
                size="xs"
                icon="check"
                disabled={busy === 'save-creds'}
                onPress={() => void handleSaveCredentials()}
              >
                保存配置
              </Button>
              <Button
                variant="ghost"
                size="xs"
                onPress={() => set(showConnectionCardAtom, false)}
              >
                收起
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      {/* Create / Import Task Card */}
      {showCreate ? (
        <Card
          title="新建或导入 Lark 任务"
          description="可直接创建 Lark 待办，或粘贴 Lark 任务链接 / GUID 导入到 Orca"
        >
          <Stack gap="xs">
            <Input
              label="任务标题"
              placeholder="例如：修复登录态刷新超时问题"
              value={read(newTaskSummaryAtom)}
              onChange={(v) => set(newTaskSummaryAtom, v)}
              onSubmit={() => void handleCreateTask()}
            />
            <Input
              label="Lark 任务链接或 GUID (可选)"
              placeholder="https://applink.larksuite.com/client/todo/detail?guid=..."
              value={read(newTaskUrlAtom)}
              onChange={(v) => set(newTaskUrlAtom, v)}
            />
            <Textarea
              label="任务描述 (可选，支持 Markdown)"
              placeholder="补充任务背景、复现步骤或验收标准..."
              rows={2}
              value={read(newTaskDescAtom)}
              onChange={(v) => set(newTaskDescAtom, v)}
            />
            <Input
              label="截止日期 (可选)"
              placeholder="YYYY-MM-DD 或 +2d"
              value={read(newTaskDueAtom)}
              onChange={(v) => set(newTaskDueAtom, v)}
            />
            <Checkbox
              label="分配给我当前登录的 Lark 账号"
              checked={read(newTaskAssignMeAtom)}
              onChange={(v) => set(newTaskAssignMeAtom, v)}
            />
            <Row gap="xs">
              <Button
                variant="solid"
                tone="accent"
                size="xs"
                icon="check"
                disabled={busy === 'create'}
                onPress={() => void handleCreateTask()}
              >
                {busy === 'create' ? '正在保存...' : '保存并打开任务'}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                onPress={() => set(showCreateCardAtom, false)}
              >
                取消
              </Button>
            </Row>
          </Stack>
        </Card>
      ) : null}

      {/* Main Content: Selected Task Detail OR Colorful Task List */}
      {selectedTask && snap ? (
        renderTaskWorkspaceDetail(selectedTask, snap)
      ) : (
        <Stack gap="sm">
          {/* 4 Concise Text Tabs */}
          <Tabs
            label="Lark 任务视图预设"
            value={activeFilter === 'done' ? 'assigned' : activeFilter}
            onChange={(val) => {
              set(activeFilterAtom, val as LarkTaskFilter)
              void refreshSnapshot(false)
            }}
          >
            <Tab value="assigned" label="分配给我" />
            <Tab value="linked" label="有工作区" />
            <Tab value="related" label="与我相关" />
            <Tab value="tasklists" label="清单" />
          </Tabs>

          {/* Tasklist Picker when on 'tasklists' tab */}
          {activeFilter === 'tasklists' && snap ? (
            snap.tasklists.length > 0 ? (
              <Select
                label="选择 Lark 任务清单"
                labelHidden
                value={read(selectedTasklistGuidAtom) || snap.tasklists[0].guid}
                options={snap.tasklists.map((tl) => ({ value: tl.guid, label: tl.name }))}
                onChange={(v) => {
                  set(selectedTasklistGuidAtom, v)
                  void refreshSnapshot(false)
                }}
              />
            ) : (
              <Text size="xs" muted>
                暂未获取到 Lark 清单。
              </Text>
            )
          ) : null}

          {/* Search & Compact Status Filter Bar */}
          <Row gap="xs" align="center">
            <Box grow>
              <Input
                label="搜索 Lark 任务"
                labelHidden
                type="search"
                placeholder="搜索任务标题、GUID 或粘贴链接..."
                value={searchQuery}
                onChange={(v) => set(searchQueryAtom, v)}
                onSubmit={() => void refreshSnapshot(false)}
              />
            </Box>
            <Select
              label="任务完成状态筛选"
              labelHidden
              value={completionFilter}
              options={COMPLETION_OPTIONS}
              onChange={(v) => {
                set(completionFilterAtom, v as LarkCompletionFilter)
                void refreshSnapshot(false)
              }}
            />
          </Row>

          {/* Task List with Colorful Category Icon Buttons & Quick Actions */}
          {loading && !snap ? (
            <Row gap="xs" align="center">
              <Spinner label="正在加载 Lark 任务..." />
              <Text size="sm" muted>
                正在加载 Lark 任务...
              </Text>
            </Row>
          ) : tasks.length === 0 ? (
            <EmptyState
              icon="layers"
              title={
                activeFilter === 'linked'
                  ? '暂无已关联工作区的 Lark 任务'
                  : '没有匹配的 Lark 任务'
              }
              description={
                activeFilter === 'linked'
                  ? '点击任意 Lark 任务并选择「创建工作树并启动 Agent」，关联的工作树会自动显示在这里。'
                  : '可点击右上角「新建」添加或导入 Lark 任务。'
              }
            >
              <Button
                variant="solid"
                tone="accent"
                size="xs"
                icon="add"
                onPress={() => set(showCreateCardAtom, true)}
              >
                新建 / 导入任务
              </Button>
            </EmptyState>
          ) : (
            <Stack gap="xs">
              {tasks.map((t) => renderTaskRow(t))}
            </Stack>
          )}
        </Stack>
      )}
    </Stack>
  )
}
