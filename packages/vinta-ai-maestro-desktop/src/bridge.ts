/**
 * What the app's window asks of the Rust side (`src-tauri/src/lib.rs`), and a
 * made-up stand-in for a plain browser and the tests.
 *
 * Nothing here carries a token: the window gets project states, attention
 * items (kinds and ids) and the project check. Tokens stay in Rust and in each
 * project's own window.
 */
export type ProjectState = 'closed' | 'starting' | 'ready' | 'failed' | 'served_elsewhere'
export type NotificationDetail = 'full' | 'minimal'
/** Where a project's `ui` runs: started here, started inside WSL, or started elsewhere and reached by a tunnel. */
export type ProjectKind = 'local' | 'wsl' | 'remote'

export interface ProjectView {
  id: string
  name: string
  /** The folder, or a remote project's loopback address (never its token). */
  path: string
  kind: ProjectKind
  lastOpened: number | null
  state: ProjectState
  /** Why it failed or who holds it. maestro's stderr lines, which never carry a token. */
  message: string | null
  version: string | null
  waiting: number
}

export interface AttentionItem {
  key: string
  kind: string
  scope: { runId?: string; nodeId?: string; authoringId?: string }
  since: number
  route: string
  reason: string
}

export interface ProjectWaiting {
  projectId: string
  projectName: string
  items: AttentionItem[]
}

export interface Tool {
  name: string
  found: boolean
}

export interface AppInfo {
  version: string
  env: { source: string; error: string | null; tools: Tool[] } | null
  runtime: string | null
  runtimeError: string | null
  notificationDetail: NotificationDetail
  /** Whether this build updates itself. */
  updates: boolean
  /** Whether "Add WSL project" applies (Windows). */
  wsl: boolean
}

export type CheckStatus = 'pass' | 'warn' | 'fail'

/** `doctor --project --json` (maestro's `ProjectDoctorReport`). */
export interface ProjectReport {
  v: 1
  maestroVersion: string
  checks: { id: string; label: string; status: CheckStatus; remedy?: string }[]
  ok: boolean
  needsSetup: boolean
  stamps: { configSchema: number | null; planExecutionUnit: number | null; skillsVersion: string | null }
}

export interface Bridge {
  appInfo(): Promise<AppInfo>
  listProjects(): Promise<ProjectView[]>
  waiting(): Promise<ProjectWaiting[]>
  /** Asks the OS for a folder. Null when the person cancels. */
  pickFolder(): Promise<string | null>
  addProject(path: string): Promise<string>
  /** Adds a remote project from the address its `ui` printed, and connects. Returns its id. */
  addRemoteProject(address: string, name: string): Promise<string>
  /** Connects a listed remote project again, from the address its `ui` printed this time. */
  connectRemote(id: string, address: string): Promise<void>
  /** The distros installed in WSL. */
  listWslDistros(): Promise<string[]>
  /** Adds a project by its folder inside a distro. Returns its id. */
  addWslProject(distro: string, linuxPath: string): Promise<string>
  /** Opens an open project's page in the person's browser, through a one-time link. */
  openInBrowser(id: string): Promise<void>
  /** What to tell the person before closing this project, or null: a WSL project's live runs. */
  closeWarning(id: string): Promise<string | null>
  removeProject(id: string): Promise<void>
  openProject(id: string): Promise<void>
  closeProject(id: string): Promise<void>
  showProject(id: string, route?: string): Promise<void>
  checkProject(id: string): Promise<ProjectReport>
  setNotificationDetail(detail: NotificationDetail): Promise<void>
  /** The version an update would bring, or null. */
  checkUpdate(): Promise<string | null>
  /** Installs it and restarts the app. */
  installUpdate(): Promise<void>
  /** Calls `onChange` when projects or attention change. Returns the unsubscribe. */
  subscribe(onChange: () => void): () => void
}

interface TauriGlobal {
  __TAURI_INTERNALS__?: unknown
}

export function inTauri(): boolean {
  return (globalThis as TauriGlobal).__TAURI_INTERNALS__ !== undefined
}

export async function tauriBridge(): Promise<Bridge> {
  const [{ invoke }, { listen }, { open }] = await Promise.all([
    import('@tauri-apps/api/core'),
    import('@tauri-apps/api/event'),
    import('@tauri-apps/plugin-dialog'),
  ])
  return {
    appInfo: () => invoke('app_info'),
    listProjects: () => invoke('list_projects'),
    waiting: () => invoke('waiting'),
    pickFolder: async () => {
      const picked = await open({ directory: true, multiple: false, title: 'Add a project' })
      return typeof picked === 'string' ? picked : null
    },
    addProject: (path) => invoke('add_project', { path }),
    addRemoteProject: (address, name) => invoke('add_remote_project', { address, name }),
    connectRemote: (id, address) => invoke('connect_remote', { id, address }),
    listWslDistros: () => invoke('list_wsl_distros'),
    addWslProject: (distro, linuxPath) => invoke('add_wsl_project', { distro, linuxPath }),
    openInBrowser: (id) => invoke('open_in_browser', { id }),
    closeWarning: (id) => invoke('close_warning', { id }),
    removeProject: (id) => invoke('remove_project', { id }),
    openProject: (id) => invoke('open_project', { id }),
    closeProject: (id) => invoke('close_project', { id }),
    showProject: (id, route) => invoke('show_project', { id, route: route ?? null }),
    checkProject: (id) => invoke('check_project', { id }),
    setNotificationDetail: (detail) => invoke('set_notification_detail', { detail }),
    checkUpdate: () => invoke('check_update'),
    installUpdate: () => invoke('install_update'),
    subscribe(onChange) {
      const pending = [listen('projects-changed', onChange), listen('attention-changed', onChange), listen('update-ready', onChange)]
      return () => {
        for (const unlisten of pending) void unlisten.then((stop) => stop())
      }
    },
  }
}

/**
 * The stand-in: two made-up projects, one open with a question waiting. Opening
 * and closing change state the way the app does, so every screen can be reached.
 */
export function fakeBridge(): Bridge {
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of listeners) listener()
  }
  let detail: NotificationDetail = 'full'
  const projects: ProjectView[] = [
    { id: 'p0000000000000001', name: 'storefront', path: '/Users/dev/code/storefront', kind: 'local', lastOpened: 1_764_000_000_000, state: 'ready', message: null, version: '0.11.0', waiting: 1 },
    { id: 'p0000000000000002', name: 'billing-api', path: '/Users/dev/code/billing-api', kind: 'local', lastOpened: null, state: 'closed', message: null, version: null, waiting: 0 },
    { id: 'p0000000000000003', name: 'ledger', path: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\ledger', kind: 'wsl', lastOpened: 1_763_900_000_000, state: 'ready', message: null, version: '0.11.0', waiting: 0 },
  ]
  /** Runs still going, by project: the WSL one has one, so closing it warns. */
  const liveRuns: Record<string, number> = { p0000000000000003: 1 }
  const items: Record<string, AttentionItem[]> = {
    p0000000000000001: [
      { key: 'run|r1|p3|e1', kind: 'question', scope: { runId: 'r1', nodeId: 'p3' }, since: Date.now() - 4 * 60_000, route: '#/runs/r1/nodes/p3', reason: 'waiting for the operator' },
    ],
  }
  const find = (id: string) => {
    const project = projects.find((candidate) => candidate.id === id)
    if (project === undefined) throw new Error('no such project')
    return project
  }
  return {
    appInfo: async () => ({
      version: '0.11.0-alpha001',
      env: {
        source: 'login-shell',
        error: null,
        tools: [
          { name: 'git', found: true },
          { name: 'claude', found: true },
          { name: 'codex', found: false },
          { name: 'opencode', found: false },
          { name: 'gh', found: true },
        ],
      },
      runtime: 'workspace',
      runtimeError: null,
      notificationDetail: detail,
      updates: false,
      wsl: true,
    }),
    listProjects: async () => projects.map((project) => ({ ...project, waiting: items[project.id]?.length ?? 0 })),
    waiting: async () =>
      projects
        .filter((project) => (items[project.id]?.length ?? 0) > 0)
        .map((project) => ({ projectId: project.id, projectName: project.name, items: items[project.id] ?? [] })),
    pickFolder: async () => '/Users/dev/code/checkout-service',
    addProject: async (path) => {
      if (projects.some((project) => project.path === path)) throw new Error('this project is already in the list')
      const id = `p${(projects.length + 1).toString(16).padStart(16, '0')}`
      projects.push({ id, name: path.split('/').pop() ?? path, path, kind: 'local', lastOpened: null, state: 'closed', message: null, version: null, waiting: 0 })
      notify()
      return id
    },
    addRemoteProject: async (address, name) => {
      const url = fakeRemote(address)
      if (projects.some((project) => project.path === url)) throw new Error('already in the list')
      const id = `p${(projects.length + 1).toString(16).padStart(16, '0')}`
      const port = url.split(':').pop() ?? ''
      projects.push({ id, name: name.trim() || `Remote on ${port}`, path: url, kind: 'remote', lastOpened: Date.now(), state: 'ready', message: null, version: null, waiting: 0 })
      notify()
      return id
    },
    connectRemote: async (id, address) => {
      const project = find(id)
      project.path = fakeRemote(address)
      project.state = 'ready'
      notify()
    },
    listWslDistros: async () => ['Ubuntu', 'Debian'],
    addWslProject: async (distro, linuxPath) => {
      if (!linuxPath.startsWith('/')) throw new Error("give the project's folder as a path inside the distro, such as /home/you/project")
      const path = `\\\\wsl.localhost\\${distro}${linuxPath.replaceAll('/', '\\')}`
      if (projects.some((project) => project.path === path)) throw new Error('already in the list')
      const id = `p${(projects.length + 1).toString(16).padStart(16, '0')}`
      projects.push({ id, name: linuxPath.split('/').pop() ?? linuxPath, path, kind: 'wsl', lastOpened: null, state: 'closed', message: null, version: null, waiting: 0 })
      notify()
      return id
    },
    openInBrowser: async (id) => {
      if (find(id).state !== 'ready') throw new Error('the project is not open')
    },
    closeWarning: async (id) => {
      const project = find(id)
      const live = liveRuns[id] ?? 0
      if (project.kind !== 'wsl' || project.state !== 'ready' || live === 0) return null
      return `${live === 1 ? '1 run is' : `${live} runs are`} still going in this project. Once the app stops holding the distro open, WSL may shut it down when it is idle, which stops those runs; maestro picks them back up when you open the project again.`
    },
    removeProject: async (id) => {
      projects.splice(projects.indexOf(find(id)), 1)
      delete items[id]
      notify()
    },
    openProject: async (id) => {
      const project = find(id)
      if (project.kind === 'remote') throw new Error("paste the address maestro's ui printed")
      project.state = 'ready'
      project.version = '0.11.0'
      project.lastOpened = Date.now()
      notify()
    },
    closeProject: async (id) => {
      const project = find(id)
      project.state = 'closed'
      project.version = null
      delete items[id]
      notify()
    },
    showProject: async () => {},
    checkProject: async (id) => {
      if (find(id).kind === 'remote') throw new Error('a remote project is checked on its own machine')
      return {
        v: 1,
        maestroVersion: '0.11.0',
        ok: true,
        needsSetup: false,
        stamps: { configSchema: 1, planExecutionUnit: 1, skillsVersion: '0.11.0' },
        checks: [
          { id: 'git:present', label: 'git found', status: 'pass' },
          { id: 'project:git', label: 'a git repository', status: 'pass' },
          { id: 'project:config', label: '.vinta-ai-workflows.yaml found', status: 'pass' },
          { id: 'compat:config-schema', label: 'config schema 1, which this maestro reads', status: 'pass' },
          { id: 'project:skills', label: 'the foundation skills are installed', status: 'pass' },
          { id: 'compat:plan-execution', label: 'plan-execution unit 1, which this maestro runs', status: 'pass' },
          { id: 'harness:claude-code', label: 'claude found', status: 'pass' },
        ],
      }
    },
    setNotificationDetail: async (next) => {
      detail = next
    },
    checkUpdate: async () => {
      throw new Error('this build does not update itself')
    },
    installUpdate: async () => {
      throw new Error('this build does not update itself')
    },
    subscribe(onChange) {
      listeners.add(onChange)
      return () => listeners.delete(onChange)
    },
  }
}

/** The stand-in's version of the Rust side's check: a loopback address with a token. */
function fakeRemote(address: string): string {
  const url = new URL(address)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('only a loopback address (127.0.0.1 or localhost)')
  if (url.searchParams.get('token') === null) throw new Error('the address carries no token')
  return `${url.protocol}//${url.host}`
}
