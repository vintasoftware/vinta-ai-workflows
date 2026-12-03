import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(REPO_ROOT, 'skills/vinta-derive-skills/resources/render-plan-execution.mjs');

const run = (...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const needed = (strategy) =>
  run('list', '--commit-strategy', strategy)
    .out.split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t')[0]);

// Every value the agent would supply, as a recognisable token, so the test can see where each landed.
function project(strategy, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vaw-render-'));
  const values = Object.fromEntries(needed(strategy).map((name) => [name, `v-${name}`]));
  Object.assign(values, overrides);
  writeFileSync(join(dir, 'values.json'), JSON.stringify(values));
  return { dir, values: join(dir, 'values.json'), out: join(dir, 'skills') };
}

const read = (out, skill) => readFileSync(join(out, skill, 'SKILL.md'), 'utf8');

for (const [strategy, integrate] of [
  ['stacked-branches', ['integrate-phase']],
  ['modular-commits', ['integrate-phase']],
  ['ask', ['integrate-phase-stacked', 'integrate-phase-modular']],
]) {
  test(`${strategy}: renders the whole unit with nothing left over`, () => {
    const p = project(strategy);
    try {
      const r = run('render', '--commit-strategy', strategy, '--values', p.values, '--out', p.out);
      assert.equal(r.code, 0, r.err);
      for (const skill of ['implement-plan', 'implement-phase', 'review-phase', 'amend-plan', ...integrate]) {
        const text = read(p.out, skill);
        assert.match(text, new RegExp(`^---\\nname: ${skill}\\n`));
        assert.doesNotMatch(text, /\{\{|<!-- include|<!-- block-|<RESOLVED>/);
        // The contract stamp maestro's `doctor --project` reads, right after the frontmatter.
        assert.match(text, /\n---\n<!-- vinta-ai-workflows plan-execution-unit: \d+ -->\n/);
      }
      assert.equal(existsSync(join(p.out, 'integrate-phase')), integrate.includes('integrate-phase'));
    } finally {
      rmSync(p.dir, { recursive: true, force: true });
    }
  });
}

test('binds the commit-strategy blocks from the matching partial', () => {
  const p = project('modular-commits');
  try {
    assert.equal(run('render', '--commit-strategy', 'modular-commits', '--values', p.values, '--out', p.out).code, 0);
    const integrate = read(p.out, 'integrate-phase');
    assert.match(integrate, /## Push to plan branch/);
    assert.match(integrate, /PR opens once/);
    assert.match(read(p.out, 'implement-phase'), /v-MODULAR_COMMIT_MESSAGE_FORMAT_BLOCK/);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('ask: each integrate variant bakes in its own strategy, implement-phase gates both', () => {
  const p = project('ask');
  try {
    assert.equal(run('render', '--commit-strategy', 'ask', '--values', p.values, '--out', p.out).code, 0);
    assert.match(read(p.out, 'integrate-phase-stacked'), /## Push stacked branch/);
    assert.doesNotMatch(read(p.out, 'integrate-phase-stacked'), /PR opens once/);
    assert.match(read(p.out, 'integrate-phase-modular'), /## Push to plan branch/);
    const phase = read(p.out, 'implement-phase');
    assert.match(phase, /If `run_options.commit_strategy_resolved = "modular-commits"`:/);
    assert.match(phase, /Else \(`stacked-branches`\):/);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('an empty value alone on its line takes the line with it', () => {
  const p = project('stacked-branches', { E2E_BLOCK: '', STACK_SPECIFIC_DEPLOY_BLOCK: '' });
  try {
    assert.equal(run('render', '--commit-strategy', 'stacked-branches', '--values', p.values, '--out', p.out).code, 0);
    const text = read(p.out, 'implement-plan');
    assert.match(text, /`v-TEST_CMD`/);
    assert.doesNotMatch(text, /`v-TEST_CMD`[^\n]*\n\n\n/);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('LINT_CMD null applies the no-linter rewrites', () => {
  const p = project('stacked-branches', { LINT_CMD: null });
  try {
    const r = run('render', '--commit-strategy', 'stacked-branches', '--values', p.values, '--out', p.out);
    assert.equal(r.code, 0, r.err);
    const plan = read(p.out, 'implement-plan');
    assert.match(plan, /- Lint: none configured \(`commands.lint` is unset\); skip every lint step\.v-FORMAT_NOTE/);
    assert.doesNotMatch(plan, /over every file the plan changed/);
    assert.match(read(p.out, 'implement-phase'), /a\. No lint step: the project has no linter\./);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('a missing value writes nothing and names the placeholder', () => {
  const p = project('stacked-branches');
  try {
    const values = JSON.parse(readFileSync(p.values, 'utf8'));
    delete values.TEST_CMD;
    writeFileSync(p.values, JSON.stringify(values));
    const r = run('render', '--commit-strategy', 'stacked-branches', '--values', p.values, '--out', p.out);
    assert.equal(r.code, 1);
    assert.match(r.err, /no value for \{\{TEST_CMD\}\}/);
    assert.equal(existsSync(p.out), false);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('refuses to overwrite a rendered skill without --overwrite; --dry-run writes nothing', () => {
  const p = project('stacked-branches');
  try {
    const args = ['render', '--commit-strategy', 'stacked-branches', '--values', p.values, '--out', p.out];
    const dry = run(...args, '--dry-run');
    assert.equal(dry.code, 0, dry.err);
    assert.equal(existsSync(p.out), false);
    assert.equal(run(...args).code, 0);
    const again = run(...args);
    assert.equal(again.code, 1);
    assert.match(again.err, /exists; read and reconcile it/);
    assert.equal(run(...args, '--overwrite').code, 0);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('check reports dead links, wrong names and a missing unit member', () => {
  const p = project('stacked-branches');
  try {
    assert.equal(run('render', '--commit-strategy', 'stacked-branches', '--values', p.values, '--out', p.out).code, 0);
    let r = run('check', '--out', p.out);
    // The templates link to optional skills (prepare-worktree, systematic-debugging) this scratch dir lacks.
    assert.equal(r.code, 1);
    assert.match(r.out, /implement-plan\/SKILL\.md:\d+ \.\.\/prepare-worktree\/SKILL\.md/);

    for (const skill of ['prepare-worktree', 'systematic-debugging', 'plan-feature', 'deslop-comments', 'open-pr-from-context', 'thermo-nuclear-review-loop']) {
      mkdirSync(join(p.out, skill, 'scripts'), { recursive: true });
      writeFileSync(join(p.out, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: d\n---\n`);
    }
    r = run('check', '--out', p.out);
    const remaining = r.out.split('\n').filter(Boolean);
    assert.ok(remaining.every((line) => !line.includes('missing') && !line.includes('frontmatter')), r.out);

    rmSync(join(p.out, 'review-phase'), { recursive: true });
    writeFileSync(join(p.out, 'plan-feature', 'SKILL.md'), '---\nname: other\n---\n');
    r = run('check', '--out', p.out);
    assert.match(r.out, /review-phase\/SKILL\.md: missing/);
    assert.match(r.out, /plan-feature\/SKILL\.md: frontmatter name is other/);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('--pr-creation branches-only drops the review-canvas paragraph; agents-create keeps it', () => {
  const p = project('stacked-branches');
  try {
    const args = ['render', '--commit-strategy', 'stacked-branches', '--values', p.values, '--out', p.out];
    assert.equal(run(...args, '--pr-creation', 'agents-create').code, 0);
    assert.match(read(p.out, 'integrate-phase'), /pr-review-canvas = enabled/);
    const r = run(...args, '--pr-creation', 'branches-only', '--overwrite');
    assert.equal(r.code, 0, r.err);
    const integrate = read(p.out, 'integrate-phase');
    assert.doesNotMatch(integrate, /pr-review-canvas/);
    assert.match(integrate, /When policy = "branches only": \*\*don't run the script\.\*\* File stays `status: pending`\.\n\n\S/);
    assert.equal(run(...args, '--pr-creation', 'sometimes', '--overwrite').code, 2);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('check --fix-links rewrites links to skills the project does not ship', () => {
  const p = project('stacked-branches');
  try {
    assert.equal(run('render', '--commit-strategy', 'stacked-branches', '--values', p.values, '--out', p.out).code, 0);
    for (const skill of ['create-spec', 'plan-feature', 'deslop-comments', 'open-pr-from-context', 'thermo-nuclear-review-loop']) {
      mkdirSync(join(p.out, skill), { recursive: true });
      writeFileSync(join(p.out, skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: d\n---\n`);
    }
    // Links into the project around the skills (AGENTS.md, the plan dir) stay dead in this scratch dir.
    const r = run('check', '--out', p.out, '--fix-links');
    assert.match(r.out, /implement-plan\/SKILL\.md: rewrote \d+ link\(s\)/);
    assert.doesNotMatch(r.out, /SKILL\.md:\d+ \.\.\/(prepare-worktree|systematic-debugging|pr-review-canvas)\//);
    const plan = read(p.out, 'implement-plan');
    assert.doesNotMatch(plan, /\.\.\/(prepare-worktree|systematic-debugging)\//);
    assert.match(plan, /`prepare-worktree`/);
    assert.match(plan, /prepare-worktree's \*\*Write the summary file\*\*/);
    assert.match(plan, /\[plan-feature\]\(\.\.\/plan-feature\/SKILL\.md\)/);
    // An integration skill's link stays: its runtime gate decides, and its own CLI installs it.
    assert.match(read(p.out, 'integrate-phase'), /\[pr-review-canvas\]\(\.\.\/pr-review-canvas\/SKILL\.md\)/);
    assert.doesNotMatch(run('check', '--out', p.out, '--fix-links').out, /rewrote/);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});

test('render writes each skill\'s Codex policy file; check reports a workflow skill without one', () => {
  const p = project('stacked-branches');
  try {
    assert.equal(run('render', '--commit-strategy', 'stacked-branches', '--values', p.values, '--out', p.out).code, 0);
    for (const skill of ['implement-plan', 'implement-phase', 'review-phase', 'integrate-phase', 'amend-plan']) {
      assert.match(read(p.out, skill), /^disable-model-invocation: true$/m);
      assert.equal(readFileSync(join(p.out, skill, 'agents', 'openai.yaml'), 'utf8'), 'policy:\n  allow_implicit_invocation: false\n');
    }
    let r = run('check', '--out', p.out);
    assert.doesNotMatch(r.out, /openai\.yaml/);

    rmSync(join(p.out, 'amend-plan', 'agents'), { recursive: true });
    mkdirSync(join(p.out, 'create-spec'), { recursive: true });
    writeFileSync(join(p.out, 'create-spec', 'SKILL.md'), '---\nname: create-spec\ndescription: d\ndisable-model-invocation: true\n---\n');
    mkdirSync(join(p.out, 'build-prototype'), { recursive: true });
    writeFileSync(join(p.out, 'build-prototype', 'SKILL.md'), '---\nname: build-prototype\ndescription: d\ndisable-model-invocation: true\n---\n');
    r = run('check', '--out', p.out);
    assert.match(r.out, /amend-plan\/agents\/openai\.yaml: missing/);
    assert.match(r.out, /create-spec\/agents\/openai\.yaml: missing/);
    // An integration's own CLI writes its skills; they are not this project's to fix.
    assert.doesNotMatch(r.out, /build-prototype\/agents/);
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
});
