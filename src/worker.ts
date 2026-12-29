// Trusted worker for Lark Tasks plugin: manages Lark synchronization, local cache,
// workspace/worktree linking, and starting work with Orca agents.
import { existsSync, watch, type FSWatcher } from 'node:fs'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  authIdentityFingerprint,
  checkLarkAuth,
  createLarkTask,
  createOrcaWorktreeForTask,
  createRemoteLarkComment,
  createRemoteLarkSubtask,
  fetchRemoteLarkTasks,
  fetchRemoteTaskDetail,
  fetchRemoteTasklists,
  getLarkCliConfigDir,
  isCliRunnerMockedForTest,
  listOrcaRepos,
  localizeAuthState,
  normalizeLarkTask,
  openLarkDeepLink,
  startLarkCliDeviceLogin,
  toggleRemoteLarkTaskStatus,
  updateRemoteLarkTask,
  type LarkClientOptions
} from './lark-client'
import {
  buildLarkDeepLink,
  buildSuggestedBranchName,
  DEFAULT_CUSTOM_TEMPLATE,
  extractLarkGuid,
  formatLarkTaskContext,
  renderTaskPrompt
} from './prompts'
import type {
  ActiveWorkspaceContext,
  LarkAuthState,
  LarkCompletionFilter,
  LarkLocale,
  LarkStateSnapshot,
  LarkTaskFilter,
  LarkTaskItem,
  LarkTasklistSummary,
  LinkedWorkspaceAgent,
  LinkedWorkspaceInfo,
  OrcaRepoTarget,
  OrcaWorkspaceTarget,
  StartWorkInput,
  StartWorkResult
} from './protocol'

const STORAGE_TASKS_KEY = 'lark.tasks.cache.v2'
const STORAGE_QUERY_INDEX_KEY = 'lark.query.index.v2'
const STORAGE_AUTH_CACHE_KEY = 'lark.auth.cache.v2'
const STORAGE_LOCALE_KEY = 'lark.locale.v1'
const STORAGE_REPOS_CACHE_KEY = 'lark.repos.cache.v2'
const STORAGE_LINKS_KEY = 'lark.workspace.links.v1'
const STORAGE_TEMPLATE_KEY = 'lark.prompt.template.v1'
const STORAGE_LAST_SYNC_KEY = 'lark.lastSyncedAtMs.v1'
const SECRET_APP_SECRET_KEY = 'lark.appSecret'
const SECRET_USER_TOKEN_KEY = 'lark.userAccessToken'

interface StoredWorkspaceLink {
  workspaceId: string
  repoId: string | null
  linkedAtMs: number
}

type StoredLinksMap = Record<string, StoredWorkspaceLink[]>

async function readStoredTasks(
  orca: OrcaWorkerApi,
  opts: LarkClientOptions
): Promise<Record<string, LarkTaskItem>> {
  const raw = await orca.storage.get(STORAGE_TASKS_KEY)
  const result: Record<string, LarkTaskItem> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result
  for (const [guid, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue
    const item = normalizeLarkTask(value as Record<string, unknown>, opts)
    if (item) {
      result[guid] = item
    }
  }
  return result
}

async function writeStoredTasks(
  orca: OrcaWorkerApi,
  tasksMap: Record<string, LarkTaskItem>
): Promise<void> {
  await orca.storage.set(STORAGE_TASKS_KEY, tasksMap as unknown as JsonValue)
}

async function readStoredLinks(orca: OrcaWorkerApi): Promise<StoredLinksMap> {
  const raw = await orca.storage.get(STORAGE_LINKS_KEY)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const map: StoredLinksMap = {}
  for (const [taskGuid, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue
    map[taskGuid] = list
      .map((entry): StoredWorkspaceLink | null => {
        if (!entry || typeof entry !== 'object') return null
        const eo = entry as Record<string, unknown>
        if (typeof eo.workspaceId !== 'string' || !eo.workspaceId) return null
        return {
          workspaceId: eo.workspaceId,
          repoId: typeof eo.repoId === 'string' ? eo.repoId : null,
          linkedAtMs: typeof eo.linkedAtMs === 'number' ? eo.linkedAtMs : Date.now()
        }
      })
      .filter((x): x is StoredWorkspaceLink => x !== null)
  }
  return map
}

async function writeStoredLinks(orca: OrcaWorkerApi, links: StoredLinksMap): Promise<void> {
  await orca.storage.set(STORAGE_LINKS_KEY, links as unknown as JsonValue)
}

function attachWorkspacesToTasks(
  tasks: LarkTaskItem[],
  workspaces: OrcaWorkspaceTarget[],
  linksMap: StoredLinksMap,
  agentsByWorkspace: ReadonlyMap<string, LinkedWorkspaceAgent[]>,
  focusedAgents: LinkedWorkspaceAgent[],
  activeContext: ActiveWorkspaceContext | null
): LarkTaskItem[] {
  const workspaceById = new Map(workspaces.map((w) => [w.id, w]))

  return tasks.map((task) => {
    const explicit = linksMap[task.guid] ?? []
    const matchedIds = new Set<string>()
    const linkedAtById = new Map<string, number>()
    const repoById = new Map<string, string | null>()

    for (const link of explicit) {
      const direct = workspaceById.get(link.workspaceId)
      if (direct) {
        matchedIds.add(direct.id)
        linkedAtById.set(direct.id, link.linkedAtMs)
        repoById.set(direct.id, link.repoId ?? null)
        continue
      }
      const byPath = workspaces.find(
        (w) => link.workspaceId === w.path || link.workspaceId.endsWith(`::${w.path}`)
      )
      if (byPath) {
        matchedIds.add(byPath.id)
        linkedAtById.set(byPath.id, link.linkedAtMs)
        repoById.set(byPath.id, link.repoId ?? null)
      }
    }

    // Also auto-match workspaces whose branch or name references this task's suggestedBranch, taskId, or short GUID
    const shortGuid = task.guid.slice(0, 6).toLowerCase()
    const lowerTaskId = task.taskId.replace(/^#/, '').toLowerCase()
    const lowerBranch = task.suggestedBranch.toLowerCase()

    for (const ws of workspaces) {
      const wsBranch = (ws.branch || '').toLowerCase()
      const wsName = ws.name.toLowerCase()
      if (
        (lowerBranch.length >= 6 &&
          (wsBranch.includes(lowerBranch) || wsName.includes(lowerBranch))) ||
        (/^t\d{4,}$/.test(lowerTaskId) &&
          (wsBranch.includes(lowerTaskId) || wsName.includes(lowerTaskId))) ||
        (shortGuid.length >= 6 &&
          (wsBranch.includes(`lark-${shortGuid}`) || wsName.includes(`lark-${shortGuid}`)))
      ) {
        matchedIds.add(ws.id)
      }
    }

    const linkedWorkspaces: LinkedWorkspaceInfo[] = []
    for (const wsId of matchedIds) {
      const ws = workspaceById.get(wsId)
      if (!ws) continue
      const isFocused =
        activeContext &&
        ((ws.branch && ws.branch === activeContext.branch) ||
          ws.name === activeContext.displayName)
      const wsAgents =
        agentsByWorkspace.get(ws.id) ?? (isFocused ? focusedAgents : [])
      linkedWorkspaces.push({
        workspaceId: ws.id,
        name: ws.name,
        path: ws.path,
        branch: ws.branch,
        kind: ws.kind,
        repoId: repoById.get(ws.id) ?? null,
        linkedAtMs: linkedAtById.get(ws.id) ?? task.updatedAtMs,
        agents: wsAgents
      })
    }

    return {
      ...task,
      suggestedBranch: task.suggestedBranch || buildSuggestedBranchName(task, 'lark-'),
      linkedWorkspaces
    }
  })
}

const activeCleanups = new Set<() => void>()

export function deactivate(): void {
  for (const cleanup of [...activeCleanups]) {
    try {
      cleanup()
    } catch {
      // Best-effort shutdown cleanup
    }
  }
  activeCleanups.clear()
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const [savedLocale, language] = await Promise.all([
    orca.storage.get(STORAGE_LOCALE_KEY),
    orca.settings.get('language')
  ])
  let locale: LarkLocale = language === 'en' || language === 'zh'
    ? language
    : savedLocale === 'en' ? 'en' : 'zh'
  const agentsByWorkspace = new Map<string, LinkedWorkspaceAgent[]>()
  let cachedTasklists: LarkTasklistSummary[] = []
  let pendingDeviceAuth: {
    verificationUrl: string | null
    userCode: string | null
    startedConnected: boolean
    startedUserOpenId: string | null
    expiresAtMs: number | null
  } = {
    verificationUrl: null,
    userCode: null,
    startedConnected: false,
    startedUserOpenId: null,
    expiresAtMs: null
  }
  let activeLoginAbort: AbortController | null = null
  let activeLoginAttemptId = 0
  let lastAuthIdentityFingerprint: string | null = null
  let authCheckInFlight: Promise<{ auth: LarkAuthState; changed: boolean }> | null = null
  let configWatcher: FSWatcher | null = null
  let configWatchTimer: number | undefined = undefined
  let lastWarning: string | null = null
  const lastFetchTimeByQuery = new Map<string, number>()
  const queryResultGuids = new Map<string, Set<string>>()

  function setLocale(next: LarkLocale): void {
    if (next !== locale) lastWarning = null
    locale = next
  }

  async function loadClientOptions(): Promise<LarkClientOptions> {
    const settings = await orca.settings.get()
    const brand = settings.larkBrand === 'feishu' ? 'feishu' : 'lark'
    const cliPathSetting = typeof settings.larkCliPath === 'string' ? settings.larkCliPath : ''
    const appIdSetting = typeof settings.appId === 'string' ? settings.appId : ''
    const branchPrefix =
      typeof settings.branchPrefix === 'string' && settings.branchPrefix.trim()
        ? settings.branchPrefix.trim()
        : 'lark-'
    let appSecret: string | null = null
    let userAccessToken: string | null = null
    try {
      appSecret = await orca.secrets.get(SECRET_APP_SECRET_KEY)
      userAccessToken = await orca.secrets.get(SECRET_USER_TOKEN_KEY)
    } catch {
      // Keyring may be unavailable in some test environments
    }
    return {
      // Device login can finish after the panel switches languages.
      get locale() { return locale },
      brand,
      cliPathSetting,
      appIdSetting,
      appSecret,
      userAccessToken,
      branchPrefix
    }
  }

  function clearPendingDeviceAuth(abortPoller = false): void {
    pendingDeviceAuth = {
      verificationUrl: null,
      userCode: null,
      startedConnected: false,
      startedUserOpenId: null,
      expiresAtMs: null
    }
    if (abortPoller && activeLoginAbort) {
      activeLoginAbort.abort()
      activeLoginAbort = null
    }
  }

  function getActivePendingAuth(): { verificationUrl: string | null; userCode: string | null } {
    if (pendingDeviceAuth.expiresAtMs && Date.now() > pendingDeviceAuth.expiresAtMs) {
      clearPendingDeviceAuth(true)
    }
    return {
      verificationUrl: pendingDeviceAuth.verificationUrl,
      userCode: pendingDeviceAuth.userCode
    }
  }

  function invalidateRemoteTaskCache(): void {
    lastFetchTimeByQuery.clear()
    lastWarning = null
    cachedTasklists = []
  }

  function shouldClearPendingForAuth(auth: LarkAuthState): boolean {
    if (!pendingDeviceAuth.verificationUrl || !auth.connected) return false
    if (!pendingDeviceAuth.startedConnected) return true
    if (
      pendingDeviceAuth.startedUserOpenId &&
      auth.userOpenId &&
      auth.userOpenId !== pendingDeviceAuth.startedUserOpenId
    ) {
      return true
    }
    return false
  }

  async function reconcileAuthState(
    opts: LarkClientOptions
  ): Promise<{ auth: LarkAuthState; changed: boolean }> {
    let auth = await checkLarkAuth(opts, getActivePendingAuth())
    if (shouldClearPendingForAuth(auth)) {
      clearPendingDeviceAuth(true)
      auth = {
        ...auth,
        pendingVerificationUrl: null,
        pendingUserCode: null
      }
    }
    const nextFp = authIdentityFingerprint(auth)
    const changed = lastAuthIdentityFingerprint !== null && lastAuthIdentityFingerprint !== nextFp
    lastAuthIdentityFingerprint = nextFp
    await orca.storage.set(STORAGE_AUTH_CACHE_KEY, auth as unknown as JsonValue)
    if (changed) {
      invalidateRemoteTaskCache()
    }
    return { auth, changed }
  }

  async function refreshAuthStatus(
    reasonWhenChanged = 'auth.changed',
    notifyOnChange = true
  ): Promise<{ auth: LarkAuthState; changed: boolean }> {
    if (!authCheckInFlight) {
      authCheckInFlight = (async () => {
        const opts = await loadClientOptions()
        const res = await reconcileAuthState(opts)
        if (res.changed && notifyOnChange) {
          await notifyPanels(reasonWhenChanged, {
            auth: res.auth,
            message: res.auth.connected ? res.auth.message : null
          })
        }
        return res
      })().finally(() => {
        authCheckInFlight = null
      })
    }
    return authCheckInFlight
  }

  function closeConfigWatcher(): void {
    if (configWatchTimer !== undefined) {
      clearTimeout(configWatchTimer)
      configWatchTimer = undefined
    }
    if (configWatcher) {
      try {
        configWatcher.close()
      } catch {
        // Ignore close errors
      }
      configWatcher = null
    }
  }

  function ensureLarkCliConfigWatcher(): void {
    if (configWatcher || isCliRunnerMockedForTest()) return
    const dir = getLarkCliConfigDir()
    if (!existsSync(dir)) return
    try {
      const watcher = watch(dir, (_eventType, filename) => {
        if (
          typeof filename === 'string' &&
          (filename === 'update-state.json' ||
            filename.startsWith('logs') ||
            filename.startsWith('cache'))
        ) {
          return
        }
        clearTimeout(configWatchTimer)
        configWatchTimer = setTimeout(() => {
          configWatchTimer = undefined
          void refreshAuthStatus('auth.changed', true)
        }, 400)
      })
      watcher.on('error', () => {
        closeConfigWatcher()
      })
      watcher.unref?.()
      configWatcher = watcher
    } catch {
      // Filesystem watching is best-effort
    }
  }

  const settingsSub = orca.settings.onDidChange?.((change) => {
    if (change.key === 'language') {
      void orca.settings.get('language').then((value) => {
        if (value === 'zh' || value === 'en') setLocale(value)
      })
    }
    if (
      change.key === 'larkCliPath' ||
      change.key === 'larkBrand' ||
      change.key === 'appId'
    ) {
      void refreshAuthStatus('auth.updated', true)
    }
  })

  const cleanup = (): void => {
    activeLoginAttemptId++
    clearPendingDeviceAuth(true)
    closeConfigWatcher()
    settingsSub?.dispose()
  }
  activeCleanups.add(cleanup)
  ensureLarkCliConfigWatcher()
  async function updateStatusBar(tasks: LarkTaskItem[]): Promise<void> {
    const openCount = tasks.filter((t) => !t.completed).length
    const activeLinked = tasks.filter((t) => t.linkedWorkspaces.length > 0 && !t.completed).length
    const open = locale === 'en' ? 'open' : '待办'
    const active = locale === 'en' ? 'in progress' : '进行中'
    const text = `Lark ${openCount} ${open}` + (activeLinked ? ` · ${activeLinked} ${active}` : '')
    try {
      await orca.host.call('statusBar.update', {
        id: 'lark-tasks-status',
        text,
        icon: 'layers',
        tone: activeLinked > 0 ? 'accent' : 'neutral',
        tooltip: locale === 'en'
          ? `Lark Tasks: ${openCount} open, ${activeLinked} linked to workspaces`
          : `Lark 任务：${openCount} 项待办，${activeLinked} 项已关联工作区`,
        visible: true
      })
    } catch {
      // Status bar is desktop-only; ignore in headless/test runs
    }
  }

  async function readHostWorkspacesAndAgents(): Promise<{
    workspaces: OrcaWorkspaceTarget[]
    activeContext: ActiveWorkspaceContext | null
    focusedAgents: LinkedWorkspaceAgent[]
  }> {
    let workspaces: OrcaWorkspaceTarget[] = []
    let activeContext: ActiveWorkspaceContext | null = null
    let focusedAgents: LinkedWorkspaceAgent[] = []

    try {
      const wsRes = await orca.host.call('workspace.list')
      workspaces = wsRes.workspaces.map((w) => ({
        id: w.id,
        name: w.name,
        path: w.path,
        branch: w.branch,
        kind: w.kind
      }))
    } catch {
      workspaces = []
    }

    try {
      const rawCtx = await orca.host.call('workspace.readContext')
      activeContext = rawCtx
        ? {
            branch: rawCtx.branch,
            displayName: rawCtx.displayName
          }
        : null
    } catch {
      activeContext = null
    }

    try {
      const agRes = await orca.host.call('agents.list')
      focusedAgents = agRes.agents.map((a) => ({
        terminalId: a.terminalId,
        title: a.title,
        agent: a.agent,
        state: a.state,
        stateStartedAt: a.stateStartedAt
      }))
    } catch {
      focusedAgents = []
    }

    return { workspaces, activeContext, focusedAgents }
  }

  async function readStoredQueryIndex(): Promise<Record<string, string[]>> {
    const raw = await orca.storage.get(STORAGE_QUERY_INDEX_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        out[k] = v.filter((x): x is string => typeof x === 'string')
      }
    }
    return out
  }

  async function buildSnapshot(
    params?: {
      filter?: LarkTaskFilter
      completion?: LarkCompletionFilter
      query?: string
      tasklistGuid?: string | null
      forceRefresh?: boolean
      cacheOnly?: boolean
    },
    signal?: AbortSignal
  ): Promise<LarkStateSnapshot> {
    const opts = await loadClientOptions()
    const settings = await orca.settings.get()
    const defaultAgent =
      typeof settings.defaultAgent === 'string' && settings.defaultAgent
        ? settings.defaultAgent
        : 'codex'
    const customTemplateRaw = await orca.storage.get(STORAGE_TEMPLATE_KEY)
    const customPromptTemplate =
      typeof customTemplateRaw === 'string' && customTemplateRaw.trim()
        ? customTemplateRaw
        : DEFAULT_CUSTOM_TEMPLATE

    const isCacheOnly = Boolean(params?.cacheOnly)
    const [storedTasks, storedQueryIndex, linksMap, hostState] = await Promise.all([
      readStoredTasks(orca, opts),
      readStoredQueryIndex(),
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])

    for (const [qk, gList] of Object.entries(storedQueryIndex)) {
      if (!queryResultGuids.has(qk)) {
        queryResultGuids.set(qk, new Set(gList))
      }
    }

    ensureLarkCliConfigWatcher()
    let auth: LarkAuthState
    let repos: OrcaRepoTarget[]
    if (isCacheOnly) {
      const [rawAuth, rawRepos] = await Promise.all([
        orca.storage.get(STORAGE_AUTH_CACHE_KEY),
        orca.storage.get(STORAGE_REPOS_CACHE_KEY)
      ])
      auth =
        rawAuth && typeof rawAuth === 'object' && !Array.isArray(rawAuth)
          ? localizeAuthState(rawAuth as unknown as LarkAuthState, locale)
          : {
              mode: 'lark-cli',
              connected: false,
              cliInstalled: true,
              cliPath: null,
              appId: opts.appIdSetting || null,
              brand: opts.brand,
              userName: null,
              userOpenId: null,
              userTokenStatus: 'missing',
              botReady: false,
              missingScopes: [],
              consoleUrl: null,
              pendingVerificationUrl: null,
              pendingUserCode: null,
              message: locale === 'en' ? 'Checking Lark sign-in status...' : '正在检查 Lark 登录状态...'
            }
      repos = Array.isArray(rawRepos) ? (rawRepos as unknown as OrcaRepoTarget[]) : []
    } else {
      const [authRes, nextRepos] = await Promise.all([
        reconcileAuthState(opts),
        listOrcaRepos()
      ])
      auth = authRes.auth
      repos = nextRepos
      await orca.storage.set(STORAGE_REPOS_CACHE_KEY, repos as unknown as JsonValue)
    }

    const filter: LarkTaskFilter = params?.filter ?? 'assigned'
    const completion: LarkCompletionFilter =
      filter === 'done' ? 'completed' : params?.completion ?? 'incomplete'
    const query = params?.query?.trim() ?? ''

    // 'linked' is a client-side filter over 'assigned' tasks, so they share the same remote query cache key
    const baseFilter = filter === 'linked' ? 'assigned' : filter
    const queryKey = `${baseFilter}|${completion}|${query}|${params?.tasklistGuid ?? ''}`
    const lastFetchedAt = lastFetchTimeByQuery.get(queryKey) ?? 0
    const cacheFresh =
      !params?.forceRefresh &&
      Date.now() - lastFetchedAt < 60000 &&
      queryResultGuids.has(queryKey) &&
      Object.keys(storedTasks).length > 0
    // Sync from Lark if not cacheOnly and (forceRefresh, pasted GUID, or cache stale)
    const shouldTryRemote =
      !isCacheOnly &&
      (Boolean(params?.forceRefresh) ||
        Boolean(extractLarkGuid(query)) ||
        (auth.connected && !cacheFresh))

    if (shouldTryRemote) {
      if (filter === 'tasklists' && (cachedTasklists.length === 0 || params?.forceRefresh)) {
        const remoteLists = await fetchRemoteTasklists(opts)
        if (remoteLists.length > 0) cachedTasklists = remoteLists
      }
      const tasklistMap = new Map(cachedTasklists.map((tl) => [tl.guid, tl.name]))
      const remoteRes = await fetchRemoteLarkTasks(opts, {
        filter: baseFilter,
        completion,
        query,
        tasklistGuid: params?.tasklistGuid,
        tasklistMap,
        signal
      })
      if (remoteRes.missingScopes && remoteRes.missingScopes.length > 0) {
        auth.missingScopes = remoteRes.missingScopes
      }
      if (remoteRes.consoleUrl) {
        auth.consoleUrl = remoteRes.consoleUrl
      }
      if (remoteRes.authExpired) {
        const refreshedAuth = await checkLarkAuth(opts, getActivePendingAuth())
        auth = refreshedAuth.connected
          ? localizeAuthState({ ...refreshedAuth, connected: false, userTokenStatus: 'expired' }, locale)
          : refreshedAuth
        lastAuthIdentityFingerprint = authIdentityFingerprint(auth)
        await orca.storage.set(STORAGE_AUTH_CACHE_KEY, auth as unknown as JsonValue)
      }
      lastWarning = remoteRes.warning
      const nowMs = Date.now()

      if (remoteRes.tasks.length > 0 || !remoteRes.warning) {
        lastFetchTimeByQuery.set(queryKey, nowMs)
        const guidsForThisQuery = new Set<string>()
        for (const rt of remoteRes.tasks) {
          guidsForThisQuery.add(rt.guid)
          const prev = storedTasks[rt.guid]
          const keepPrevTaskId =
            prev?.taskId && /^t\d+/i.test(prev.taskId) && rt.taskId.startsWith('#')
          const mergedTaskId = keepPrevTaskId ? prev!.taskId : rt.taskId
          const mergedSummary = rt.summary || prev?.summary || ''
          storedTasks[rt.guid] = {
            ...rt,
            taskId: mergedTaskId,
            description: rt.description.trim() ? rt.description : prev?.description ?? '',
            dueAtMs: rt.dueAtMs ?? prev?.dueAtMs ?? null,
            dueIsAllDay: rt.dueAtMs ? rt.dueIsAllDay : prev?.dueIsAllDay ?? false,
            creator: rt.creator ?? prev?.creator ?? null,
            assignees: rt.assignees.length > 0 ? rt.assignees : prev?.assignees ?? [],
            followers: rt.followers.length > 0 ? rt.followers : prev?.followers ?? [],
            tasklistGuids:
              rt.tasklistGuids.length > 0 ? rt.tasklistGuids : prev?.tasklistGuids ?? [],
            tasklistNames:
              rt.tasklistNames.length > 0 ? rt.tasklistNames : prev?.tasklistNames ?? [],
            subtaskCount: rt.subtaskCount || prev?.subtaskCount || 0,
            subtasks: rt.subtasks.length > 0 ? rt.subtasks : prev?.subtasks ?? [],
            comments: rt.comments.length > 0 ? rt.comments : prev?.comments ?? [],
            suggestedBranch: buildSuggestedBranchName(
              { guid: rt.guid, taskId: mergedTaskId, summary: mergedSummary },
              opts.branchPrefix
            )
          }
        }
        if (remoteRes.tasks.length > 0 || auth.connected) {
          queryResultGuids.set(queryKey, guidsForThisQuery)
          storedQueryIndex[queryKey] = [...guidsForThisQuery]
          await orca.storage.set(
            STORAGE_QUERY_INDEX_KEY,
            storedQueryIndex as unknown as JsonValue
          )
        }
        await writeStoredTasks(orca, storedTasks)
        await orca.storage.set(STORAGE_LAST_SYNC_KEY, nowMs)
      }
    }

    const allTasks = attachWorkspacesToTasks(
      Object.values(storedTasks).map((t) => ({
        ...t,
        suggestedBranch: buildSuggestedBranchName(t, opts.branchPrefix)
      })),
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )

    // Filter and sort tasks for the panel
    const pastedGuid = extractLarkGuid(query)
    const scopedGuids = queryResultGuids.get(queryKey)
    const filtered = allTasks
      .filter((t) => {
        if (pastedGuid && t.guid === pastedGuid) return true
        if (filter === 'linked') {
          if (t.linkedWorkspaces.length === 0) return false
        } else if (scopedGuids && t.source !== 'local') {
          if (!scopedGuids.has(t.guid)) return false
        } else if (filter === 'assigned' && auth.userOpenId && t.assignees.length > 0) {
          if (!t.assignees.some((a) => a.id === auth.userOpenId)) return false
        }
        if (filter === 'done' && !t.completed) return false
        if (
          filter === 'tasklists' &&
          params?.tasklistGuid &&
          !t.tasklistGuids.includes(params.tasklistGuid)
        ) {
          return false
        }
        if (filter !== 'done') {
          if (completion === 'incomplete' && t.completed) return false
          if (completion === 'completed' && !t.completed) return false
        }
        if (query && !pastedGuid) {
          const q = query.toLowerCase()
          const matchSummary = t.summary.toLowerCase().includes(q)
          const matchDesc = t.description.toLowerCase().includes(q)
          const matchId =
            t.taskId.toLowerCase().includes(q) || t.guid.toLowerCase().includes(q)
          const matchBranch = t.suggestedBranch.toLowerCase().includes(q)
          if (!matchSummary && !matchDesc && !matchId && !matchBranch) return false
        }
        return true
      })
      .sort((a, b) => {
        if (a.completed !== b.completed) return a.completed ? 1 : -1
        if (a.linkedWorkspaces.length !== b.linkedWorkspaces.length) {
          return b.linkedWorkspaces.length - a.linkedWorkspaces.length
        }
        return b.updatedAtMs - a.updatedAtMs
      })

    await updateStatusBar(allTasks)

    const lastSyncedRaw = await orca.storage.get(STORAGE_LAST_SYNC_KEY)
    const lastSyncedAtMs = typeof lastSyncedRaw === 'number' ? lastSyncedRaw : null

    return {
      auth,
      tasks: filtered,
      tasklists: cachedTasklists,
      repos,
      workspaces: hostState.workspaces,
      activeContext: hostState.activeContext,
      defaultAgent,
      branchPrefix: opts.branchPrefix,
      customPromptTemplate,
      lastSyncedAtMs,
      syncWarning: lastWarning
    }
  }

  async function notifyPanels(
    reason: string,
    extra?: { auth?: LarkAuthState; message?: string | null }
  ): Promise<void> {
    orca.panels.post('lark.state.changed', {
      reason,
      updatedAtMs: Date.now(),
      ...(extra?.auth ? { auth: extra.auth } : {}),
      ...(extra?.message !== undefined ? { message: extra.message } : {})
    })
  }

  // Panel handlers
  orca.panels.handle('lark.locale', async (input) => {
    if (input?.locale !== 'en' && input?.locale !== 'zh') {
      throw new Error(locale === 'en' ? 'Unsupported language' : '不支持的语言')
    }
    setLocale(input.locale)
    await orca.storage.set(STORAGE_LOCALE_KEY, locale)
    return { ok: true as const }
  })

  orca.panels.handle('lark.snapshot', async (input, { signal }) => buildSnapshot(input, signal))

  orca.panels.handle('lark.task.detail', async ({ taskGuid, refreshRemote }) => {
    const opts = await loadClientOptions()
    const [storedTasks, linksMap, hostState] = await Promise.all([
      readStoredTasks(orca, opts),
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])
    let warning: string | null = null

    if (refreshRemote || !storedTasks[taskGuid]) {
      const tasklistMap = new Map(cachedTasklists.map((tl) => [tl.guid, tl.name]))
      const remoteDetail = await fetchRemoteTaskDetail(opts, taskGuid, tasklistMap)
      warning = remoteDetail.warning
      if (remoteDetail.task) {
        const prev = storedTasks[taskGuid]
        storedTasks[taskGuid] = {
          ...remoteDetail.task,
          comments: remoteDetail.task.comments ?? prev?.comments ?? []
        }
        await writeStoredTasks(orca, storedTasks)
      }
    }

    const target = storedTasks[taskGuid] ?? null
    if (!target) return { task: null, warning }
    const [enriched] = attachWorkspacesToTasks(
      [target],
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )
    return { task: enriched, warning }
  })

  orca.panels.handle('lark.task.create', async (input) => {
    const opts = await loadClientOptions()
    const auth = await checkLarkAuth(opts, getActivePendingAuth())
    const created = await createLarkTask(opts, {
      summary: input.summary,
      description: input.description,
      due: input.due,
      tasklistGuid: input.tasklistGuid,
      assigneeOpenId: input.assignToMe !== false ? auth.userOpenId : null,
      urlOrGuid: input.urlOrGuid
    })
    const storedTasks = await readStoredTasks(orca, opts)
    storedTasks[created.task.guid] = created.task
    await writeStoredTasks(orca, storedTasks)

    const [linksMap, hostState] = await Promise.all([
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])
    const [enriched] = attachWorkspacesToTasks(
      [created.task],
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )
    await updateStatusBar(Object.values(storedTasks))
    await notifyPanels('task.created')
    return { task: enriched, warning: created.warning }
  })

  orca.panels.handle('lark.task.update', async (input) => {
    const opts = await loadClientOptions()
    const storedTasks = await readStoredTasks(orca, opts)
    const existing = storedTasks[input.taskGuid]
    if (!existing) {
      throw new Error(locale === 'en' ? `Task not found: ${input.taskGuid}` : `未找到任务 ${input.taskGuid}`)
    }
    const remoteRes = await updateRemoteLarkTask(opts, input)
    const dueMs =
      input.due === undefined
        ? existing.dueAtMs
        : input.due === null || input.due === ''
          ? null
          : Number.isFinite(Date.parse(input.due))
            ? Date.parse(input.due)
            : existing.dueAtMs

    const updated: LarkTaskItem = {
      ...existing,
      summary: input.summary?.trim() || existing.summary,
      description:
        input.description !== undefined && input.description !== null
          ? input.description
          : existing.description,
      dueAtMs: dueMs,
      updatedAtMs: Date.now()
    }
    updated.suggestedBranch = buildSuggestedBranchName(updated, opts.branchPrefix)
    storedTasks[input.taskGuid] = updated
    await writeStoredTasks(orca, storedTasks)

    const [linksMap, hostState] = await Promise.all([
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])
    const [enriched] = attachWorkspacesToTasks(
      [updated],
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )
    await notifyPanels('task.updated')
    return { task: enriched, warning: remoteRes.warning }
  })
  orca.panels.handle('lark.task.openInClient', async ({ taskGuid, url, taskId }) => {
    const opts = await loadClientOptions()
    const deeplink = buildLarkDeepLink(taskGuid, url, opts.brand, taskId)
    const res = await openLarkDeepLink(deeplink, locale)
    return {
      ok: res.ok,
      deeplink,
      message: res.ok
        ? locale === 'en' ? 'Opened the task in Lark' : '已拉起 Lark 客户端打开任务详情'
        : res.error || (locale === 'en' ? 'Could not open Lark' : '拉起 Lark 客户端失败')
    }
  })


  orca.panels.handle('lark.task.toggleStatus', async ({ taskGuid, completed }) => {
    const opts = await loadClientOptions()
    const storedTasks = await readStoredTasks(orca, opts)
    const existing = storedTasks[taskGuid]
    if (!existing) {
      throw new Error(locale === 'en' ? `Task not found: ${taskGuid}` : `未找到任务 ${taskGuid}`)
    }
    const remoteRes = await toggleRemoteLarkTaskStatus(opts, taskGuid, completed)
    const now = Date.now()
    const updated: LarkTaskItem = {
      ...existing,
      completed,
      status: completed ? 'done' : 'todo',
      completedAtMs: completed ? now : null,
      updatedAtMs: now
    }
    storedTasks[taskGuid] = updated
    await writeStoredTasks(orca, storedTasks)

    const [linksMap, hostState] = await Promise.all([
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])
    const [enriched] = attachWorkspacesToTasks(
      [updated],
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )
    await updateStatusBar(Object.values(storedTasks))
    await notifyPanels('task.status')
    return { task: enriched, warning: remoteRes.warning }
  })

  orca.panels.handle('lark.task.addSubtask', async ({ taskGuid, summary }) => {
    const opts = await loadClientOptions()
    const storedTasks = await readStoredTasks(orca, opts)
    const existing = storedTasks[taskGuid]
    if (!existing) {
      throw new Error(locale === 'en' ? `Task not found: ${taskGuid}` : `未找到任务 ${taskGuid}`)
    }
    const remoteRes = await createRemoteLarkSubtask(opts, taskGuid, summary.trim())
    const nextSubtasks = [...(existing.subtasks ?? []), remoteRes.subtask]
    const updated: LarkTaskItem = {
      ...existing,
      subtasks: nextSubtasks,
      subtaskCount: nextSubtasks.length,
      updatedAtMs: Date.now()
    }
    storedTasks[taskGuid] = updated
    await writeStoredTasks(orca, storedTasks)

    const [linksMap, hostState] = await Promise.all([
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])
    const [enriched] = attachWorkspacesToTasks(
      [updated],
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )
    await notifyPanels('task.subtask')
    return { task: enriched, warning: remoteRes.warning }
  })

  orca.panels.handle('lark.task.addComment', async ({ taskGuid, content }) => {
    const opts = await loadClientOptions()
    const storedTasks = await readStoredTasks(orca, opts)
    const existing = storedTasks[taskGuid]
    if (!existing) {
      throw new Error(locale === 'en' ? `Task not found: ${taskGuid}` : `未找到任务 ${taskGuid}`)
    }
    const remoteRes = await createRemoteLarkComment(opts, taskGuid, content.trim())
    const nextComments = [...(existing.comments ?? []), remoteRes.comment]
    const updated: LarkTaskItem = {
      ...existing,
      comments: nextComments,
      updatedAtMs: Date.now()
    }
    storedTasks[taskGuid] = updated
    await writeStoredTasks(orca, storedTasks)

    const [linksMap, hostState] = await Promise.all([
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])
    const [enriched] = attachWorkspacesToTasks(
      [updated],
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )
    await notifyPanels('task.comment')
    return { task: enriched, warning: remoteRes.warning }
  })

  orca.panels.handle('lark.task.deleteLocal', async ({ taskGuid }) => {
    const opts = await loadClientOptions()
    const storedTasks = await readStoredTasks(orca, opts)
    delete storedTasks[taskGuid]
    await writeStoredTasks(orca, storedTasks)
    const linksMap = await readStoredLinks(orca)
    delete linksMap[taskGuid]
    await writeStoredLinks(orca, linksMap)
    await updateStatusBar(Object.values(storedTasks))
    await notifyPanels('task.deleted')
    return { ok: true }
  })

  async function executeStartWork(input: StartWorkInput): Promise<StartWorkResult> {
    if (input.mode !== 'workspace-agent' && input.mode !== 'worktree') {
      throw new Error(locale === 'en' ? 'Unsupported launch mode' : '不支持的启动方式')
    }
    const opts = await loadClientOptions()
    const [storedTasks, linksMap] = await Promise.all([
      readStoredTasks(orca, opts),
      readStoredLinks(orca)
    ])
    const task = storedTasks[input.taskGuid] ?? null
    const branchName =
      input.branchName.trim() ||
      (task ? buildSuggestedBranchName(task, opts.branchPrefix) : `${opts.branchPrefix}task`)
    const worktreeName = input.worktreeName?.trim() || branchName
    let prompt = input.prompt.trim()
    if (!prompt && task) {
      prompt = locale === 'en'
        ? `Implement the following Lark task. Review the task and relevant code, make a concise plan, then implement and verify the changes.\n\n${formatLarkTaskContext(task)}`
        : renderTaskPrompt('implementation', task)
    }

    if (input.mode === 'workspace-agent') {
      const targetWsId = input.workspaceId
      if (!targetWsId) {
        return {
          ok: false,
          mode: input.mode,
          workspaceId: null,
          worktreePath: null,
          branchName,
          agentHandle: null,
          message: locale === 'en'
            ? 'Select a workspace or create a new worktree first.'
            : '未找到目标工作区，请先选择一个工作区或使用「新建工作树」',
          task
        }
      }

      const launchRes = await orca.host.call('agent.launch', {
        workspaceId: targetWsId,
        agent: input.agent || 'codex',
        prompt
      })
      try {
        await orca.host.call('workspace.open', { workspaceId: targetWsId })
      } catch {
        // Ignore if running in headless test
      }

      const existingLinks = linksMap[input.taskGuid] ?? []
      if (!existingLinks.some((l) => l.workspaceId === targetWsId)) {
        linksMap[input.taskGuid] = [
          ...existingLinks,
          { workspaceId: targetWsId, repoId: null, linkedAtMs: Date.now() }
        ]
        await writeStoredLinks(orca, linksMap)
      }

      const refreshedHost = await readHostWorkspacesAndAgents()
      const [enriched] = task
        ? attachWorkspacesToTasks(
            [task],
            refreshedHost.workspaces,
            linksMap,
            agentsByWorkspace,
            refreshedHost.focusedAgents,
            refreshedHost.activeContext
          )
        : [null]

      await notifyPanels('work.started')
      return {
        ok: true,
        mode: input.mode,
        workspaceId: targetWsId,
        worktreePath:
          refreshedHost.workspaces.find((w) => w.id === targetWsId)?.path ?? null,
        branchName,
        agentHandle: launchRes.terminalId,
        message: locale === 'en'
          ? `Started ${input.agent} in the workspace with the Lark task context`
          : `已在工作区启动 ${input.agent} 并注入 Lark 任务上下文`,
        task: enriched
      }
    }

    const comment = task
      ? `Lark ${task.taskId}: ${task.summary.slice(0, 80)}`
      : locale === 'en' ? 'Lark Task' : 'Lark 任务'
    const wtRes = await createOrcaWorktreeForTask({
      locale,
      name: worktreeName,
      repoId: input.repoId,
      agent: input.agent || 'codex',
      prompt,
      comment,
      parentWorktree: input.parentWorktree
    })

    if (!wtRes.ok) {
      return {
        ok: false,
        mode: input.mode,
        workspaceId: null,
        worktreePath: null,
        branchName,
        agentHandle: null,
        message: wtRes.error || (locale === 'en' ? 'Could not create the worktree' : '创建工作树失败'),
        task
      }
    }

    if (wtRes.workspaceId) {
      const existingLinks = linksMap[input.taskGuid] ?? []
      if (!existingLinks.some((l) => l.workspaceId === wtRes.workspaceId)) {
        linksMap[input.taskGuid] = [
          ...existingLinks,
          {
            workspaceId: wtRes.workspaceId,
            repoId: input.repoId ?? null,
            linkedAtMs: Date.now()
          }
        ]
        await writeStoredLinks(orca, linksMap)
      }
      try {
        await orca.host.call('workspace.open', { workspaceId: wtRes.workspaceId })
      } catch {
        // `--activate` on `orca worktree create` already reveals it
      }
    }

    const refreshedHost = await readHostWorkspacesAndAgents()
    const [enriched] = task
      ? attachWorkspacesToTasks(
          [task],
          refreshedHost.workspaces,
          linksMap,
          agentsByWorkspace,
          refreshedHost.focusedAgents,
          refreshedHost.activeContext
        )
      : [null]

    try {
      await orca.host.call('notifications.show', {
        title: locale === 'en' ? 'Lark task workspace ready' : 'Lark 任务工作区已就绪',
        body: `${worktreeName} (${input.agent})`
      })
    } catch {
      // Notifications optional
    }

    await notifyPanels('work.started')
    return {
      ok: true,
      mode: input.mode,
      workspaceId: wtRes.workspaceId,
      worktreePath: wtRes.worktreePath,
      branchName: wtRes.branchName ?? branchName,
      agentHandle: wtRes.agentHandle,
      message: locale === 'en'
        ? `Created worktree ${worktreeName} and started ${input.agent}`
        : `已创建工作树 ${worktreeName} 并启动 ${input.agent}`,
      task: enriched
    }
  }

  orca.panels.handle('lark.work.start', async (input) => executeStartWork(input))

  orca.panels.handle('lark.work.openWorkspace', async ({ workspaceId }) => {
    const res = await orca.host.call('workspace.open', { workspaceId })
    return { opened: res.opened }
  })

  orca.panels.handle('lark.work.linkWorkspace', async ({ taskGuid, workspaceId }) => {
    const opts = await loadClientOptions()
    const [storedTasks, linksMap, hostState] = await Promise.all([
      readStoredTasks(orca, opts),
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])
    const existingLinks = linksMap[taskGuid] ?? []
    if (!existingLinks.some((l) => l.workspaceId === workspaceId)) {
      linksMap[taskGuid] = [
        ...existingLinks,
        { workspaceId, repoId: null, linkedAtMs: Date.now() }
      ]
      await writeStoredLinks(orca, linksMap)
    }
    const target = storedTasks[taskGuid] ?? null
    if (!target) return { task: null }
    const [enriched] = attachWorkspacesToTasks(
      [target],
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )
    await notifyPanels('workspace.linked')
    return { task: enriched }
  })

  orca.panels.handle('lark.work.unlinkWorkspace', async ({ taskGuid, workspaceId }) => {
    const opts = await loadClientOptions()
    const [storedTasks, linksMap, hostState] = await Promise.all([
      readStoredTasks(orca, opts),
      readStoredLinks(orca),
      readHostWorkspacesAndAgents()
    ])
    linksMap[taskGuid] = (linksMap[taskGuid] ?? []).filter(
      (l) => l.workspaceId !== workspaceId
    )
    await writeStoredLinks(orca, linksMap)
    const target = storedTasks[taskGuid] ?? null
    if (!target) return { task: null }
    const [enriched] = attachWorkspacesToTasks(
      [target],
      hostState.workspaces,
      linksMap,
      agentsByWorkspace,
      hostState.focusedAgents,
      hostState.activeContext
    )
    await notifyPanels('workspace.unlinked')
    return { task: enriched }
  })

  orca.panels.handle('lark.prompt.saveTemplate', async ({ template }) => {
    await orca.storage.set(STORAGE_TEMPLATE_KEY, template)
    return { ok: true }
  })

  orca.panels.handle('lark.auth.status', async (input) => {
    ensureLarkCliConfigWatcher()
    return refreshAuthStatus('auth.changed', input?.notify !== false)
  })

  orca.panels.handle('lark.auth.startDeviceLogin', async (input) => {
    ensureLarkCliConfigWatcher()
    const opts = await loadClientOptions()
    const currentAuth = await checkLarkAuth(opts)
    lastAuthIdentityFingerprint = authIdentityFingerprint(currentAuth)

    if (activeLoginAbort) {
      activeLoginAbort.abort()
      activeLoginAbort = null
    }
    const controller = new AbortController()
    activeLoginAbort = controller
    const attemptId = ++activeLoginAttemptId
    const completionState: { finished: boolean; auth: LarkAuthState | null } = {
      finished: false,
      auth: null
    }

    const loginRes = await startLarkCliDeviceLogin(
      opts,
      input?.scope ?? undefined,
      async (completion) => {
        if (attemptId !== activeLoginAttemptId || completion.cancelled) return
        completionState.finished = true
        if (activeLoginAbort === controller) {
          activeLoginAbort = null
        }
        clearPendingDeviceAuth(false)
        const freshOpts = await loadClientOptions()
        const freshAuth = await checkLarkAuth(freshOpts)
        completionState.auth = freshAuth
        lastAuthIdentityFingerprint = authIdentityFingerprint(freshAuth)
        await orca.storage.set(STORAGE_AUTH_CACHE_KEY, freshAuth as unknown as JsonValue)

        if (completion.ok || freshAuth.connected) {
          invalidateRemoteTaskCache()
          await notifyPanels('auth.completed', {
            auth: freshAuth,
            message: freshAuth.connected
              ? freshAuth.message
              : locale === 'en' ? 'Signed in to Lark. Updating status...' : 'Lark 授权已完成，正在更新状态'
          })
        } else {
          await notifyPanels(completion.expired ? 'auth.expired' : 'auth.failed', {
            auth: freshAuth,
            message: completion.message || (locale === 'en'
              ? 'Lark sign-in was not completed. Try again.'
              : 'Lark 授权未完成，请重试')
          })
        }
      },
      controller.signal
    )

    if (completionState.finished && completionState.auth) {
      return {
        ok: loginRes.ok,
        verificationUrl: loginRes.verificationUrl,
        userCode: loginRes.userCode,
        message: completionState.auth.connected ? completionState.auth.message : loginRes.message,
        auth: completionState.auth
      }
    }

    if (loginRes.ok) {
      pendingDeviceAuth = {
        verificationUrl: loginRes.verificationUrl,
        userCode: loginRes.userCode,
        startedConnected: currentAuth.connected,
        startedUserOpenId: currentAuth.userOpenId,
        expiresAtMs: Date.now() + ((loginRes.expiresInSec ?? 300) + 30) * 1000
      }
    } else {
      if (activeLoginAbort === controller) {
        activeLoginAbort = null
      }
      clearPendingDeviceAuth(false)
    }

    const auth = await checkLarkAuth(opts, getActivePendingAuth())
    if (!completionState.finished && attemptId === activeLoginAttemptId) {
      await orca.storage.set(STORAGE_AUTH_CACHE_KEY, auth as unknown as JsonValue)
    }
    return {
      ok: loginRes.ok,
      verificationUrl: loginRes.verificationUrl,
      userCode: loginRes.userCode,
      message: loginRes.message,
      auth: completionState.finished && completionState.auth ? completionState.auth : auth
    }
  })

  orca.panels.handle('lark.auth.saveCredentials', async (input) => {
    if (input.brand) {
      await orca.settings.set('larkBrand', input.brand)
    }
    if (input.appId !== undefined && input.appId !== null) {
      await orca.settings.set('appId', input.appId.trim())
    }
    if (input.appSecret !== undefined && input.appSecret !== null) {
      if (input.appSecret.trim()) {
        await orca.secrets.set(SECRET_APP_SECRET_KEY, input.appSecret.trim())
      } else {
        await orca.secrets.delete(SECRET_APP_SECRET_KEY)
      }
    }
    if (input.userAccessToken !== undefined && input.userAccessToken !== null) {
      if (input.userAccessToken.trim()) {
        await orca.secrets.set(SECRET_USER_TOKEN_KEY, input.userAccessToken.trim())
      } else {
        await orca.secrets.delete(SECRET_USER_TOKEN_KEY)
      }
    }
    const opts = await loadClientOptions()
    const { auth } = await reconcileAuthState(opts)
    if (auth.connected) {
      clearPendingDeviceAuth(true)
    }
    invalidateRemoteTaskCache()
    const message = auth.connected
      ? locale === 'en' ? 'Credentials saved. Connected to Lark.' : 'Lark 凭证已保存并连接成功'
      : locale === 'en' ? 'Lark connection settings updated' : 'Lark 连接配置已更新'
    await notifyPanels('auth.updated', { auth, message })
    return {
      auth,
      message
    }
  })

  // Commands
  orca.commands.register('lark-tasks.refresh', async () => {
    const snap = await buildSnapshot({ forceRefresh: true })
    await notifyPanels('command.refresh')
    return locale === 'en'
      ? `Lark Tasks refreshed: ${snap.tasks.length} ${snap.tasks.length === 1 ? 'task' : 'tasks'}`
      : `Lark 任务已刷新：共 ${snap.tasks.length} 项任务`
  })

  orca.commands.register('lark-tasks.start-selected', async () => {
    const snap = await buildSnapshot()
    const firstOpen = snap.tasks.find((t) => !t.completed)
    if (!firstOpen) {
      return locale === 'en'
        ? 'No open tasks. Add or sync a task in the Lark Tasks panel first.'
        : '暂无可启动的 Lark 任务，请先在「Lark 任务」面板中添加或同步任务'
    }
    const res = await executeStartWork({
      taskGuid: firstOpen.guid,
      mode: 'worktree',
      agent: snap.defaultAgent,
      prompt: '',
      branchName: firstOpen.suggestedBranch,
      worktreeName: firstOpen.suggestedBranch,
      repoId: null,
      workspaceId: null,
      parentWorktree: 'none'
    })
    return res.message
  })

  // Host events
  orca.events.on('workspace.created', async () => {
    await notifyPanels('workspace.created')
  })

  orca.events.on('workspace.removed', async ({ workspaceId }) => {
    agentsByWorkspace.delete(workspaceId)
    await notifyPanels('workspace.removed')
  })

  orca.events.on('workspace.changed', async () => {
    await notifyPanels('workspace.changed')
  })

  orca.events.on('agent.status.changed', async (payload) => {
    if (payload.workspaceId) {
      const current = agentsByWorkspace.get(payload.workspaceId) ?? []
      const termId = payload.terminalId ?? payload.paneKey
      const nextEntry: LinkedWorkspaceAgent = {
        terminalId: termId,
        title: payload.title ?? null,
        agent: null,
        state: payload.state,
        stateStartedAt: payload.receivedAt
      }
      const existingIdx = current.findIndex((a) => a.terminalId === termId)
      const updated =
        existingIdx >= 0
          ? current.map((a, i) => (i === existingIdx ? { ...a, ...nextEntry } : a))
          : [...current, nextEntry]
      agentsByWorkspace.set(payload.workspaceId, updated)
    }
    await notifyPanels('agent.status.changed')
  })
}
