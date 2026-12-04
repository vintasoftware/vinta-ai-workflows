#!/usr/bin/env node
/**
 * Builds the package's entry into `dist/`: `tsc` for the code and
 * declarations, then `tab.css`, which `tsc` does not copy and `index.ts`
 * imports. Fails if the entry would not resolve.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')

const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' })
if (result.error !== undefined) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)

copyFileSync(join(root, 'src', 'tab.css'), join(root, 'dist', 'tab.css'))

for (const file of ['index.js', 'index.d.ts', 'tab.css']) {
  if (!existsSync(join(root, 'dist', file))) throw new Error(`dist/${file} is missing: the package's entry would not resolve`)
}
process.stdout.write('built dist/\n')
