// The app runs maestro's own browser clients (packages/vinta-ai-maestro/ui/src/*-client.ts),
// so it speaks the daemon's protocol through the same code and zod schemas as the web page.
// One of the schema modules those clients reach (src/postmortem/postmortem.ts) also reads the
// post-mortem from disk with node:fs and node:path. The clients never call that half, so the
// builtins resolve to an empty module here instead of failing the bundle.
const { getDefaultConfig } = require('expo/metro-config')
const path = require('node:path')

const config = getDefaultConfig(__dirname)
const empty = path.join(__dirname, 'src', 'lib', 'empty-module.js')

const resolveRequest = config.resolver.resolveRequest
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName.startsWith('node:')) return { type: 'sourceFile', filePath: empty }
  return (resolveRequest ?? context.resolveRequest)(context, moduleName, platform)
}

module.exports = config
