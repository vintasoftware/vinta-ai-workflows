# runtime/

Staged by `pnpm run stage` (`scripts/stage-runtime.mjs`) and bundled into the app as a Tauri
resource: a Node 22 binary for the target, and maestro's built `dist/` with its production
`node_modules` (native prebuilds for that Node). Everything here but this file is gitignored.
