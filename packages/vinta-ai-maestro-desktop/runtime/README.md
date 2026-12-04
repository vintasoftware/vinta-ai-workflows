# runtime/

Staged by `pnpm run stage` (`scripts/stage-runtime.mjs`) and bundled into the app as a Tauri
resource: a Node 22 binary for the target, maestro's built `dist/` with its production
`node_modules` (native prebuilds for that Node), and `vinta-ai-workflows/`, the skills installer a
project's page runs to install the bootstrap skills. Everything here but this file is gitignored.
