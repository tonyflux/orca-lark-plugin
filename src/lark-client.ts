// Lark / Feishu Task v2 adapter supporting both local `lark-cli` and direct OpenAPI v2 HTTPS calls.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { buildSuggestedBranchName, extractLarkGuid } from './prompts'
import type {
  LarkAuthState,
  LarkComment,
  LarkCompletionFilter,
  LarkLocale,
  LarkMember,
  LarkSubtask,
  LarkTaskFilter,
  LarkTaskItem,
  LarkTasklistSummary,
  OrcaRepoTarget
} from './protocol'

export interface LarkClientOptions {
  locale?: LarkLocale
  brand: 'lark' | 'feishu'
  cliPathSetting: string
  appIdSetting: string
  appSecret: string | null
  userAccessToken: string | null
  branchPrefix: string
}

export interface ExecCommandResult {
  ok: boolean
  code: number
  stdout: string
  stderr: string
  parsed: Record<string, unknown> | null
}

/** Injectable runner for unit tests; defaults to real `execFile`. */
export type CliRunner = (
  bin: string,
  args: readonly string[],
  timeoutMs?: number,
  signal?: AbortSignal
) => Promise<ExecCommandResult>

let activeCliRunner: CliRunner | null = null

export function setCliRunnerForTest(runner: CliRunner | null): void {
  activeCliRunner = runner
}

export function isCliRunnerMockedForTest(): boolean {
  return activeCliRunner !== null
}

export function getLarkCliConfigDir(): string {
  return join(homedir(), '.lark-cli')
}

export function authIdentityFingerprint(auth: LarkAuthState): string {
  return [
    auth.mode,
    auth.connected ? '1' : '0',
    auth.userTokenStatus,
    auth.brand,
    auth.appId ?? '',
    auth.userOpenId ?? '',
    auth.userName ?? '',
    auth.botReady ? '1' : '0'
  ].join('|')
}

export async function runCliCommand(
  bin: string,
  args: readonly string[],
  timeoutMs = 20000,
  signal?: AbortSignal
): Promise<ExecCommandResult> {
  if (signal?.aborted) {
    return { ok: false, code: 1, stdout: '', stderr: 'aborted', parsed: null }
  }
  if (activeCliRunner) {
    return activeCliRunner(bin, args, timeoutMs, signal)
  }
  const { promise, resolve } = Promise.withResolvers<ExecCommandResult>()
  const home = homedir()
  const extraPath = [
    process.env.PATH || process.env.Path || '',
    join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Applications/Orca.app/Contents/Resources/bin',
    '/usr/bin',
    '/bin'
  ].join(delimiter)
  const command = cliCommand(bin, args)
  execFile(
    command.bin,
    command.args,
    {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      signal,
      env: { ...process.env, PATH: extraPath }
    },
    (error, stdout, stderr) => {
      const text = (stdout || '').trim() || (stderr || '').trim()
      let parsed: Record<string, unknown> | null = null
      if (text.startsWith('{') || text.startsWith('[')) {
        try {
          const val = JSON.parse(text) as unknown
          parsed =
            val && typeof val === 'object' && !Array.isArray(val)
              ? (val as Record<string, unknown>)
              : { items: val }
        } catch {
          parsed = null
        }
      }
      resolve({
        ok: !error && (!parsed || parsed.ok !== false),
        code: error ? 1 : 0,
        stdout: stdout || '',
        stderr: stderr || '',
        parsed
      })
    }
  )
  return promise
}

function cliCommand(bin: string, args: readonly string[]): { bin: string; args: readonly string[] } {
  if (process.platform === 'win32' && /\.cmd$/i.test(bin)) {
    const launcher = join(dirname(bin), 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js')
    if (existsSync(launcher)) return { bin: 'node', args: [launcher, ...args] }
  }
  return { bin, args }
}

export function resolveLarkCliBinary(customPath = ''): string | null {
  if (activeCliRunner) {
    return customPath.trim() || 'lark-cli'
  }
  const trimmed = customPath.trim()
  if (trimmed && existsSync(trimmed)) return trimmed
  const home = homedir()
  const names = process.platform === 'win32' ? ['lark-cli.exe', 'lark-cli.cmd', 'lark-cli'] : ['lark-cli']
  const directories = [
    ...(process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean),
    join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    ...(process.platform === 'win32' && process.env.APPDATA ? [join(process.env.APPDATA, 'npm')] : [])
  ]
  for (const dir of directories) {
    for (const name of names) {
      const candidate = join(dir.replace(/^"|"$/g, ''), name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

export function resolveOrcaCliBinary(): string {
  if (activeCliRunner) return 'orca'
  const candidates = [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/usr/local/bin/orca',
    '/opt/homebrew/bin/orca'
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return 'orca'
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw
  }
  if (typeof raw === 'string' && raw.trim() && raw.trim() !== '0') {
    const num = Number(raw.trim())
    if (Number.isFinite(num) && num > 0) {
      return num < 1e11 ? num * 1000 : num
    }
    const parsed = Date.parse(raw.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function normalizeMember(raw: unknown, fallbackRole: LarkMember['role']): LarkMember | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const id = typeof obj.id === 'string' ? obj.id : typeof obj.open_id === 'string' ? obj.open_id : ''
  const name =
    typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim()
      : typeof obj.user_name === 'string' && obj.user_name.trim()
        ? obj.user_name.trim()
        : id
  if (!id && !name) return null
  const roleRaw = typeof obj.role === 'string' ? obj.role : fallbackRole
  const role: LarkMember['role'] =
    roleRaw === 'assignee' || roleRaw === 'follower' || roleRaw === 'creator'
      ? roleRaw
      : fallbackRole
  return { id: id || name, name: name || id, role }
}

/** Converts a raw Lark Task v2 object (from `lark-cli` or OpenAPI) into `LarkTaskItem`. */
export function normalizeLarkTask(
  raw: Record<string, unknown>,
  options: {
    locale?: LarkLocale
    brand?: 'lark' | 'feishu'
    branchPrefix?: string
    source?: 'lark-cli' | 'openapi' | 'local'
    tasklistMap?: ReadonlyMap<string, string>
  } = {}
): LarkTaskItem | null {
  const guidRaw =
    typeof raw.guid === 'string'
      ? raw.guid
      : typeof raw.task_guid === 'string'
        ? raw.task_guid
        : typeof raw.id === 'string'
          ? raw.id
          : ''
  const guid = guidRaw.trim()
  if (!guid) return null

  const storedTaskId =
    typeof raw.taskId === 'string' && raw.taskId.trim() && !raw.taskId.startsWith('LARK-')
      ? raw.taskId.trim()
      : ''
  const taskIdRaw =
    storedTaskId ||
    (typeof raw.task_id === 'string' && raw.task_id.trim()
      ? raw.task_id.trim()
      : typeof raw.suite_entity_num === 'string' && raw.suite_entity_num.trim()
        ? raw.suite_entity_num.trim()
        : `#${guid.slice(0, 6)}`)
  const summary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim()
      : typeof raw.title === 'string' && raw.title.trim()
        ? raw.title.trim()
        : `Lark ${taskIdRaw}`
  let description = typeof raw.description === 'string' ? raw.description : ''
  if (!description.trim() && raw.origin && typeof raw.origin === 'object') {
    const originObj = raw.origin as Record<string, unknown>
    const refs = Array.isArray(originObj.refer_resources) ? originObj.refer_resources : []
    const firstRef =
      refs[0] && typeof refs[0] === 'object' ? (refs[0] as Record<string, unknown>) : null
    const srcMsg =
      firstRef?.source_message && typeof firstRef.source_message === 'object'
        ? (firstRef.source_message as Record<string, unknown>)
        : null
    if (srcMsg && typeof srcMsg.content === 'string' && srcMsg.content.trim()) {
      description = srcMsg.content
        .replace(/^\s*\[卡片消息\]\s*/i, '')
        .replace(/<at[^>]*>(.*?)<\/at>/gi, '$1')
        .trim()
    } else if (originObj.href && typeof originObj.href === 'object') {
      const hrefObj = originObj.href as Record<string, unknown>
      const hTitle = typeof hrefObj.title === 'string' ? hrefObj.title.trim() : ''
      const hUrl = typeof hrefObj.url === 'string' ? hrefObj.url.trim() : ''
      if (hUrl) {
        description = hTitle ? `${hTitle}: ${hUrl}` : hUrl
      }
    }
  }

  const completedAtMs = parseTimestampMs(raw.completed_at ?? raw.completedAtMs)
  const statusStr = typeof raw.status === 'string' ? raw.status.toLowerCase() : ''
  const completed =
    Boolean(raw.completed) ||
    statusStr === 'done' ||
    statusStr === 'completed' ||
    (completedAtMs !== null && completedAtMs > 0)

  let dueAtMs: number | null = parseTimestampMs(raw.dueAtMs ?? raw.due_at)
  let dueIsAllDay = Boolean(raw.dueIsAllDay ?? raw.due_at)
  if (raw.due && typeof raw.due === 'object') {
    const dueObj = raw.due as Record<string, unknown>
    dueAtMs = parseTimestampMs(dueObj.timestamp ?? dueObj.due)
    dueIsAllDay = Boolean(dueObj.is_all_day)
  } else if (typeof raw.due === 'string' || typeof raw.due === 'number') {
    dueAtMs = parseTimestampMs(raw.due)
  }

  const createdAtMs = parseTimestampMs(raw.created_at ?? raw.createdAtMs) ?? Date.now()
  const updatedAtMs = parseTimestampMs(raw.updated_at ?? raw.updatedAtMs) ?? createdAtMs

  const creator = normalizeMember(raw.creator, 'creator')
  const assignees: LarkMember[] = []
  const followers: LarkMember[] = []

  if (Array.isArray(raw.members)) {
    for (const item of raw.members) {
      const m = normalizeMember(item, 'assignee')
      if (!m) continue
      if (m.role === 'follower') {
        followers.push(m)
      } else {
        assignees.push(m)
      }
    }
  } else if (Array.isArray(raw.assignees)) {
    for (const item of raw.assignees) {
      const m = normalizeMember(item, 'assignee')
      if (m) assignees.push(m)
    }
  }

  if (raw.source === 'local') {
    const me = options.locale === 'en' ? 'Me' : '我'
    if (creator?.id === 'local') creator.name = me
    for (const member of assignees) {
      if (member.id === 'local') member.name = me
    }
  }

  const tasklistGuids: string[] = []
  const tasklistNames: string[] = []
  if (Array.isArray(raw.tasklists)) {
    for (const tl of raw.tasklists) {
      if (tl && typeof tl === 'object') {
        const tlObj = tl as Record<string, unknown>
        const tlGuid =
          typeof tlObj.tasklist_guid === 'string'
            ? tlObj.tasklist_guid
            : typeof tlObj.guid === 'string'
              ? tlObj.guid
              : ''
        if (tlGuid) {
          tasklistGuids.push(tlGuid)
          const mappedName =
            typeof tlObj.name === 'string' && tlObj.name
              ? tlObj.name
              : options.tasklistMap?.get(tlGuid)
          if (mappedName) tasklistNames.push(mappedName)
        }
      }
    }
  } else if (Array.isArray(raw.tasklistGuids)) {
    for (const g of raw.tasklistGuids) {
      if (typeof g === 'string') {
        tasklistGuids.push(g)
        const name = options.tasklistMap?.get(g)
        if (name) tasklistNames.push(name)
      }
    }
  }
  if (Array.isArray(raw.tasklistNames) && tasklistNames.length === 0) {
    for (const n of raw.tasklistNames) {
      if (typeof n === 'string' && n.trim()) tasklistNames.push(n.trim())
    }
  }

  const brand = options.brand ?? 'lark'
  const defaultApplinkHost = brand === 'feishu' ? 'applink.feishu.cn' : 'applink.larkoffice.com'
  const url =
    typeof raw.url === 'string' && raw.url.trim()
      ? raw.url.trim()
      : `https://${defaultApplinkHost}/client/todo/task?guid=${encodeURIComponent(guid)}`

  const subtasks: LarkSubtask[] = Array.isArray(raw.subtasks)
    ? raw.subtasks
        .map((s): LarkSubtask | null => {
          if (!s || typeof s !== 'object') return null
          const so = s as Record<string, unknown>
          const sGuid = typeof so.guid === 'string' ? so.guid : ''
          const sSummary = typeof so.summary === 'string' ? so.summary : ''
          if (!sGuid || !sSummary) return null
          const sCompletedAt = parseTimestampMs(so.completed_at ?? so.completedAtMs)
          return {
            guid: sGuid,
            summary: sSummary,
            completed:
              Boolean(so.completed) ||
              so.status === 'done' ||
              (sCompletedAt !== null && sCompletedAt > 0),
            completedAtMs: sCompletedAt
          }
        })
        .filter((s): s is LarkSubtask => s !== null)
    : []

  const comments: LarkComment[] = Array.isArray(raw.comments)
    ? raw.comments
        .map((c): LarkComment | null => {
          if (!c || typeof c !== 'object') return null
          const co = c as Record<string, unknown>
          const id = typeof co.id === 'string' ? co.id : typeof co.cid === 'string' ? co.cid : ''
          const content = typeof co.content === 'string' ? co.content : ''
          if (!id || !content) return null
          const name = typeof co.creatorName === 'string'
            ? co.creatorName
            : normalizeMember(co.creator, 'creator')?.name
          const comment: LarkComment = {
            id,
            content,
            creatorName: name ?? '',
            createdAtMs: parseTimestampMs(co.created_at ?? co.createdAtMs) ?? Date.now()
          }
          if (co.creatorKind === 'self' || (raw.source === 'local' && !co.creatorKind && name === '我')) {
            comment.creatorKind = 'self'
            comment.creatorName = options.locale === 'en' ? 'Me' : '我'
          } else if (co.creatorKind === 'unknown' || !name) {
            comment.creatorKind = 'unknown'
            comment.creatorName = options.locale === 'en' ? 'Lark user' : 'Lark 用户'
          }
          return comment
        })
        .filter((c): c is LarkComment => c !== null)
    : []
  const subtaskCount =
    typeof raw.subtask_count === 'number'
      ? raw.subtask_count
      : typeof raw.subtaskCount === 'number'
        ? raw.subtaskCount
        : subtasks?.length ?? 0

  const branchPrefix = options.branchPrefix ?? 'lark-'
  const suggestedBranch =
    typeof raw.suggestedBranch === 'string' && raw.suggestedBranch.trim()
      ? raw.suggestedBranch.trim()
      : buildSuggestedBranchName({ guid, taskId: taskIdRaw, summary }, branchPrefix)

  return {
    guid,
    taskId: taskIdRaw,
    summary,
    description,
    completed,
    status: completed ? 'done' : 'todo',
    dueAtMs,
    dueIsAllDay,
    createdAtMs,
    updatedAtMs,
    completedAtMs,
    url,
    creator,
    assignees,
    followers,
    tasklistGuids,
    tasklistNames,
    subtaskCount,
    subtasks,
    comments,
    source:
      raw.source === 'lark-cli' || raw.source === 'openapi' || raw.source === 'local'
        ? raw.source
        : options.source ?? 'lark-cli',
    suggestedBranch,
    linkedWorkspaces: []
  }
}

function extractTaskArrayFromCliPayload(
  parsed: Record<string, unknown> | null
): Record<string, unknown>[] {
  if (!parsed) return []
  const candidates = [
    parsed.items,
    parsed.tasks,
    parsed.data && typeof parsed.data === 'object'
      ? (parsed.data as Record<string, unknown>).items
      : null,
    parsed.data && typeof parsed.data === 'object'
      ? (parsed.data as Record<string, unknown>).tasks
      : null,
    parsed.task ? [parsed.task] : null,
    parsed.data && typeof parsed.data === 'object' && (parsed.data as Record<string, unknown>).task
      ? [(parsed.data as Record<string, unknown>).task]
      : null
  ]
  for (const list of candidates) {
    if (Array.isArray(list)) {
      return list.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object')
      )
    }
  }
  return []
}

function readLocalLarkCliConfig(): {
  appId: string | null
  brand: 'lark' | 'feishu' | null
  userName: string | null
  userOpenId: string | null
} {
  try {
    const cfgPath = join(getLarkCliConfigDir(), 'config.json')
    if (!existsSync(cfgPath)) {
      return { appId: null, brand: null, userName: null, userOpenId: null }
    }
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
    const apps = Array.isArray(raw.apps) ? raw.apps : []
    const first =
      apps[0] && typeof apps[0] === 'object' ? (apps[0] as Record<string, unknown>) : null
    if (!first) return { appId: null, brand: null, userName: null, userOpenId: null }
    const users = Array.isArray(first.users) ? first.users : []
    const u0 =
      users[0] && typeof users[0] === 'object' ? (users[0] as Record<string, unknown>) : null
    return {
      appId: typeof first.appId === 'string' ? first.appId : null,
      brand: first.brand === 'feishu' ? 'feishu' : first.brand === 'lark' ? 'lark' : null,
      userName: u0 && typeof u0.userName === 'string' ? u0.userName : null,
      userOpenId: u0 && typeof u0.userOpenId === 'string' ? u0.userOpenId : null
    }
  } catch {
    return { appId: null, brand: null, userName: null, userOpenId: null }
  }
}

/** Derive display text from auth facts, including snapshots saved in another language. */
export function localizeAuthState(
  auth: Omit<LarkAuthState, 'message'>,
  locale: LarkLocale = 'zh'
): LarkAuthState {
  const en = locale === 'en'
  let message: string
  if (auth.mode === 'local-only') {
    message = en
      ? 'Local mode. Paste a Lark link or create a task to start work. Connect to Lark to sync automatically.'
      : '本地任务模式（可粘贴 Lark 链接/创建任务并启动工作区；连接 Lark 后可自动同步）'
  } else if (auth.userTokenStatus === 'expired') {
    message = en
      ? `Your Lark session expired${auth.userName ? ` (${auth.userName})` : ''}. Sign in again or use local tasks and links.`
      : `Lark 用户授权已过期 (${auth.userName || '未登录'})，请点击「登录 Lark 授权」刷新，或直接使用本地/链接任务`
  } else if (auth.mode === 'openapi') {
    message = en
      ? 'Connected to Lark OpenAPI with a user access token'
      : '已连接 Lark OpenAPI (个人访问令牌已就绪)'
  } else if (auth.connected) {
    const identity = auth.userName || auth.userOpenId || ''
    message = en ? `Connected to Lark${identity ? ` as ${identity}` : ''}` : `已连接 Lark 账号 ${identity}`.trim()
  } else {
    message = en
      ? 'Sign in to Lark to sync your tasks automatically.'
      : '需要登录 Lark 用户授权以自动拉取个人任务列表'
  }
  return { ...auth, message }
}

/** Inspects `lark-cli auth status` and OpenAPI credentials to build `LarkAuthState`. */
export async function checkLarkAuth(
  opts: LarkClientOptions,
  pendingAuth?: { verificationUrl: string | null; userCode: string | null }
): Promise<LarkAuthState> {
  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  const localCfg = readLocalLarkCliConfig()
  const brand = localCfg.brand ?? opts.brand ?? 'lark'

  if (opts.userAccessToken?.trim()) {
    return localizeAuthState({
      mode: 'openapi',
      connected: true,
      cliInstalled: Boolean(cliBin),
      cliPath: cliBin,
      appId: opts.appIdSetting || localCfg.appId,
      brand,
      userName: localCfg.userName || 'OpenAPI',
      userOpenId: localCfg.userOpenId,
      userTokenStatus: 'openapi-token',
      botReady: Boolean(opts.appIdSetting && opts.appSecret),
      missingScopes: [],
      consoleUrl: null,
      pendingVerificationUrl: pendingAuth?.verificationUrl ?? null,
      pendingUserCode: pendingAuth?.userCode ?? null
    }, opts.locale)
  }

  if (cliBin) {
    const res = await runCliCommand(cliBin, ['auth', 'status'], 10000)
    const parsed = res.parsed
    if (parsed) {
      const identities =
        parsed.identities && typeof parsed.identities === 'object'
          ? (parsed.identities as Record<string, unknown>)
          : {}
      const userObj =
        identities.user && typeof identities.user === 'object'
          ? (identities.user as Record<string, unknown>)
          : {}
      const botObj =
        identities.bot && typeof identities.bot === 'object'
          ? (identities.bot as Record<string, unknown>)
          : {}
      const userAvailable = Boolean(userObj.available)
      const botAvailable = Boolean(botObj.available)
      const tokenStatusRaw = typeof userObj.tokenStatus === 'string' ? userObj.tokenStatus : ''
      const userTokenStatus: LarkAuthState['userTokenStatus'] = userAvailable
        ? 'ready'
        : tokenStatusRaw === 'expired'
          ? 'expired'
          : 'missing'
      const userName =
        typeof userObj.userName === 'string' ? userObj.userName : localCfg.userName
      const userOpenId =
        typeof userObj.openId === 'string' ? userObj.openId : localCfg.userOpenId
      const appId = typeof parsed.appId === 'string' ? parsed.appId : localCfg.appId
      const parsedBrand =
        parsed.brand === 'feishu' ? 'feishu' : parsed.brand === 'lark' ? 'lark' : brand

      return localizeAuthState({
        mode: 'lark-cli',
        connected: userAvailable,
        cliInstalled: true,
        cliPath: cliBin,
        appId,
        brand: parsedBrand,
        userName,
        userOpenId,
        userTokenStatus,
        botReady: botAvailable,
        missingScopes: [],
        consoleUrl: appId
          ? `https://open.${parsedBrand === 'feishu' ? 'feishu.cn' : 'larksuite.com'}/app/${appId}/auth`
          : null,
        pendingVerificationUrl: pendingAuth?.verificationUrl ?? null,
        pendingUserCode: pendingAuth?.userCode ?? null
      }, opts.locale)
    }
  }

  return localizeAuthState({
    mode: 'local-only',
    connected: false,
    cliInstalled: Boolean(cliBin),
    cliPath: cliBin,
    appId: opts.appIdSetting || localCfg.appId,
    brand,
    userName: localCfg.userName,
    userOpenId: localCfg.userOpenId,
    userTokenStatus: 'missing',
    botReady: false,
    missingScopes: [],
    consoleUrl: null,
    pendingVerificationUrl: pendingAuth?.verificationUrl ?? null,
    pendingUserCode: pendingAuth?.userCode ?? null
  }, opts.locale)
}

export interface DeviceLoginCompletion {
  ok: boolean
  cancelled?: boolean
  expired?: boolean
  message: string
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  const { promise, resolve } = Promise.withResolvers<void>()
  const onAbort = (): void => {
    clearTimeout(timer)
    resolve()
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  signal?.addEventListener('abort', onAbort, { once: true })
  return promise
}

/** Starts `lark-cli auth login --no-wait --json` and awaits `--device-code` completion in the background. */
export async function startLarkCliDeviceLogin(
  opts: LarkClientOptions,
  scope?: string,
  onCompleted?: (result: DeviceLoginCompletion) => void | Promise<void>,
  signal?: AbortSignal
): Promise<{
  ok: boolean
  verificationUrl: string | null
  userCode: string | null
  deviceCode: string | null
  expiresInSec: number | null
  message: string
}> {
  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  if (!cliBin) {
    return {
      ok: false,
      verificationUrl: null,
      userCode: null,
      deviceCode: null,
      expiresInSec: null,
      message: opts.locale === 'en'
        ? 'lark-cli not found. Set its path or enter a Lark user access token in Settings.'
        : '未检测到 lark-cli，请在设置中配置路径或填入 Lark 个人访问令牌'
    }
  }
  const args = ['auth', 'login', '--no-wait', '--json']
  if (scope?.trim()) {
    args.push('--scope', scope.trim())
  } else {
    args.push('--recommend')
  }
  const res = await runCliCommand(cliBin, args, 15000, signal)
  const parsed = res.parsed
  const verificationUrl =
    parsed && typeof parsed.verification_url === 'string'
      ? parsed.verification_url
      : parsed && typeof parsed.verification_uri_complete === 'string'
        ? parsed.verification_uri_complete
        : parsed && typeof parsed.verification_uri === 'string'
          ? parsed.verification_uri
          : null
  const userCode =
    parsed && typeof parsed.user_code === 'string' ? parsed.user_code : null
  const deviceCode =
    parsed && typeof parsed.device_code === 'string' ? parsed.device_code : null
  const expiresInSec =
    parsed && typeof parsed.expires_in === 'number' && parsed.expires_in > 0
      ? parsed.expires_in
      : null
  const intervalSec =
    parsed && typeof parsed.interval === 'number' && parsed.interval > 0
      ? parsed.interval
      : 5

  if (!verificationUrl || !deviceCode) {
    const errObj =
      parsed && parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : null
    const errMsg =
      (errObj && typeof errObj.message === 'string' ? errObj.message : null) ||
      res.stderr.trim() ||
      (opts.locale === 'en' ? 'Could not start Lark device sign-in' : '无法发起 Lark 设备登录')
    return {
      ok: false,
      verificationUrl: null,
      userCode: null,
      deviceCode: null,
      expiresInSec: null,
      message: errMsg
    }
  }

  if (onCompleted && !signal?.aborted) {
    const maxWaitMs = Math.min(Math.max(((expiresInSec ?? 300) + 30) * 1000, 60000), 15 * 60 * 1000)
    const deadlineMs = Date.now() + maxWaitMs
    const pollIntervalMs = activeCliRunner
      ? Math.min(Math.max(intervalSec * 1000, 10), 15000)
      : Math.min(Math.max(intervalSec * 1000, 2000), 15000)

    const pollLoop = async (): Promise<void> => {
      try {
        while (!signal?.aborted) {
          const remainingMs = deadlineMs - Date.now()
          if (remainingMs <= 0) {
            await onCompleted({
              ok: false,
              expired: true,
              message: opts.locale === 'en'
                ? 'Lark sign-in timed out. Sign in again.'
                : 'Lark 授权已超时，请重新点击「一键登录 Lark」'
            })
            return
          }
          const pollRes = await runCliCommand(
            cliBin,
            ['auth', 'login', '--device-code', deviceCode, '--json'],
            remainingMs,
            signal
          )
          if (signal?.aborted) {
            await onCompleted({ ok: false, cancelled: true, message: '' })
            return
          }
          if (pollRes.ok) {
            await onCompleted({
              ok: true,
              message: opts.locale === 'en' ? 'Signed in to Lark' : 'Lark 授权登录成功'
            })
            return
          }
          const errObj =
            pollRes.parsed?.error && typeof pollRes.parsed.error === 'object'
              ? (pollRes.parsed.error as Record<string, unknown>)
              : null
          const subtype = typeof errObj?.subtype === 'string' ? errObj.subtype : ''
          const errMsg =
            (errObj && typeof errObj.message === 'string' ? errObj.message : null) ||
            pollRes.stderr.trim() ||
            (opts.locale === 'en' ? 'Lark sign-in was not completed' : 'Lark 授权未完成')
          const isPending =
            subtype === 'authorization_pending' ||
            subtype === 'slow_down' ||
            /authorization_pending|slow_down/i.test(errMsg)
          if (isPending && Date.now() + pollIntervalMs < deadlineMs) {
            await sleepAbortable(
              subtype === 'slow_down' ? pollIntervalMs + 2000 : pollIntervalMs,
              signal
            )
            continue
          }
          const expired = /expired|timeout|超时|过期/i.test(errMsg)
          await onCompleted({
            ok: false,
            expired,
            message: expired
              ? opts.locale === 'en' ? 'The Lark sign-in link expired. Sign in again.' : 'Lark 授权链接已过期，请重新登录'
              : errMsg
          })
          return
        }
        await onCompleted({ ok: false, cancelled: true, message: '' })
      } catch (err) {
        if (signal?.aborted) {
          await onCompleted({ ok: false, cancelled: true, message: '' })
          return
        }
        await onCompleted({
          ok: false,
          message: err instanceof Error ? err.message
            : opts.locale === 'en' ? 'Could not check Lark sign-in status' : 'Lark 授权状态检测失败'
        })
      }
    }
    void pollLoop()
  }

  return {
    ok: true,
    verificationUrl,
    userCode,
    deviceCode,
    expiresInSec,
    message: opts.locale === 'en'
      ? `Open the Lark sign-in link in your browser${userCode ? ` and confirm code ${userCode}` : ''}. Your status will update automatically.`
      : userCode
        ? `请在浏览器中打开授权链接并确认验证码 ${userCode}（完成后自动更新）`
        : '请在浏览器中打开 Lark 授权链接完成登录（完成后自动更新）'
  }
}

async function callLarkOpenApi(
  opts: LarkClientOptions,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: Record<string, unknown>
): Promise<{ ok: boolean; data: Record<string, unknown> | null; error?: string }> {
  const token = opts.userAccessToken?.trim()
  if (!token) {
    return { ok: false, data: null, error: opts.locale === 'en'
      ? 'No Lark user access token configured' : '未配置 Lark User Access Token' }
  }
  const host = opts.brand === 'feishu' ? 'open.feishu.cn' : 'open.larksuite.com'
  const url = `https://${host}${path}`
  try {
    const resp = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8'
      },
      body: body ? JSON.stringify(body) : undefined
    })
    const json = (await resp.json()) as Record<string, unknown>
    if (json.code !== undefined && json.code !== 0) {
      return {
        ok: false,
        data: json,
        error: typeof json.msg === 'string' ? json.msg
          : `Lark API ${opts.locale === 'en' ? 'error' : '错误'} ${String(json.code)}`
      }
    }
    const data =
      json.data && typeof json.data === 'object'
        ? (json.data as Record<string, unknown>)
        : json
    return { ok: true, data }
  } catch (err) {
    return {
      ok: false,
      data: null,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

/** Fetches tasks from `lark-cli` or OpenAPI v2, returning normalized tasks and any warning. */
export async function fetchRemoteLarkTasks(
  opts: LarkClientOptions,
  params: {
    filter: LarkTaskFilter
    completion: LarkCompletionFilter
    query?: string
    tasklistGuid?: string | null
    tasklistMap?: ReadonlyMap<string, string>
    signal?: AbortSignal
  }
): Promise<{
  tasks: LarkTaskItem[]
  warning: string | null
  missingScopes?: string[]
  consoleUrl?: string | null
  authExpired?: boolean
}> {
  const query = params.query?.trim() ?? ''
  const pastedGuid = extractLarkGuid(query)

  // 1) Direct OpenAPI mode if userAccessToken is configured
  if (opts.userAccessToken?.trim()) {
    if (pastedGuid) {
      const single = await callLarkOpenApi(
        opts,
        'GET',
        `/open-apis/task/v2/tasks/${encodeURIComponent(pastedGuid)}?user_id_type=open_id`
      )
      if (single.ok && single.data?.task && typeof single.data.task === 'object') {
        const item = normalizeLarkTask(single.data.task as Record<string, unknown>, {
          brand: opts.brand,
          branchPrefix: opts.branchPrefix,
          locale: opts.locale,
          source: 'openapi',
          tasklistMap: params.tasklistMap
        })
        return { tasks: item ? [item] : [], warning: null }
      }
    }

    const endpoint =
      params.filter === 'tasklists' && params.tasklistGuid
        ? `/open-apis/task/v2/tasklists/${encodeURIComponent(params.tasklistGuid)}/tasks?page_size=50&user_id_type=open_id`
        : `/open-apis/task/v2/tasks?page_size=50&user_id_type=open_id${
            params.completion === 'completed' || params.filter === 'done'
              ? '&completed=true'
              : params.completion === 'incomplete'
                ? '&completed=false'
                : ''
          }`
    const res = await callLarkOpenApi(opts, 'GET', endpoint)
    if (!res.ok) {
      return { tasks: [], warning: res.error || (opts.locale === 'en'
        ? 'Could not fetch tasks from Lark OpenAPI' : '无法从 Lark OpenAPI 拉取任务') }
    }
    const rawItems = extractTaskArrayFromCliPayload(res.data)
    const tasks = rawItems
      .map((r) =>
        normalizeLarkTask(r, {
          brand: opts.brand,
          branchPrefix: opts.branchPrefix,
          locale: opts.locale,
          source: 'openapi',
          tasklistMap: params.tasklistMap
        })
      )
      .filter((t): t is LarkTaskItem => t !== null)
    return { tasks, warning: null }
  }

  // 2) lark-cli mode
  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  if (!cliBin) {
    return { tasks: [], warning: null }
  }

  if (pastedGuid) {
    const single = await runCliCommand(cliBin, [
      'task',
      'tasks',
      'get',
      '--params',
      JSON.stringify({ task_guid: pastedGuid, user_id_type: 'open_id' })
    ])
    if (single.ok && single.parsed) {
      const items = extractTaskArrayFromCliPayload(single.parsed)
      const normalized = items
        .map((r) =>
          normalizeLarkTask(r, {
            brand: opts.brand,
            branchPrefix: opts.branchPrefix,
            locale: opts.locale,
            source: 'lark-cli',
            tasklistMap: params.tasklistMap
          })
        )
        .filter((t): t is LarkTaskItem => t !== null)
      if (normalized.length > 0) {
        return { tasks: normalized, warning: null }
      }
    }
  }

  let args: string[]
  if (params.filter === 'tasklists' && params.tasklistGuid) {
    const tlParams: Record<string, unknown> = {
      tasklist_guid: params.tasklistGuid,
      page_size: 50,
      user_id_type: 'open_id'
    }
    if (params.completion === 'incomplete') tlParams.completed = false
    else if (params.completion === 'completed') tlParams.completed = true
    args = ['task', 'tasklists', 'tasks', '--as', 'user', '--params', JSON.stringify(tlParams)]
  } else if (query) {
    args = ['task', '+search', '--query', query, '--page-limit', '2']
    if (params.completion === 'incomplete') args.push('--completed=false')
    else if (params.completion === 'completed') args.push('--completed=true')
  } else if (params.filter === 'related') {
    args = ['task', '+get-related-tasks', '--page-limit', '1']
    if (params.completion === 'incomplete') args.push('--include-complete=false')
    else if (params.completion === 'completed') args.push('--include-complete=true')
  } else {
    const listParams: Record<string, unknown> = {
      type: 'my_tasks',
      page_size: 50,
      user_id_type: 'open_id'
    }
    if (params.filter === 'done' || params.completion === 'completed') {
      listParams.completed = true
    } else if (params.completion === 'incomplete') {
      listParams.completed = false
    }
    args = ['task', 'tasks', 'list', '--as', 'user', '--params', JSON.stringify(listParams)]
  }
  const res = await runCliCommand(cliBin, args, 20000, params.signal)
  if (!res.ok) {
    const errObj =
      res.parsed?.error && typeof res.parsed.error === 'object'
        ? (res.parsed.error as Record<string, unknown>)
        : null
    const missingScopes = Array.isArray(errObj?.missing_scopes)
      ? errObj.missing_scopes.filter((s): s is string => typeof s === 'string')
      : undefined
    const consoleUrl = typeof errObj?.console_url === 'string' ? errObj.console_url : null
    const errMsg =
      (errObj && typeof errObj.message === 'string' ? errObj.message : null) ||
      res.stderr.trim() ||
      null
    const errType = typeof errObj?.type === 'string' ? errObj.type : ''
    const hasMissingScopes = Boolean(missingScopes && missingScopes.length > 0)
    const authExpired =
      !hasMissingScopes &&
      (errType === 'authentication' ||
        /token.*expired|invalid.*token|unauthorized|not logged in|please.*login|re-?login|token.*过期|未登录/i.test(
          errMsg ?? ''
        ))
    return {
      tasks: [],
      warning: errMsg,
      missingScopes,
      consoleUrl,
      authExpired
    }
  }

  const rawItems = extractTaskArrayFromCliPayload(res.parsed)
  const tasks = rawItems
    .map((r) => {
      const item = normalizeLarkTask(r, {
        brand: opts.brand,
        branchPrefix: opts.branchPrefix,
        locale: opts.locale,
        source: 'lark-cli',
        tasklistMap: params.tasklistMap
      })
      if (item && params.completion === 'completed' && !r.status && !r.completed_at) {
        return { ...item, completed: true, status: 'done' as const }
      }
      return item
    })
    .filter((t): t is LarkTaskItem => t !== null)

  return { tasks, warning: null }
}

/** Fetches tasklists from `lark-cli` or OpenAPI v2. */
export async function fetchRemoteTasklists(
  opts: LarkClientOptions
): Promise<LarkTasklistSummary[]> {
  if (opts.userAccessToken?.trim()) {
    const res = await callLarkOpenApi(
      opts,
      'GET',
      '/open-apis/task/v2/tasklists?page_size=50&user_id_type=open_id'
    )
    if (res.ok && res.data && Array.isArray(res.data.items)) {
      return res.data.items
        .map((item): LarkTasklistSummary | null => {
          if (!item || typeof item !== 'object') return null
          const obj = item as Record<string, unknown>
          const guid = typeof obj.guid === 'string' ? obj.guid : ''
          const name = typeof obj.name === 'string' ? obj.name : ''
          if (!guid || !name) return null
          return {
            guid,
            name,
            creatorName: null,
            updatedAtMs: parseTimestampMs(obj.updated_at) ?? null
          }
        })
        .filter((x): x is LarkTasklistSummary => x !== null)
    }
    return []
  }

  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  if (!cliBin) return []
  const res = await runCliCommand(
    cliBin,
    ['task', 'tasklists', 'list', '--params', JSON.stringify({ page_size: 50 })],
    12000
  )
  if (!res.ok || !res.parsed) return []
  const items = extractTaskArrayFromCliPayload(res.parsed)
  return items
    .map((obj): LarkTasklistSummary | null => {
      const guid = typeof obj.guid === 'string' ? obj.guid : ''
      const name = typeof obj.name === 'string' ? obj.name : ''
      if (!guid || !name) return null
      return {
        guid,
        name,
        creatorName: null,
        updatedAtMs: parseTimestampMs(obj.updated_at) ?? null
      }
    })
    .filter((x): x is LarkTasklistSummary => x !== null)
}

/** Fetches full detail (including subtasks) for one Lark task. */
export async function fetchRemoteTaskDetail(
  opts: LarkClientOptions,
  taskGuid: string,
  tasklistMap?: ReadonlyMap<string, string>
): Promise<{ task: LarkTaskItem | null; warning: string | null }> {
  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)

  if (opts.userAccessToken?.trim()) {
    const [detailRes, subRes] = await Promise.all([
      callLarkOpenApi(
        opts,
        'GET',
        `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}?user_id_type=open_id`
      ),
      callLarkOpenApi(
        opts,
        'GET',
        `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}/subtasks?page_size=50&user_id_type=open_id`
      )
    ])
    if (detailRes.ok && detailRes.data?.task && typeof detailRes.data.task === 'object') {
      const rawTask = { ...(detailRes.data.task as Record<string, unknown>) }
      if (subRes.ok && subRes.data && Array.isArray(subRes.data.items)) {
        rawTask.subtasks = subRes.data.items
      }
      return {
        task: normalizeLarkTask(rawTask, {
          brand: opts.brand,
          branchPrefix: opts.branchPrefix,
          locale: opts.locale,
          source: 'openapi',
          tasklistMap
        }),
        warning: null
      }
    }
    return { task: null, warning: detailRes.error ?? null }
  }

  if (!cliBin) return { task: null, warning: null }
  const [detailRes, subRes] = await Promise.all([
    runCliCommand(cliBin, [
      'task',
      'tasks',
      'get',
      '--params',
      JSON.stringify({ task_guid: taskGuid, user_id_type: 'open_id' })
    ]),
    runCliCommand(cliBin, [
      'task',
      'subtasks',
      'list',
      '--params',
      JSON.stringify({ task_guid: taskGuid, page_size: 50, user_id_type: 'open_id' })
    ])
  ])
  if (!detailRes.ok || !detailRes.parsed) {
    return { task: null, warning: null }
  }
  const items = extractTaskArrayFromCliPayload(detailRes.parsed)
  if (items.length === 0) return { task: null, warning: null }
  const rawTask = { ...items[0] }
  if (subRes.ok && subRes.parsed) {
    rawTask.subtasks = extractTaskArrayFromCliPayload(subRes.parsed)
  }
  return {
    task: normalizeLarkTask(rawTask, {
      brand: opts.brand,
      branchPrefix: opts.branchPrefix,
      locale: opts.locale,
      source: 'lark-cli',
      tasklistMap
    }),
    warning: null
  }
}

/** Creates a task in Lark (via OpenAPI or `lark-cli task +create`), falling back to local store if offline/unauthorized. */
export async function createLarkTask(
  opts: LarkClientOptions,
  input: {
    summary: string
    description?: string | null
    due?: string | null
    tasklistGuid?: string | null
    assigneeOpenId?: string | null
    urlOrGuid?: string | null
  }
): Promise<{ task: LarkTaskItem; warning: string | null }> {
  const summary = input.summary.trim()
  const extractedGuid = input.urlOrGuid ? extractLarkGuid(input.urlOrGuid) : null

  // If the user pasted an existing Lark URL/GUID, try fetching its details first
  if (extractedGuid) {
    const fetched = await fetchRemoteTaskDetail(opts, extractedGuid)
    if (fetched.task) {
      return { task: fetched.task, warning: null }
    }
  }

  // Try OpenAPI creation
  if (opts.userAccessToken?.trim() && !extractedGuid) {
    const payload: Record<string, unknown> = {
      summary,
      description: input.description?.trim() || undefined
    }
    if (input.due?.trim()) {
      const parsedDue = Date.parse(input.due.trim())
      if (Number.isFinite(parsedDue)) {
        payload.due = { timestamp: String(parsedDue), is_all_day: input.due.trim().length <= 10 }
      }
    }
    if (input.assigneeOpenId) {
      payload.members = [{ id: input.assigneeOpenId, role: 'assignee', type: 'user' }]
    }
    if (input.tasklistGuid) {
      payload.tasklists = [{ tasklist_guid: input.tasklistGuid }]
    }
    const res = await callLarkOpenApi(
      opts,
      'POST',
      '/open-apis/task/v2/tasks?user_id_type=open_id',
      payload
    )
    if (res.ok && res.data?.task && typeof res.data.task === 'object') {
      const normalized = normalizeLarkTask(res.data.task as Record<string, unknown>, {
        brand: opts.brand,
        branchPrefix: opts.branchPrefix,
        locale: opts.locale,
        source: 'openapi'
      })
      if (normalized) return { task: normalized, warning: null }
    }
  }

  // Try lark-cli +create
  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  if (cliBin && !extractedGuid) {
    const args = ['task', '+create', '--summary', summary]
    if (input.description?.trim()) args.push('--description', input.description.trim())
    if (input.due?.trim()) args.push('--due', input.due.trim())
    if (input.assigneeOpenId) args.push('--assignee', input.assigneeOpenId)
    if (input.tasklistGuid) args.push('--tasklist-id', input.tasklistGuid)

    const res = await runCliCommand(cliBin, args, 15000)
    if (res.ok && res.parsed) {
      const items = extractTaskArrayFromCliPayload(res.parsed)
      const first = items[0] ?? res.parsed
      const normalized = normalizeLarkTask(first, {
        brand: opts.brand,
        branchPrefix: opts.branchPrefix,
        locale: opts.locale,
        source: 'lark-cli'
      })
      if (normalized) return { task: normalized, warning: null }
    }
  }

  // Fallback: create a local/imported task item so the user can always work in Orca immediately
  const now = Date.now()
  const guid =
    extractedGuid ||
    `lark-local-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const taskId = `LARK-${guid.replace(/^lark-local-/, '').slice(0, 6).toUpperCase()}`
  const dueMs = input.due?.trim() ? Date.parse(input.due.trim()) : NaN
  const defaultApplinkHost =
    opts.brand === 'feishu' ? 'applink.feishu.cn' : 'applink.larkoffice.com'
  const url =
    input.urlOrGuid?.trim().startsWith('http')
      ? input.urlOrGuid.trim()
      : `https://${defaultApplinkHost}/client/todo/task?guid=${encodeURIComponent(guid)}`

  const task: LarkTaskItem = {
    guid,
    taskId,
    summary,
    description: input.description?.trim() ?? '',
    completed: false,
    status: 'todo',
    dueAtMs: Number.isFinite(dueMs) ? dueMs : null,
    dueIsAllDay: Boolean(input.due && input.due.trim().length <= 10),
    createdAtMs: now,
    updatedAtMs: now,
    completedAtMs: null,
    url,
    creator: { id: 'local', name: opts.locale === 'en' ? 'Me' : '我', role: 'creator' },
    assignees: [{ id: 'local', name: opts.locale === 'en' ? 'Me' : '我', role: 'assignee' }],
    followers: [],
    tasklistGuids: input.tasklistGuid ? [input.tasklistGuid] : [],
    tasklistNames: [],
    subtaskCount: 0,
    subtasks: [],
    comments: [],
    source: 'local',
    suggestedBranch: buildSuggestedBranchName({ guid, taskId, summary }, opts.branchPrefix),
    linkedWorkspaces: []
  }

  return {
    task,
    warning: extractedGuid
      ? opts.locale === 'en' ? 'Imported the Lark task to your local list' : '已通过 Lark 任务 GUID/链接导入到本地任务列表'
      : null
  }
}

/** Updates task fields remotely (if possible) and returns warning if remote failed. */
export async function updateRemoteLarkTask(
  opts: LarkClientOptions,
  input: {
    taskGuid: string
    summary?: string | null
    description?: string | null
    due?: string | null
  }
): Promise<{ warning: string | null }> {
  if (input.taskGuid.startsWith('lark-local-')) return { warning: null }

  if (opts.userAccessToken?.trim()) {
    const taskPatch: Record<string, unknown> = {}
    const updateFields: string[] = []
    if (input.summary !== undefined && input.summary !== null) {
      taskPatch.summary = input.summary
      updateFields.push('summary')
    }
    if (input.description !== undefined && input.description !== null) {
      taskPatch.description = input.description
      updateFields.push('description')
    }
    if (input.due !== undefined) {
      if (input.due === null || input.due === '') {
        taskPatch.due = null
      } else {
        const ms = Date.parse(input.due)
        if (Number.isFinite(ms)) {
          taskPatch.due = { timestamp: String(ms), is_all_day: input.due.length <= 10 }
        }
      }
      updateFields.push('due')
    }
    const res = await callLarkOpenApi(
      opts,
      'PATCH',
      `/open-apis/task/v2/tasks/${encodeURIComponent(input.taskGuid)}?user_id_type=open_id`,
      { task: taskPatch, update_fields: updateFields }
    )
    return { warning: res.ok ? null : res.error ?? (opts.locale === 'en'
      ? 'Could not update the task in Lark. Changes were saved locally.'
      : '远程更新 Lark 任务失败，已保存在本地缓存') }
  }

  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  if (!cliBin) return { warning: null }
  const args = ['task', '+update', '--task-id', input.taskGuid]
  if (input.summary !== undefined && input.summary !== null) args.push('--summary', input.summary)
  if (input.description !== undefined && input.description !== null) {
    args.push('--description', input.description)
  }
  if (input.due) args.push('--due', input.due)
  const res = await runCliCommand(cliBin, args, 15000)
  return { warning: res.ok ? null : opts.locale === 'en'
    ? 'Could not sync with Lark. The task was updated locally.'
    : 'Lark 远端同步未生效，已更新本地任务状态' }
}

/** Completes or reopens a Lark task remotely. */
export async function toggleRemoteLarkTaskStatus(
  opts: LarkClientOptions,
  taskGuid: string,
  completed: boolean
): Promise<{ warning: string | null }> {
  if (taskGuid.startsWith('lark-local-')) return { warning: null }

  if (opts.userAccessToken?.trim()) {
    const res = await callLarkOpenApi(
      opts,
      'PATCH',
      `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}?user_id_type=open_id`,
      {
        task: { completed_at: completed ? String(Date.now()) : '0' },
        update_fields: ['completed_at']
      }
    )
    return { warning: res.ok ? null : res.error ?? null }
  }

  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  if (!cliBin) return { warning: null }
  const subcmd = completed ? '+complete' : '+reopen'
  const res = await runCliCommand(cliBin, ['task', subcmd, '--task-id', taskGuid], 15000)
  return { warning: res.ok ? null : opts.locale === 'en'
    ? 'Could not sync with Lark. The task status was updated locally.'
    : 'Lark 远端状态未同步，已在本地更新任务完成状态' }
}

/** Adds a subtask remotely if connected. */
export async function createRemoteLarkSubtask(
  opts: LarkClientOptions,
  taskGuid: string,
  summary: string
): Promise<{ subtask: LarkSubtask; warning: string | null }> {
  const fallback: LarkSubtask = {
    guid: `sub-${Date.now().toString(36)}`,
    summary,
    completed: false,
    completedAtMs: null
  }
  if (taskGuid.startsWith('lark-local-')) {
    return { subtask: fallback, warning: null }
  }

  if (opts.userAccessToken?.trim()) {
    const res = await callLarkOpenApi(
      opts,
      'POST',
      `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}/subtasks?user_id_type=open_id`,
      { summary }
    )
    if (res.ok && res.data?.subtask && typeof res.data.subtask === 'object') {
      const subObj = res.data.subtask as Record<string, unknown>
      return {
        subtask: {
          guid: typeof subObj.guid === 'string' ? subObj.guid : fallback.guid,
          summary: typeof subObj.summary === 'string' ? subObj.summary : summary,
          completed: false,
          completedAtMs: null
        },
        warning: null
      }
    }
  }

  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  if (cliBin) {
    const res = await runCliCommand(
      cliBin,
      [
        'task',
        'subtasks',
        'create',
        '--params',
        JSON.stringify({ task_guid: taskGuid }),
        '--data',
        JSON.stringify({ summary })
      ],
      15000
    )
    if (res.ok && res.parsed?.subtask && typeof res.parsed.subtask === 'object') {
      const subObj = res.parsed.subtask as Record<string, unknown>
      return {
        subtask: {
          guid: typeof subObj.guid === 'string' ? subObj.guid : fallback.guid,
          summary: typeof subObj.summary === 'string' ? subObj.summary : summary,
          completed: false,
          completedAtMs: null
        },
        warning: null
      }
    }
  }

  return { subtask: fallback, warning: null }
}

/** Posts a comment to a Lark task via `lark-cli task +comment` or OpenAPI v2. */
export async function createRemoteLarkComment(
  opts: LarkClientOptions,
  taskGuid: string,
  content: string
): Promise<{ comment: LarkComment; warning: string | null }> {
  const fallback: LarkComment = {
    id: `c-${Date.now().toString(36)}`,
    content,
    creatorKind: 'self',
    creatorName: opts.locale === 'en' ? 'Me' : '我',
    createdAtMs: Date.now()
  }
  if (taskGuid.startsWith('lark-local-')) {
    return { comment: fallback, warning: null }
  }

  if (opts.userAccessToken?.trim()) {
    const res = await callLarkOpenApi(opts, 'POST', '/open-apis/task/v2/comments', {
      content,
      resource_type: 'task',
      resource_id: taskGuid
    })
    if (res.ok && res.data?.comment && typeof res.data.comment === 'object') {
      const co = res.data.comment as Record<string, unknown>
      return {
        comment: {
          ...fallback,
          id: typeof co.id === 'string' ? co.id : fallback.id
        },
        warning: null
      }
    }
  }

  const cliBin = resolveLarkCliBinary(opts.cliPathSetting)
  if (cliBin) {
    const res = await runCliCommand(
      cliBin,
      ['task', '+comment', '--task-id', taskGuid, '--content', content],
      15000
    )
    if (res.ok) {
      return { comment: fallback, warning: null }
    }
  }

  return { comment: fallback, warning: opts.locale === 'en'
    ? 'Comment saved locally. Could not sync it to Lark.'
    : '评论已保存到本地任务记录（Lark 远端未同步）' }
}

/** Queries `orca repo list --json` to list registered Git/folder projects for new worktree creation. */
export async function listOrcaRepos(): Promise<OrcaRepoTarget[]> {
  const orcaBin = resolveOrcaCliBinary()
  const res = await runCliCommand(orcaBin, ['repo', 'list', '--json'], 8000)
  const parsed = res.parsed
  const resultObj =
    parsed?.result && typeof parsed.result === 'object'
      ? (parsed.result as Record<string, unknown>)
      : parsed
  const reposRaw = Array.isArray(resultObj?.repos)
    ? resultObj.repos
    : Array.isArray(resultObj?.items)
      ? resultObj.items
      : []

  return reposRaw
    .map((r): OrcaRepoTarget | null => {
      if (!r || typeof r !== 'object') return null
      const ro = r as Record<string, unknown>
      const id = typeof ro.id === 'string' ? ro.id : ''
      const path = typeof ro.path === 'string' ? ro.path : ''
      if (!id || !path) return null
      const name =
        typeof ro.displayName === 'string' && ro.displayName
          ? ro.displayName
          : typeof ro.name === 'string' && ro.name
            ? ro.name
            : path.split('/').pop() || id
      return {
        id,
        name,
        path,
        kind: ro.kind === 'folder' ? 'folder' : 'git',
        defaultBaseRef: typeof ro.defaultBaseRef === 'string' ? ro.defaultBaseRef : null
      }
    })
    .filter((r): r is OrcaRepoTarget => r !== null)
}

/** Runs `orca worktree create` to create a dedicated Git worktree and start the selected agent with prompt. */
export async function createOrcaWorktreeForTask(params: {
  locale?: LarkLocale
  name: string
  repoId?: string | null
  agent: string
  prompt: string
  comment: string
  parentWorktree?: 'active' | 'none' | null
}): Promise<{
  ok: boolean
  workspaceId: string | null
  worktreePath: string | null
  branchName: string | null
  agentHandle: string | null
  error?: string
}> {
  const orcaBin = resolveOrcaCliBinary()
  const args = ['worktree', 'create', '--name', params.name]
  if (params.repoId) {
    args.push('--repo', params.repoId.startsWith('id:') ? params.repoId : `id:${params.repoId}`)
  }
  if (params.parentWorktree === 'active') {
    args.push('--parent-worktree', 'active')
  } else {
    args.push('--no-parent')
  }
  if (params.agent) {
    args.push('--agent', params.agent)
  }
  if (params.prompt) {
    args.push('--prompt', params.prompt)
  }
  if (params.comment) {
    args.push('--comment', params.comment)
  }
  args.push('--activate', '--json')

  const res = await runCliCommand(orcaBin, args, 45000)
  const parsed = res.parsed
  if (!res.ok || !parsed || parsed.ok === false) {
    const errObj =
      parsed?.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : null
    const errMsg =
      (errObj && typeof errObj.message === 'string' ? errObj.message : null) ||
      res.stderr.trim() ||
      (params.locale === 'en' ? 'Could not create the Orca worktree' : '创建 Orca 工作树失败')
    return {
      ok: false,
      workspaceId: null,
      worktreePath: null,
      branchName: null,
      agentHandle: null,
      error: errMsg
    }
  }

  const resultObj =
    parsed.result && typeof parsed.result === 'object'
      ? (parsed.result as Record<string, unknown>)
      : parsed
  const worktreeObj =
    resultObj.worktree && typeof resultObj.worktree === 'object'
      ? (resultObj.worktree as Record<string, unknown>)
      : resultObj
  const launchObj =
    resultObj.launch && typeof resultObj.launch === 'object'
      ? (resultObj.launch as Record<string, unknown>)
      : null
  const outcomeObj =
    launchObj?.outcome && typeof launchObj.outcome === 'object'
      ? (launchObj.outcome as Record<string, unknown>)
      : null

  const identityObj =
    worktreeObj.identity && typeof worktreeObj.identity === 'object'
      ? (worktreeObj.identity as Record<string, unknown>)
      : null
  const workspaceId =
    identityObj && typeof identityObj.key === 'string' && identityObj.key
      ? `identity:${identityObj.key}`
      : typeof worktreeObj.id === 'string'
        ? worktreeObj.id
        : typeof resultObj.id === 'string'
          ? resultObj.id
          : null
  const worktreePath =
    typeof worktreeObj.path === 'string'
      ? worktreeObj.path
      : typeof resultObj.path === 'string'
        ? resultObj.path
        : null
  const branchName =
    typeof worktreeObj.branch === 'string'
      ? worktreeObj.branch.replace(/^refs\/heads\//, '')
      : typeof resultObj.branch === 'string'
        ? resultObj.branch.replace(/^refs\/heads\//, '')
        : params.name
  const agentHandle =
    (outcomeObj && typeof outcomeObj.handle === 'string' ? outcomeObj.handle : null) ||
    (typeof resultObj.agentTerminalHandle === 'string' ? resultObj.agentTerminalHandle : null)

  return {
    ok: true,
    workspaceId,
    worktreePath,
    branchName,
    agentHandle
  }
}

/** Opens a `lark://` or `feishu://` deeplink directly in the local LarkSuite / Feishu desktop client. */
export async function openLarkDeepLink(
  deeplink: string,
  locale: LarkLocale = 'zh'
): Promise<{ ok: boolean; error?: string }> {
  if (activeCliRunner) {
    const res = await activeCliRunner('open', [deeplink], 5000)
    return { ok: res.ok }
  }
  const opener = existsSync('/usr/bin/open') ? '/usr/bin/open' : 'xdg-open'
  const res = await runCliCommand(opener, [deeplink], 6000)
  if (res.ok) return { ok: true }
  return {
    ok: false,
    error: res.stderr.trim() || (locale === 'en' ? 'Could not open the Lark app' : '无法拉起本地 Lark 客户端')
  }
}
