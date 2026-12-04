#!/usr/bin/env node
// Renders the plan-execution unit (implement-plan, implement-phase, review-phase,
// integrate-phase, amend-plan) from plan-execution/shell + partials into a target
// project's skills directory, and checks rendered skills. Dependency-free; Node >= 18.
//
// The agent decides every project value; this script does the mechanics the same way
// every time: include expansion, the commit-strategy blocks and single-line values,
// substitution, the no-linter rewrites, and the checks that nothing is left over.
//
//   list   --commit-strategy <s>                         placeholders the values file must set
//   render --commit-strategy <s> --values <f> --out <d>  [--pr-creation <p>] [--dry-run] [--overwrite]
//   check  --out <d>                                     [--fix-links] leftovers, names, unit, links,
//                                                        Codex policy files
//
// <s> is policies.commit_strategy: stacked-branches | modular-commits | ask.
// <p> is policies.pr_creation: agents-create | branches-only. Under branches-only no agent runs
// open-pr.sh, so the review-canvas paragraph that follows it is dropped.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const UNIT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'plan-execution');
const STRATEGIES = { 'stacked-branches': 'stacked', 'modular-commits': 'modular' };
const SHELLS = ['implement-plan', 'implement-phase', 'review-phase', 'integrate-phase', 'amend-plan'];
const STRATEGY_BLOCKS = {
  BRANCH_NAMING_BLOCK: 'BRANCH_NAMING',
  PER_PHASE_COMMIT_BLOCK: 'PER_PHASE_COMMIT',
  PR_OPEN_TIMING_BLOCK: 'PR_OPEN_TIMING',
  COMMIT_STRATEGY_CHECKLIST_BLOCK: 'CHECKLIST',
};
// Placeholders that differ inside each integrate-phase variant under `ask`.
const VARIANT_KEYS = [
  'BRANCH_NAMING_BLOCK',
  'PR_OPEN_TIMING_BLOCK',
  'BRANCH_PUSH_HEADING',
  'PRS_CONTEXT_FILE_PATH',
  'INTEGRATE_PHASE_NAME',
];
const PR_CREATION = ['agents-create', 'branches-only'];
// Skills an integration's own CLI installs (vinta-install-ai-tools-setup step 7b). Their links sit
// behind a runtime `integrations.*` gate, so they stay even before the tool is installed.
const INTEGRATION_SKILLS = ['pr-review-canvas', 'build-prototype', 'build-guided-tour'];
// Codex reads a skill's invocation policy from agents/openai.yaml, not from its frontmatter.
// Every workflow skill (`disable-model-invocation: true`) needs this file beside it.
const CODEX_POLICY = 'policy:\n  allow_implicit_invocation: false\n';
const CODEX_POLICY_FILE = join('agents', 'openai.yaml');
const CANVAS_PARAGRAPH = /^\s*\{If integrations\.pr-review-canvas = enabled\b/;
const SKILL_LINK = /\[([^\]]+)\]\(\.\.\/([a-z0-9-]+)\/SKILL\.md(?:#[^)\s]*)?\)/g;
const PLACEHOLDER = /\{\{([A-Z0-9_]+)\}\}/g;
// The plan-execution unit's contract version. Bump it when a change to the unit needs a matching
// maestro (a new journal hook, a renamed command): maestro's `doctor --project` reads the stamp
// below from the rendered skills and refuses a project rendered against a unit it does not speak.
const PLAN_EXECUTION_UNIT = 1;
const STAMP = `<!-- vinta-ai-workflows plan-execution-unit: ${PLAN_EXECUTION_UNIT} -->`;

// The stamp goes right after the frontmatter, where a renderer shows nothing.
function stamp(text) {
  const end = text.startsWith('---\n') ? text.indexOf('\n---\n', 4) : -1;
  if (end === -1) return `${STAMP}\n${text}`;
  const after = end + '\n---\n'.length;
  return `${text.slice(0, after)}${STAMP}\n${text.slice(after)}`;
}
const INCLUDE = /^<!-- include: partials\/([^#\s]+\.md)(?:#([A-Z0-9_]+))? -->$/;

// The documented no-linter rewrites (vinta-derive-skills, "No linter"). `null` drops the line.
const NO_LINT_LINES = [
  [/^- Lint: `\{\{LINT_CMD\}\}`\.(.*)$/, (m) => `- Lint: none configured (\`commands.lint\` is unset); skip every lint step.${m[1]}`],
  [/^(\s*)a\. `\{\{LINT_CMD\}\}` until clean\.$/, (m) => `${m[1]}a. No lint step: the project has no linter.`],
  [/^- Lint: `\{\{LINT_CMD\}\}`, over every file the plan changed\.$/, () => null],
];

class UsageError extends Error {}

function readUnit(rel) {
  return readFileSync(join(UNIT_DIR, rel), 'utf8');
}

function block(rel, name) {
  const text = readUnit(rel);
  const begin = `<!-- block-begin: ${name} -->\n`;
  const start = text.indexOf(begin);
  const end = text.indexOf(`<!-- block-end: ${name} -->`, start);
  if (start === -1 || end === -1) throw new Error(`block ${name} not found in ${rel}`);
  return text.slice(start + begin.length, end).replace(/\n$/, '');
}

function expandIncludes(text, seen = []) {
  return text
    .split('\n')
    .map((line) => {
      const m = INCLUDE.exec(line);
      if (!m) return line;
      const [, file, name] = m;
      const key = `${file}#${name ?? ''}`;
      if (seen.includes(key)) throw new Error(`include cycle: ${[...seen, key].join(' -> ')}`);
      const body = name
        ? block(`partials/${file}`, name)
        : readUnit(`partials/${file}`).replace(/^<!-- Partial:[\s\S]*?-->\n+/, '');
      return expandIncludes(body, [...seen, key]);
    })
    .join('\n');
}

function strategyValues(short) {
  const rel = `partials/commit-strategy/${short}.md`;
  const values = {};
  for (const [key, name] of Object.entries(STRATEGY_BLOCKS)) values[key] = expandIncludes(block(rel, name));
  const footer = /<!-- Single-line values[^\n]*\n([\s\S]*?)-->/.exec(readUnit(rel));
  if (!footer) throw new Error(`single-line values not found in ${rel}`);
  for (const line of footer[1].split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s+= (.*?)\s*$/.exec(line);
    if (m) values[m[1]] = m[2].startsWith('(empty') ? '' : m[2];
  }
  return values;
}

function gated(modular, stacked) {
  return [
    'If `run_options.commit_strategy_resolved = "modular-commits"`:',
    '',
    modular,
    '',
    'Else (`stacked-branches`):',
    '',
    stacked,
  ].join('\n');
}

// Values the script binds itself, per output skill. The values file overrides any of them,
// except a variant's own keys under `ask`, which must bake in that variant's strategy.
function plan(strategy) {
  if (strategy === 'ask') {
    const stacked = strategyValues('stacked');
    const modular = strategyValues('modular');
    const shared = {
      PER_PHASE_COMMIT_BLOCK: gated(modular.PER_PHASE_COMMIT_BLOCK, stacked.PER_PHASE_COMMIT_BLOCK),
      COMMIT_STRATEGY_CHECKLIST_BLOCK: gated(
        modular.COMMIT_STRATEGY_CHECKLIST_BLOCK,
        stacked.COMMIT_STRATEGY_CHECKLIST_BLOCK,
      ),
    };
    const variant = (short, values) => ({
      skill: `integrate-phase-${short}`,
      shell: 'integrate-phase',
      auto: shared,
      forced: Object.fromEntries(
        VARIANT_KEYS.map((k) => [k, k === 'INTEGRATE_PHASE_NAME' ? `integrate-phase-${short}` : values[k]]),
      ),
    });
    return [
      ...SHELLS.filter((s) => s !== 'integrate-phase').map((s) => ({ skill: s, shell: s, auto: shared, forced: {} })),
      variant('stacked', stacked),
      variant('modular', modular),
    ];
  }
  const short = STRATEGIES[strategy];
  if (!short) throw new UsageError(`unknown --commit-strategy ${strategy}`);
  const auto = {
    ...strategyValues(short),
    COMMIT_STRATEGY_STEP0_QUESTION: '',
    COMMIT_STRATEGY_STEP0_TRAILER: '',
    COMMIT_STRATEGY_CONFIRM_NOTE: '',
    INTEGRATE_PHASE_NAME: 'integrate-phase',
    INTEGRATE_PHASE_DISPATCH: '[integrate-phase](../integrate-phase/SKILL.md)',
    INTEGRATE_PHASE_LINK: '../integrate-phase/SKILL.md',
    ...(short === 'stacked' ? { COMMIT_STRATEGY_REFUSAL_BLOCK: '' } : {}),
  };
  return SHELLS.map((s) => ({ skill: s, shell: s, auto, forced: {} }));
}

function substitute(text, values) {
  let lines = text.split('\n');
  if (values.LINT_CMD === null) {
    lines = lines.flatMap((line) => {
      for (const [re, to] of NO_LINT_LINES) {
        const m = re.exec(line);
        if (m) return to(m) ?? [];
      }
      return [line];
    });
  }
  for (let pass = 0; pass < 10; pass++) {
    let changed = false;
    lines = lines.flatMap((line) => {
      const alone = /^\s*\{\{([A-Z0-9_]+)\}\}\s*$/.exec(line);
      if (alone && values[alone[1]] === '') {
        changed = true;
        return [];
      }
      const next = line.replace(PLACEHOLDER, (whole, name) =>
        typeof values[name] === 'string' ? values[name] : whole,
      );
      if (next === line) return [line];
      changed = true;
      return next.split('\n');
    });
    if (!changed) break;
  }
  return lines.join('\n');
}

function leftovers(text) {
  const problems = [];
  const names = new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]));
  if (names.size) problems.push(`unsubstituted: ${[...names].map((n) => `{{${n}}}`).join(', ')}`);
  for (const marker of ['<!-- include:', '<!-- block-begin', '<!-- block-end', '<!-- Partial:']) {
    if (text.includes(marker)) problems.push(`leftover marker: ${marker}`);
  }
  return problems;
}

// Drops the review-canvas paragraph and the blank line after it.
function dropCanvas(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!CANVAS_PARAGRAPH.test(lines[i])) {
      out.push(lines[i]);
      continue;
    }
    if (lines[i + 1]?.trim() === '') i++;
  }
  return out.join('\n');
}

function renderAll(strategy, values, prCreation) {
  const outputs = [];
  const missing = new Map();
  for (const { skill, shell, auto, forced } of plan(strategy)) {
    const merged = { ...auto, ...values, ...forced };
    let text = substitute(expandIncludes(readUnit(`shell/${shell}-template.md`)), merged);
    if (prCreation === 'branches-only') text = dropCanvas(text);
    for (const m of text.matchAll(PLACEHOLDER)) {
      if (!missing.has(m[1])) missing.set(m[1], new Set());
      missing.get(m[1]).add(skill);
    }
    outputs.push({ skill, text: text.endsWith('\n') ? text : `${text}\n` });
  }
  return { outputs, missing };
}

function usedPlaceholders(strategy) {
  const used = new Set();
  for (const { shell } of plan(strategy)) {
    for (const m of expandIncludes(readUnit(`shell/${shell}-template.md`)).matchAll(PLACEHOLDER)) used.add(m[1]);
  }
  for (const short of Object.values(STRATEGIES)) {
    for (const v of Object.values(strategyValues(short))) for (const m of v.matchAll(PLACEHOLDER)) used.add(m[1]);
  }
  return used;
}

function frontmatterName(text) {
  return /^---\n[\s\S]*?^name:\s*(.+?)\s*$[\s\S]*?^---$/m.exec(text)?.[1];
}

function isIntegrationLink(target) {
  return INTEGRATION_SKILLS.some((skill) => target === `../${skill}/SKILL.md`);
}

function deadLinks(file, text) {
  const dead = [];
  let fenced = false;
  text.split('\n').forEach((line, i) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) return;
    for (const m of line.replace(/`[^`]*`/g, '').matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1].split('#')[0];
      if (!target || /^[a-z]+:/.test(target) || isIntegrationLink(target)) continue;
      if (!existsSync(resolve(dirname(file), target))) dead.push(`${file}:${i + 1} ${m[1]}`);
    }
  });
  return dead;
}

// The documented rewrite (vinta-derive-skills, Verification item 9) of a link to a skill the
// project doesn't ship: the skill's name in backticks, or a section's name in bold.
function fixSkillLinks(out, text) {
  let fenced = false;
  let fixed = 0;
  const lines = text.split('\n').map((line) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (fenced) return line;
    return line.replace(SKILL_LINK, (whole, label, skill) => {
      if (INTEGRATION_SKILLS.includes(skill) || existsSync(join(out, skill, 'SKILL.md'))) return whole;
      fixed++;
      const bare = label.replace(/`/g, '');
      return bare === skill ? `\`${skill}\`` : `**${bare}**`;
    });
  });
  return { text: lines.join('\n'), fixed };
}

function check(out, fixLinks) {
  const problems = [];
  if (!existsSync(out)) throw new UsageError(`${out} does not exist`);
  const skills = readdirSync(out).filter((d) => existsSync(join(out, d, 'SKILL.md')));
  for (const dir of skills) {
    const file = join(out, dir, 'SKILL.md');
    let text = readFileSync(file, 'utf8');
    if (fixLinks) {
      const result = fixSkillLinks(out, text);
      if (result.fixed) {
        writeFileSync(file, result.text);
        process.stdout.write(`${file}: rewrote ${result.fixed} link(s) to skills this project doesn't ship\n`);
        text = result.text;
      }
    }
    const name = frontmatterName(text);
    if (name !== dir) problems.push(`${file}: frontmatter name is ${name ?? 'missing'}, expected ${dir}`);
    for (const p of leftovers(text)) problems.push(`${file}: ${p}`);
    problems.push(...deadLinks(file, text));
    if (!INTEGRATION_SKILLS.includes(dir) && /^disable-model-invocation:\s*true\s*$/m.test(text)) {
      const policy = join(out, dir, CODEX_POLICY_FILE);
      if (!existsSync(policy) || !/^\s*allow_implicit_invocation:\s*false\s*$/m.test(readFileSync(policy, 'utf8'))) {
        problems.push(`${policy}: missing or allows implicit invocation (workflow skill)`);
      }
    }
  }
  const integrate = skills.includes('integrate-phase')
    ? []
    : ['integrate-phase-stacked', 'integrate-phase-modular'];
  for (const skill of [...SHELLS.filter((s) => s !== 'integrate-phase'), ...integrate]) {
    if (!skills.includes(skill)) problems.push(`${join(out, skill, 'SKILL.md')}: missing (plan-execution unit)`);
  }
  return problems;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (['--dry-run', '--overwrite', '--fix-links'].includes(arg)) opts[arg.slice(2)] = true;
    else if (['--commit-strategy', '--values', '--out', '--pr-creation'].includes(arg) && rest[i + 1] !== undefined) {
      opts[arg.slice(2)] = rest[++i];
    } else throw new UsageError(`unknown argument ${arg}`);
  }
  return opts;
}

function readValues(path) {
  let values;
  try {
    values = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new UsageError(`cannot read --values ${path}: ${err.message}`);
  }
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new UsageError('--values must be a JSON object of placeholder name to string');
  }
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string') continue;
    if (key === 'LINT_CMD' && value === null) continue;
    throw new UsageError(`--values ${key} must be a string${key === 'LINT_CMD' ? ' or null (no linter)' : ''}`);
  }
  return values;
}

function main(argv) {
  const opts = parseArgs(argv);
  const say = (line) => process.stdout.write(`${line}\n`);

  if (opts.command === 'list') {
    if (!opts['commit-strategy']) throw new UsageError('list needs --commit-strategy');
    const { missing } = renderAll(opts['commit-strategy'], {});
    for (const [name, skills] of [...missing].sort(([a], [b]) => a.localeCompare(b))) {
      say(`${name}\t${[...skills].join(', ')}`);
    }
    return 0;
  }

  if (opts.command === 'render') {
    for (const flag of ['commit-strategy', 'values', 'out']) {
      if (!opts[flag]) throw new UsageError(`render needs --${flag}`);
    }
    const prCreation = opts['pr-creation'];
    if (prCreation !== undefined && !PR_CREATION.includes(prCreation)) {
      throw new UsageError(`unknown --pr-creation ${prCreation}; use ${PR_CREATION.join(' or ')}`);
    }
    const values = readValues(opts.values);
    const { outputs, missing } = renderAll(opts['commit-strategy'], values, prCreation);
    const problems = [];
    for (const [name, skills] of missing) problems.push(`no value for {{${name}}} (${[...skills].join(', ')})`);
    if (values.LINT_CMD === null) {
      for (const { skill, text } of outputs) {
        if (text.includes('{{LINT_CMD}}')) problems.push(`${skill}: a {{LINT_CMD}} line has no no-linter rewrite`);
      }
    }
    for (const { skill, text } of outputs) {
      for (const p of leftovers(text)) if (!p.startsWith('unsubstituted')) problems.push(`${skill}: ${p}`);
      const name = frontmatterName(text);
      if (name !== skill) problems.push(`${skill}: frontmatter name renders as ${name ?? 'nothing'}`);
    }
    const used = usedPlaceholders(opts['commit-strategy']);
    for (const key of Object.keys(values)) {
      if (!used.has(key)) process.stderr.write(`warning: --values sets ${key}, which no template uses\n`);
    }
    if (!opts.overwrite) {
      for (const { skill } of outputs) {
        const file = join(opts.out, skill, 'SKILL.md');
        if (existsSync(file)) problems.push(`${file} exists; read and reconcile it, then pass --overwrite`);
      }
    }
    if (problems.length) {
      for (const p of problems) process.stderr.write(`${p}\n`);
      process.stderr.write('Nothing written.\n');
      return 1;
    }
    for (const { skill, text } of outputs) {
      const file = join(opts.out, skill, 'SKILL.md');
      const policy = join(opts.out, skill, CODEX_POLICY_FILE);
      if (opts['dry-run']) {
        say(`would write ${file} (${text.split('\n').length} lines) and ${policy}`);
        continue;
      }
      mkdirSync(dirname(policy), { recursive: true });
      writeFileSync(file, stamp(text));
      writeFileSync(policy, CODEX_POLICY);
      say(`wrote ${file} and ${policy}`);
    }
    return 0;
  }

  if (opts.command === 'check') {
    if (!opts.out) throw new UsageError('check needs --out');
    const problems = check(opts.out, opts['fix-links']);
    for (const p of problems) say(p);
    return problems.length ? 1 : 0;
  }

  throw new UsageError(`unknown command ${opts.command ?? '(none)'}; use list, render or check`);
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`${err instanceof UsageError ? 'usage' : 'error'}: ${err.message}\n`);
  process.exitCode = 2;
}
