/**
 * `serveDev` (§22.3) against a stand-in `prototype-lab` in the project's
 * `node_modules/.bin`: what it is started with, and that a server listening on
 * the network is stopped rather than handed to the tab.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { serveDev } from '../src/authoring/prototype-server.ts'
import { fakeCliFromSource, renderPosixLauncher } from './support/fake-cli.ts'

const temps: string[] = []
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

/** A project whose `prototype-lab dev` prints Vite's two address lines and its own argv, then stays up. */
function project(): string {
  const repo = mkdtempSync(join(tmpdir(), 'maestro-proto-server-'))
  temps.push(repo)
  writeFileSync(join(repo, 'package.json'), '{"name":"app","private":true}')
  const bin = join(repo, 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true })
  fakeCliFromSource(
    bin,
    'prototype-lab',
    [
      "const port = process.argv[process.argv.indexOf('--port') + 1]",
      "console.log(`  ➜  Local:   http://localhost:${port}/`)",
      "console.log(process.env.FAKE_EXPOSED === '1' ? `  ➜  Network: http://192.168.0.2:${port}/` : '  ➜  Network: use --host to expose')",
      "console.log(`argv ${JSON.stringify(process.argv.slice(2))}`)",
      "if (process.env.FAKE_TICK === '1') setInterval(() => console.log('tick'), 20)",
      'setTimeout(() => {}, 60_000)',
    ].join('\n'),
  )
  // npm installs a bare `prototype-lab` beside the `.cmd` on Windows, and `npx` looks for
  // that name to decide the bin is local; without it, `npx --no` asks the registry instead.
  if (process.platform === 'win32')
    writeFileSync(join(bin, 'prototype-lab'), renderPosixLauncher(join(bin, 'prototype-lab.mjs')))
  return repo
}

describe('serveDev', () => {
  it('starts prototype-lab on loopback, without the --host switch that adds the network', async () => {
    const repo = project()
    const logFile = join(repo, 'server.log')
    const handle = await serveDev({ repoDir: repo, port: 6123, env: {}, logFile })
    expect(handle?.url).toBe('http://localhost:6123')
    await handle?.stop()
    const log = readFileSync(logFile, 'utf8')
    expect(log).toContain('argv ["dev","--port","6123"]')
    expect(log).not.toContain('--host"')
  })

  it('stops a server the project put on the network, and says why in its log', async () => {
    const repo = project()
    const logFile = join(repo, 'server.log')
    const handle = await serveDev({ repoDir: repo, port: 6124, env: { FAKE_EXPOSED: '1' }, logFile })
    expect(handle).toBeNull()
    expect(readFileSync(logFile, 'utf8')).toContain('it listened on the network')
  })

  it('keeps running when its log directory is removed under it', async () => {
    const repo = project()
    const logs = mkdtempSync(join(tmpdir(), 'maestro-proto-logs-'))
    temps.push(logs)
    const handle = await serveDev({ repoDir: repo, port: 6125, env: { FAKE_TICK: '1' }, logFile: join(logs, 'server.log') })
    expect(handle?.url).toBe('http://localhost:6125')
    rmSync(logs, { recursive: true, force: true })
    // A throwing append would surface as Vitest's unhandled error and fail the run.
    await new Promise((wait) => setTimeout(wait, 200))
    await handle?.stop()
  })
})
