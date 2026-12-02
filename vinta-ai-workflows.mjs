#!/usr/bin/env node
// vinta-ai-workflows.mjs — install vinta-ai-workflows builder skills into a
// target project's per-vendor skill directory (Claude Code, Codex, Cursor,
// VS Code + Copilot). Project scope only; skills are namespaced with the
// `vinta-` prefix so they don't collide with the user's own project skills.
//
// Usage (after `npm i -D vinta-ai-workflows`):
//   npx vinta-ai-workflows install   --tool <name> [opts]
//   npx vinta-ai-workflows update    --tool <name> [opts]   # uninstall + install
//   npx vinta-ai-workflows uninstall --tool <name> [opts]
//   npx vinta-ai-workflows list
//
// Or directly: node vinta-ai-workflows.mjs <cmd> [opts]
//
// Tools:
//   claude-code   .claude/skills/
//   codex         .agents/skills/    (official Codex path; walks up to repo root)
//   cursor        .cursor/skills/
//   copilot       .github/skills/
//   agents        .agents/skills/    universal — covers Codex + Cursor + Copilot
//   all           install into every vendor-specific path above
//
// Common options:
//   --target <dir>            Project root to install into. Defaults to $PWD.
//   --skills <a,b,c>          Subset of skills (default: all skills under ./skills).
//   --copy                    Copy files instead of symlinking. Survives repo
//                             deletion but won't pick up upstream skill updates
//                             without re-running `update`. Each copy carries the
//                             schemas its markdown links to.
//   --dry-run, -n             Show planned changes; touch nothing.
//
// The vinta- skills are one-shot bootstrappers — install, run them once via
// the AI tool, then `uninstall` to clean up. Use `update` to refresh the
// installed skills against the latest source (handy when this repo gets
// pulled with new versions and you copied rather than symlinked). See
// README.md for invocation per tool.

import { execFileSync } from 'node:child_process';
import {
  readdirSync, readFileSync, lstatSync, mkdirSync, rmSync, rmdirSync,
  symlinkSync, unlinkSync, cpSync, writeFileSync, existsSync, realpathSync,
} from 'node:fs';
import { join, resolve, dirname, relative, basename, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SKILLS_SRC = resolve(SCRIPT_DIR, 'skills');
const SCHEMAS_SRC = resolve(SCRIPT_DIR, 'schemas');
const PKG_VERSION = JSON.parse(readFileSync(join(SCRIPT_DIR, 'package.json'), 'utf8')).version;
const MARKER = '.installed-by-vinta-ai-workflows';

// ── Vendor target paths ──────────────────────────────────────────────────
//
// Sources (verified 2026-05):
//   Claude Code  — .claude/skills/  (native)
//   Codex        — .agents/skills/  (developers.openai.com/codex/skills,
//                                    walks up to repo root)
//   Cursor       — .cursor/skills/ OR .agents/skills/ (cursor.com/docs/skills)
//   Copilot      — .github/skills/, .claude/skills/, .agents/skills/
//                  (code.visualstudio.com/docs/copilot/customization/agent-skills)
//
// `.agents/skills/` is the universal path — recognized by Codex, Cursor, and
// Copilot. We expose it as the `agents` virtual tool for one-shot installs.

const TOOLS = {
  'claude-code': { project: '.claude/skills', label: 'Claude Code' },
  codex:         { project: '.agents/skills', label: 'OpenAI Codex' },
  cursor:        { project: '.cursor/skills', label: 'Cursor' },
  copilot:       { project: '.github/skills', label: 'VS Code + Copilot' },
  agents:        { project: '.agents/skills', label: 'Universal (Codex + Cursor + Copilot)' },
};

const TOOL_ALIASES = {
  'claude-code': 'claude-code',
  claude: 'claude-code',
  codex: 'codex',
  'openai-codex': 'codex',
  cursor: 'cursor',
  copilot: 'copilot',
  vscode: 'copilot',
  'vscode-copilot': 'copilot',
  'github-copilot': 'copilot',
  agents: 'agents',
  universal: 'agents',
};

const ALL_TOOLS = ['claude-code', 'codex', 'cursor', 'copilot'];

// ── CLI parsing ──────────────────────────────────────────────────────────

function printHelp() {
  console.log(`vinta-ai-workflows skills installer

Commands:
  install     Place skills under <target>/.<vendor>/skills/
  update      Re-install (uninstall + install) so latest source content lands
  uninstall   Remove skills (only artifacts created by this script)
  list        List available skills

Options:
  --tool <name>       claude-code | codex | cursor | copilot | agents | all
  --target <dir>      Project root (default: cwd)
  --skills <a,b,c>    Subset of skills
  --copy              Copy instead of symlink (recommended for shared repos
                      where contributors don't have this clone)
  --dry-run, -n       Plan only
  --help, -h          This help

Tip: --tool agents writes to .agents/skills/, which Codex, Cursor, and Copilot
all recognize. Use it to cover three tools with one install.`);
}

function parseArgs(argv) {
  const opts = {
    cmd: argv[0],
    tool: null,
    target: process.cwd(),
    copy: false,
    skills: null,
    dryRun: false,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const eq = (k) => a === k || a.startsWith(`${k}=`);
    const val = (k) => (a.startsWith(`${k}=`) ? a.slice(k.length + 1) : argv[++i]);
    if (eq('--tool')) opts.tool = val('--tool');
    else if (eq('--target')) opts.target = resolve(val('--target'));
    else if (a === '--copy') opts.copy = true;
    else if (eq('--skills')) {
      opts.skills = val('--skills').split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--dry-run' || a === '-n') opts.dryRun = true;
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
    else { console.error(`unknown arg: ${a}`); process.exit(2); }
  }
  return opts;
}

function resolveTools(tool) {
  if (!tool) { console.error('--tool required (or use "all")'); process.exit(2); }
  if (tool === 'all') return ALL_TOOLS;
  const canonical = TOOL_ALIASES[tool.toLowerCase()];
  if (!canonical) {
    const allowed = Object.keys(TOOL_ALIASES).sort().concat('all').join(', ');
    console.error(`unknown tool "${tool}". Allowed: ${allowed}`);
    process.exit(2);
  }
  return [canonical];
}

// ── Skill discovery ──────────────────────────────────────────────────────

function listSkills() {
  if (!existsSync(SKILLS_SRC)) {
    console.error(`skills source missing: ${SKILLS_SRC}`);
    process.exit(1);
  }
  return readdirSync(SKILLS_SRC, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(SKILLS_SRC, d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort();
}

function resolveSkillSet(requested) {
  const all = listSkills();
  if (!requested?.length) return all;
  const missing = requested.filter((s) => !all.includes(s));
  if (missing.length) {
    console.error(`unknown skills: ${missing.join(', ')}`);
    console.error(`available: ${all.join(', ')}`);
    process.exit(2);
  }
  return requested;
}

function targetDir(tool, target) {
  return resolve(target, TOOLS[tool].project);
}

// ── Install ──────────────────────────────────────────────────────────────

// After bootstrap, `setup-ai-tools.mjs` turns each vendor skills dir into a symlink to
// the project's canonical `ai-tools/skills/`. Writing "into .claude/skills" then writes
// into that canonical dir, which every vendor reads and the team commits. So resolve the
// link: install where the entries really land (several vendors share one real dir), and
// keep them out of commits with `.git/info/exclude`, which is local to this clone.
function resolveBaseDir(tool, target) {
  const baseDir = targetDir(tool, target);
  try {
    if (lstatSync(baseDir).isSymbolicLink()) {
      return { baseDir, realDir: realpathSync(baseDir), linked: true };
    }
  } catch { /* missing: install creates it */ }
  return { baseDir, realDir: baseDir, linked: false };
}

function gitExcludeFor(dir) {
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const top = realpathSync(git('rev-parse', '--show-toplevel'));
    return { top, file: resolve(dir, git('rev-parse', '--git-path', 'info/exclude')) };
  } catch {
    return null;
  }
}

const EXCLUDE_HEADER =
  '# vinta-ai-workflows: bootstrap skills installed through a linked skills dir (local only; `uninstall` removes these lines)';

function excludePattern(top, path) {
  return `/${relative(top, path).split(sep).join('/')}`;
}

function readLines(file) {
  try { return readFileSync(file, 'utf8').split('\n').filter((l, i, all) => l || i < all.length - 1); } catch { return []; }
}

function addExcludes(git, paths) {
  const lines = readLines(git.file);
  const missing = paths.map((p) => excludePattern(git.top, p)).filter((p) => !lines.includes(p));
  if (!missing.length) return;
  if (!lines.includes(EXCLUDE_HEADER)) lines.push(EXCLUDE_HEADER);
  lines.push(...missing);
  mkdirSync(dirname(git.file), { recursive: true });
  writeFileSync(git.file, `${lines.join('\n')}\n`);
}

function removeExcludes(git, paths) {
  const drop = new Set(paths.map((p) => excludePattern(git.top, p)));
  const before = readLines(git.file);
  let lines = before.filter((l) => !drop.has(l));
  if (lines.length === before.length) return;
  const headerAt = lines.indexOf(EXCLUDE_HEADER);
  if (headerAt !== -1 && !lines.slice(headerAt + 1).some((l) => /\/vinta-[^/]+$/.test(l))) {
    lines = lines.filter((l) => l !== EXCLUDE_HEADER);
  }
  writeFileSync(git.file, lines.length ? `${lines.join('\n')}\n` : '');
}

function install(opts) {
  const tools = resolveTools(opts.tool);
  const skills = resolveSkillSet(opts.skills);

  // Dedupe by the directory the entries really land in, so `--tool all` + `agents`
  // overlap (codex and agents both write to .agents/skills/) and vendor dirs linked to
  // the same ai-tools/skills/ install once.
  const seenDirs = new Set();

  for (const tool of tools) {
    const { baseDir, realDir, linked } = resolveBaseDir(tool, opts.target);
    if (seenDirs.has(realDir)) {
      console.log(`[${tool}] ${baseDir} already covered — skipping`);
      continue;
    }
    seenDirs.add(realDir);

    let git = null;
    if (linked) {
      git = gitExcludeFor(realDir);
      console.log(`[${tool}] ${baseDir} links to ${realDir} — installing there`);
      if (git) {
        console.log(`[${tool}] ${opts.dryRun ? "would list" : "listing"} the installed skills in ${git.file} so they stay out of commits`);
      } else {
        console.warn(`[${tool}] not a git checkout: nothing keeps these skills out of ${realDir}; run uninstall when done`);
      }
    }

    if (!opts.dryRun) mkdirSync(realDir, { recursive: true });

    const installed = [];
    for (const skill of skills) {
      const src = join(SKILLS_SRC, skill);
      const dest = join(realDir, skill);

      if (opts.dryRun) {
        console.log(`[${tool}] would ${opts.copy ? 'copy' : 'symlink'} ${skill} → ${dest}`);
        continue;
      }

      let st = null;
      try { st = lstatSync(dest); } catch { /* not present */ }
      // In a linked dir the entry sits among the project's own skills: replace only
      // what this CLI put there.
      if (st && linked && !ownedByInstaller(dest, st)) {
        console.warn(`[${tool}] ${dest} exists and was not installed by vinta-ai-workflows — leaving`);
        continue;
      }
      if (st?.isSymbolicLink() || st?.isFile()) unlinkSync(dest);
      else if (st?.isDirectory()) rmSync(dest, { recursive: true, force: true });

      if (opts.copy) {
        cpSync(src, dest, { recursive: true });
        bundleSchemas(src, dest);
        writeFileSync(
          join(dest, MARKER),
          `Installed by vinta-ai-workflows (vinta-ai-workflows.mjs)\nsource: ${src}\nversion: ${PKG_VERSION}\n`,
        );
      } else {
        // Relative to where the link really lives: a target reached through a symlinked
        // path (macOS /var → /private/var) would otherwise get a link one level off.
        const rel = relative(realpathSync(realDir), realpathSync(src));
        symlinkSync(rel, dest, 'dir');
      }
      installed.push(dest);
      console.log(`[${tool}] installed ${skill} → ${dest}`);
    }
    if (git && installed.length) addExcludes(git, installed);
  }
}

// A copy has no package around it, so the skill's `](../../schemas/…)` links would
// dangle. Copy each schema a markdown file links to into `<dest>/schemas/` and point the
// link there.
function bundleSchemas(src, dest) {
  const linked = new Set();
  for (const file of markdownFiles(dest)) {
    const from = dirname(join(src, relative(dest, file)));
    const text = readFileSync(file, 'utf8');
    const next = text.replace(/\]\(([^)\s#]+)(#[^)\s]*)?\)/g, (whole, target, anchor = '') => {
      const abs = resolve(from, target);
      if (!abs.startsWith(SCHEMAS_SRC + sep) || !existsSync(abs)) return whole;
      const name = relative(SCHEMAS_SRC, abs);
      linked.add(name);
      return `](${relative(dirname(file), join(dest, 'schemas', name)).split(sep).join('/')}${anchor})`;
    });
    if (next !== text) writeFileSync(file, next);
  }
  for (const name of linked) {
    mkdirSync(dirname(join(dest, 'schemas', name)), { recursive: true });
    cpSync(join(SCHEMAS_SRC, name), join(dest, 'schemas', name));
  }
}

function markdownFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return markdownFiles(p);
    return e.isFile() && e.name.endsWith('.md') ? [p] : [];
  });
}

function ownedByInstaller(dest, st) {
  if (st.isSymbolicLink()) return isInstallerLink(dest);
  return st.isDirectory() && existsSync(join(dest, MARKER));
}

// A link this CLI made points at `<package>/skills/<same name>`: this copy of the package,
// or another one (an earlier `npx` run resolves to a different cache dir). A dangling link
// counts too, since its package is gone.
function isInstallerLink(dest) {
  let real;
  try { real = realpathSync(dest); } catch { return true; }
  if (real.startsWith(SKILLS_SRC)) return true;
  return basename(real) === basename(dest) && existsSync(join(dirname(dirname(real)), 'vinta-ai-workflows.mjs'));
}

// ── Uninstall ────────────────────────────────────────────────────────────
//
// Safety: removes only
//   - symlinks whose realpath is inside SKILLS_SRC (or dangling)
//   - directories containing the MARKER file
// User-authored or hand-edited entries are left alone.

function uninstall(opts) {
  const tools = resolveTools(opts.tool);
  const skills = resolveSkillSet(opts.skills);

  const seenDirs = new Set();

  for (const tool of tools) {
    const { baseDir, realDir, linked } = resolveBaseDir(tool, opts.target);
    if (seenDirs.has(realDir)) continue;
    seenDirs.add(realDir);

    if (!existsSync(realDir)) {
      console.log(`[${tool}] ${baseDir} not present — nothing to do`);
      continue;
    }

    for (const skill of skills) {
      const dest = join(realDir, skill);
      let st;
      try { st = lstatSync(dest); } catch { continue; }

      if (st.isSymbolicLink()) {
        if (isInstallerLink(dest)) {
          if (opts.dryRun) console.log(`[${tool}] would remove symlink ${dest}`);
          else { unlinkSync(dest); console.log(`[${tool}] uninstalled ${skill}`); }
        } else {
          console.warn(`[${tool}] ${dest} symlinks outside skills source — leaving`);
        }
      } else if (st.isDirectory()) {
        if (existsSync(join(dest, MARKER))) {
          if (opts.dryRun) console.log(`[${tool}] would remove ${dest}`);
          else { rmSync(dest, { recursive: true, force: true }); console.log(`[${tool}] uninstalled ${skill}`); }
        } else {
          console.warn(`[${tool}] ${dest} lacks marker (hand-installed?) — leaving`);
        }
      } else {
        console.warn(`[${tool}] ${dest} unexpected entry type — leaving`);
      }
    }

    if (linked) {
      // The canonical skills dir stays, even when empty. Drop the exclude lines of
      // entries that are gone now.
      const git = gitExcludeFor(realDir);
      const gone = skills.map((s) => join(realDir, s)).filter((p) => {
        try { lstatSync(p); return false; } catch { return true; }
      });
      if (git && !opts.dryRun) removeExcludes(git, gone);
      continue;
    }

    try {
      const remaining = readdirSync(baseDir);
      if (remaining.length === 0) {
        if (opts.dryRun) console.log(`[${tool}] would remove empty ${baseDir}`);
        else { rmdirSync(baseDir); console.log(`[${tool}] removed empty ${baseDir}`); }
      }
    } catch { /* ignore */ }
  }
}

// ── Update (uninstall then install) ──────────────────────────────────────

function update(opts) {
  console.log('# update — phase 1: uninstall existing');
  uninstall(opts);
  console.log('# update — phase 2: install latest');
  install(opts);
}

// ── List ─────────────────────────────────────────────────────────────────

function list() {
  const skills = listSkills();
  console.log(`Skills available in ${SKILLS_SRC}:`);
  for (const s of skills) console.log(`  ${s}`);
}

// ── Main ─────────────────────────────────────────────────────────────────

const opts = parseArgs(process.argv.slice(2));
switch (opts.cmd) {
  case 'install':   install(opts); break;
  case 'update':    update(opts); break;
  case 'uninstall': uninstall(opts); break;
  case 'list':      list(); break;
  case undefined:
  case '--help':
  case '-h':        printHelp(); break;
  default:
    console.error(`unknown command: ${opts.cmd}`);
    printHelp();
    process.exit(2);
}
