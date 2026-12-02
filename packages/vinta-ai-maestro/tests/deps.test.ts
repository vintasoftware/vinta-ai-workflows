/**
 * A worktree reused for a tree with other lockfiles than it installed for.
 * One observed run had its first phase add test packages, and its wave failed
 * on "Cannot find package" in every suite: the integration worktree still had
 * the run base's `node_modules`, and a person had to run `npm ci` there.
 */
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  DependencyRefreshError,
  recordDependencies,
  refreshDependencies,
  type DependencyRefresh,
  type RefreshOptions,
} from '../src/lanes/deps.ts'

let root: string
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

async function commit(files: Readonly<Record<string, string>>, message: string): Promise<void> {
  for (const [file, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), body)
  }
  git('add', '--all')
  git('commit', '-q', '-m', message)
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'vinta-ai-maestro-deps-')))
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'user.name', 'fixture')
  git('config', 'commit.gpgsign', 'false')
  await commit({ 'package.json': '{}', 'package-lock.json': '{"v":1}', 'README.md': 'base' }, 'base')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A refresh whose steps are recorded rather than run: `[command, cwd]`. */
function recorder(extra: Partial<RefreshOptions> = {}) {
  const ran: [string, string][] = []
  const refreshes: DependencyRefresh[] = []
  const refresh = () =>
    refreshDependencies({
      path: root,
      env: {},
      where: 'the integration worktree',
      run: async (cmd, cwd) => {
        ran.push([cmd, cwd])
      },
      onRefresh: (event) => refreshes.push(event),
      ...extra,
    })
  return { ran, refreshes, refresh }
}

describe('dependency refresh', () => {
  it('reinstalls once when a merge changes the lockfile, and not again for the same tree', async () => {
    await recordDependencies(root)
    const { ran, refreshes, refresh } = recorder({ setupCmd: 'make setup' })

    git('checkout', '-q', '-b', 'p1')
    await commit({ 'package-lock.json': '{"v":2,"jsdom":true}' }, 'p1 adds test packages')
    git('checkout', '-q', 'main')
    git('merge', '-q', '--no-ff', '--no-edit', 'p1')

    await refresh()
    await refresh()

    // The frozen install, then the project's own setup, which sees it.
    expect(ran).toEqual([
      ['npm ci', root],
      ['make setup', root],
    ])
    expect(refreshes).toHaveLength(1)
    expect(refreshes[0]).toMatchObject({
      changed: ['package-lock.json'],
      steps: ['npm ci', 'setup_cmd'],
      status: 'ok',
      exitCode: 0,
    })
  })

  it('runs nothing for a merge that leaves the dependency inputs alone', async () => {
    await recordDependencies(root)
    const { ran, refreshes, refresh } = recorder({ setupCmd: 'make setup' })

    git('checkout', '-q', '-b', 'p2')
    await commit({ 'src/p2.ts': 'export {}', 'package.json': '{"scripts":{}}' }, 'p2 code')
    git('checkout', '-q', 'main')
    git('merge', '-q', '--no-ff', '--no-edit', 'p2')

    expect(await refresh()).toBeNull()
    expect(ran).toEqual([])
    expect(refreshes).toEqual([])
  })

  it('takes a worktree with no record as installed for the tree it has', async () => {
    const { ran, refresh } = recorder()
    expect(await refresh()).toBeNull()
    await commit({ 'package-lock.json': '{"v":2}' }, 'moved')
    await refresh()
    expect(ran).toEqual([['npm ci', root]])
  })

  it('installs in the directory whose lockfile changed, with that lockfile’s package manager', async () => {
    await commit({ 'apps/web/pnpm-lock.yaml': 'v1', 'apps/api/uv.lock': 'v1' }, 'members')
    await recordDependencies(root)
    const { ran, refreshes, refresh } = recorder()

    await commit({ 'apps/web/pnpm-lock.yaml': 'v2', 'apps/api/uv.lock': 'v2' }, 'both move')
    await refresh()

    // `uv.lock` has nothing to run without a `setup_cmd`; it is still named.
    expect(ran).toEqual([['pnpm install --frozen-lockfile', join(root, 'apps/web')]])
    expect(refreshes[0]?.changed).toEqual(['apps/api/uv.lock', 'apps/web/pnpm-lock.yaml'])
    expect(refreshes[0]?.steps).toEqual(['pnpm install --frozen-lockfile (apps/web)'])
  })

  it('never installs into a node_modules that is a link to a shared install', async () => {
    await symlink(join(root, 'README.md'), join(root, 'node_modules'))
    await recordDependencies(root)
    const { ran, refresh } = recorder({ setupCmd: 'make setup' })

    await commit({ 'package-lock.json': '{"v":2}' }, 'moved')
    await refresh()

    expect(ran).toEqual([['make setup', root]])
  })

  it('records a change it has nothing to run for, and runs nothing', async () => {
    await commit({ 'uv.lock': 'v1' }, 'python')
    await recordDependencies(root)
    const { ran, refreshes, refresh } = recorder()

    await commit({ 'uv.lock': 'v2' }, 'moved')
    expect(await refresh()).toBeNull()

    expect(ran).toEqual([])
    expect(refreshes).toEqual([])
  })

  it('fails naming the step, and tries again next time', async () => {
    await recordDependencies(root)
    await commit({ 'package-lock.json': '{"v":2}' }, 'moved')
    const refreshes: DependencyRefresh[] = []
    let attempts = 0
    const options: RefreshOptions = {
      path: root,
      env: {},
      where: 'the integration worktree',
      run: async () => {
        attempts += 1
        if (attempts === 1) {
          throw Object.assign(new Error('npm ci failed'), { code: 1, stderr: 'npm ERR! missing: jsdom\n' })
        }
      },
      onRefresh: (event) => refreshes.push(event),
    }

    const failure = await refreshDependencies(options).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DependencyRefreshError)
    expect((failure as Error).message).toContain('npm ci exited 1')
    expect((failure as Error).message).toContain('npm ERR! missing: jsdom')

    // The record did not move, so the retry runs the install again.
    await refreshDependencies(options)
    expect(attempts).toBe(2)
    expect(refreshes.map((event) => event.status)).toEqual(['failed', 'ok'])
  })
})
