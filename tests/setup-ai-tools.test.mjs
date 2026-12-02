import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SETUP_SCRIPT = join(
  REPO_ROOT,
  'skills/vinta-install-ai-tools-setup/resources/setup-ai-tools.mjs'
);

test('Codex agent descriptions escape TOML control characters', () => {
  const fixtureRoot = mkdtempSync(join(REPO_ROOT, '.setup-ai-tools-test-'));
  const description = 'first line\nsecond\t"quoted"\\path';

  try {
    mkdirSync(join(fixtureRoot, 'ai-tools/agents'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'ai-tools/scripts'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'ai-tools/skills'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(fixtureRoot, 'ai-tools/scripts/setup-ai-tools.mjs'));
    writeFileSync(join(fixtureRoot, '.gitignore'), '');
    writeFileSync(
      join(fixtureRoot, 'ai-tools/agents/fixture.yaml'),
      [
        'schema_version: 1',
        'name: fixture',
        `description: ${JSON.stringify(description)}`,
        'access: read-only',
        'body: |',
        '  # Fixture agent',
        '',
      ].join('\n')
    );

    execFileSync(process.execPath, ['ai-tools/scripts/setup-ai-tools.mjs', '--only', 'codex'], {
      cwd: fixtureRoot,
      stdio: 'pipe',
    });

    const generated = readFileSync(join(fixtureRoot, '.codex/agents/fixture.toml'), 'utf8');
    const descriptionLine = generated.split('\n').find((line) => line.startsWith('description = '));
    assert.equal(descriptionLine, `description = ${JSON.stringify(description)}`);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

function makeFixture() {
  const fixtureRoot = mkdtempSync(join(REPO_ROOT, '.setup-ai-tools-test-'));
  mkdirSync(join(fixtureRoot, 'ai-tools/agents'), { recursive: true });
  mkdirSync(join(fixtureRoot, 'ai-tools/scripts'), { recursive: true });
  mkdirSync(join(fixtureRoot, 'ai-tools/skills/plan-feature'), { recursive: true });
  writeFileSync(join(fixtureRoot, 'ai-tools/skills/plan-feature/SKILL.md'), '# plan-feature\n');
  copyFileSync(SETUP_SCRIPT, join(fixtureRoot, 'ai-tools/scripts/setup-ai-tools.mjs'));
  writeFileSync(join(fixtureRoot, 'AGENTS.md'), '# Agents\n');
  writeFileSync(join(fixtureRoot, '.gitignore'), '');
  writeFileSync(
    join(fixtureRoot, 'ai-tools/agents/fixture.yaml'),
    ['schema_version: 1', 'name: fixture', 'description: d', 'access: read-only', 'body: |', '  # Fixture', ''].join(
      '\n'
    )
  );
  return fixtureRoot;
}

function runSetup(fixtureRoot, vendors) {
  return execFileSync(
    process.execPath,
    ['ai-tools/scripts/setup-ai-tools.mjs', '--only', vendors],
    { cwd: fixtureRoot, stdio: 'pipe', encoding: 'utf8' }
  );
}

test('a skills dir holding only installer links is replaced by the ai-tools/skills link', () => {
  const fixtureRoot = makeFixture();
  try {
    // What `vinta-ai-workflows install` leaves: a symlinked skill and a copied one with the marker.
    const installerSrc = join(fixtureRoot, 'pkg/skills/vinta-bootstrap-ai-tools');
    mkdirSync(installerSrc, { recursive: true });
    mkdirSync(join(fixtureRoot, '.claude/skills/vinta-derive-skills'), { recursive: true });
    writeFileSync(join(fixtureRoot, '.claude/skills/vinta-derive-skills/.installed-by-vinta-ai-workflows'), '');
    symlinkSync(installerSrc, join(fixtureRoot, '.claude/skills/vinta-bootstrap-ai-tools'), 'dir');

    const out = runSetup(fixtureRoot, 'claude');

    assert.ok(lstatSync(join(fixtureRoot, '.claude/skills')).isSymbolicLink());
    assert.equal(readlinkSync(join(fixtureRoot, '.claude/skills')), '../ai-tools/skills');
    assert.ok(existsSync(installerSrc), 'the symlink target itself must survive');
    assert.match(out, /Replaced installer-only dir/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('--only claude links .agents/skills and no other vendor path', () => {
  const fixtureRoot = makeFixture();
  try {
    runSetup(fixtureRoot, 'claude');

    for (const link of ['.agents/skills', '.claude/skills']) {
      assert.equal(readlinkSync(join(fixtureRoot, link)), '../ai-tools/skills', link);
    }
    assert.equal(readlinkSync(join(fixtureRoot, 'CLAUDE.md')), 'AGENTS.md');
    for (const absent of ['.cursor', '.github', '.codex']) {
      assert.ok(!existsSync(join(fixtureRoot, absent)), `${absent} must not exist for a claude-only project`);
    }
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('a skills dir with anything else in it is left alone', () => {
  const fixtureRoot = makeFixture();
  try {
    mkdirSync(join(fixtureRoot, '.claude/skills/my-own-skill'), { recursive: true });

    const result = spawnSync(process.execPath, ['ai-tools/scripts/setup-ai-tools.mjs', '--only', 'claude'], {
      cwd: fixtureRoot,
      encoding: 'utf8',
    });

    assert.equal(result.status, 0);
    assert.ok(lstatSync(join(fixtureRoot, '.claude/skills')).isDirectory());
    assert.ok(existsSync(join(fixtureRoot, '.claude/skills/my-own-skill')));
    assert.match(result.stderr, /exists and is not a symlink/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the re-run command follows the project package manager', () => {
  const cases = [
    [{ 'package-lock.json': '{}' }, {}, 'npm run setup:ai-tools'],
    [{ 'pnpm-lock.yaml': '' }, {}, 'pnpm run setup:ai-tools'],
    [{ 'package-lock.json': '{}' }, { packageManager: 'yarn@4.1.0' }, 'yarn run setup:ai-tools'],
    [{}, null, 'node ai-tools/scripts/setup-ai-tools.mjs'],
  ];
  for (const [files, pkgExtra, expected] of cases) {
    const fixtureRoot = makeFixture();
    try {
      for (const [name, body] of Object.entries(files)) writeFileSync(join(fixtureRoot, name), body);
      if (pkgExtra) {
        writeFileSync(
          join(fixtureRoot, 'package.json'),
          JSON.stringify({ scripts: { 'setup:ai-tools': 'node ai-tools/scripts/setup-ai-tools.mjs' }, ...pkgExtra })
        );
      }
      const out = runSetup(fixtureRoot, 'claude');
      const agent = readFileSync(join(fixtureRoot, '.claude/agents/fixture.md'), 'utf8');
      assert.ok(agent.includes(`then run: ${expected}.`), `${expected} in header`);
      assert.ok(out.includes(`Re-run \`${expected}\``), `${expected} in report`);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }
});

test('an in-repo worktree root is gitignored once, and a sibling root is left alone', () => {
  const cases = [
    ['.claude/worktrees', '', ['/.claude/worktrees/']],
    ['./wt/', '', ['/wt/']],
    ['wt-', '', ['/wt-*/']],
    ['.claude/worktrees', '.claude/\n', []],
    ['../repo-wt-', '', []],
  ];
  for (const [root, ignored, expected] of cases) {
    const fixtureRoot = makeFixture();
    try {
      execFileSync('git', ['init', '-q'], { cwd: fixtureRoot });
      writeFileSync(join(fixtureRoot, '.gitignore'), ignored);
      writeFileSync(
        join(fixtureRoot, '.vinta-ai-workflows.yaml'),
        `schema_version: 1\nskills:\n  prepare-worktree:\n    worktree_root: ${JSON.stringify(root)}\n`
      );
      runSetup(fixtureRoot, 'claude');
      runSetup(fixtureRoot, 'claude');
      const lines = readFileSync(join(fixtureRoot, '.gitignore'), 'utf8').split('\n');
      const added = lines.filter((l) => l.startsWith('/') && l.endsWith('/'));
      assert.deepEqual(added, expected, `root ${root}`);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }
});

test('the maestro store and the working-notes dir are gitignored once each', () => {
  const fixtureRoot = makeFixture();
  try {
    writeFileSync(join(fixtureRoot, '.gitignore'), 'node_modules/\n.vinta-ai-maestro\n');
    runSetup(fixtureRoot, 'claude');
    runSetup(fixtureRoot, 'claude');
    const lines = readFileSync(join(fixtureRoot, '.gitignore'), 'utf8').split('\n');
    assert.equal(lines.filter((l) => l === '.vinta-ai-workflows/').length, 1);
    assert.equal(lines.filter((l) => l.replace(/\/$/, '') === '.vinta-ai-maestro').length, 1);

    writeFileSync(join(fixtureRoot, '.gitignore'), '');
    runSetup(fixtureRoot, 'claude');
    const fresh = readFileSync(join(fixtureRoot, '.gitignore'), 'utf8').split('\n');
    assert.ok(fresh.includes('.vinta-ai-maestro/'));
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
