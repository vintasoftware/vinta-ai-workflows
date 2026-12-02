import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(REPO_ROOT, 'vinta-ai-workflows.mjs');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const cli = (target, ...args) =>
  execFileSync(process.execPath, [CLI, ...args, '--target', target], { encoding: 'utf8', stdio: 'pipe' });

// A project after bootstrap: setup-ai-tools.mjs has linked every vendor skills dir to
// the canonical ai-tools/skills/, which the team commits.
function bootstrappedProject() {
  const tmp = mkdtempSync(join(tmpdir(), 'vaw-cli-'));
  const project = join(tmp, 'demo');
  git(tmp, 'init', '--quiet', '-b', 'main', project);
  mkdirSync(join(project, 'ai-tools/skills/plan-feature'), { recursive: true });
  writeFileSync(join(project, 'ai-tools/skills/plan-feature/SKILL.md'), '# plan-feature\n');
  for (const vendor of ['.claude', '.agents', '.cursor', '.github']) {
    mkdirSync(join(project, vendor));
    symlinkSync('../ai-tools/skills', join(project, vendor, 'skills'));
  }
  return { tmp, project };
}

const untracked = (project) =>
  git(project, 'status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean);

test('install through a linked skills dir lands once and stays out of git', () => {
  const { tmp, project } = bootstrappedProject();
  try {
    const out = cli(project, 'install', '--tool', 'all', '--skills', 'vinta-sync-ai-tools');

    const dest = join(project, 'ai-tools/skills/vinta-sync-ai-tools');
    assert.ok(lstatSync(dest).isSymbolicLink());
    assert.ok(existsSync(join(dest, 'SKILL.md')), 'the link resolves from where it really lives');
    assert.equal(out.match(/installed vinta-sync-ai-tools/g).length, 1, 'four vendors, one real dir, one install');
    for (const vendor of ['.claude', '.agents', '.cursor', '.github']) {
      assert.ok(lstatSync(join(project, vendor, 'skills')).isSymbolicLink(), `${vendor}/skills is still a link`);
    }
    assert.deepEqual(
      untracked(project).filter((l) => l.includes('vinta-')),
      [],
      'the installed skill is excluded from git'
    );
    assert.ok(untracked(project).some((l) => l.includes('ai-tools/skills/plan-feature')), 'project skills are untouched');

    cli(project, 'uninstall', '--tool', 'all', '--skills', 'vinta-sync-ai-tools');
    assert.equal(existsSync(dest), false);
    assert.ok(existsSync(join(project, 'ai-tools/skills/plan-feature/SKILL.md')));
    assert.ok(lstatSync(join(project, '.claude/skills')).isSymbolicLink(), 'uninstall keeps the vendor link');
    assert.doesNotMatch(readFileSync(join(project, '.git/info/exclude'), 'utf8'), /vinta-/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('install through a linked skills dir never replaces a project skill', () => {
  const { tmp, project } = bootstrappedProject();
  try {
    const own = join(project, 'ai-tools/skills/vinta-sync-ai-tools');
    mkdirSync(own);
    writeFileSync(join(own, 'SKILL.md'), '# the team kept a skill under this name\n');

    const result = execFileSync(
      process.execPath,
      [CLI, 'install', '--tool', 'claude-code', '--skills', 'vinta-sync-ai-tools', '--target', project],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    assert.doesNotMatch(result, /installed vinta-sync-ai-tools/);
    assert.equal(readFileSync(join(own, 'SKILL.md'), 'utf8'), '# the team kept a skill under this name\n');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('uninstall removes a link an earlier copy of the package made', () => {
  const { tmp, project } = bootstrappedProject();
  try {
    // An earlier `npx` run resolved the package to another cache dir.
    const oldPackage = join(tmp, 'npx-cache/vinta-ai-workflows');
    mkdirSync(join(oldPackage, 'skills/vinta-sync-ai-tools'), { recursive: true });
    writeFileSync(join(oldPackage, 'vinta-ai-workflows.mjs'), '');
    const link = join(realpathSync(project), 'ai-tools/skills/vinta-sync-ai-tools');
    symlinkSync(join(oldPackage, 'skills/vinta-sync-ai-tools'), link);

    cli(project, 'uninstall', '--tool', 'claude-code', '--skills', 'vinta-sync-ai-tools');
    assert.equal(existsSync(link), false);
    assert.ok(existsSync(join(oldPackage, 'skills/vinta-sync-ai-tools')), 'only the link goes');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a plain vendor skills dir installs as before', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'vaw-cli-'));
  try {
    cli(tmp, 'install', '--tool', 'claude-code', '--skills', 'vinta-sync-ai-tools');
    assert.ok(lstatSync(join(tmp, '.claude/skills')).isDirectory());
    assert.ok(existsSync(join(tmp, '.claude/skills/vinta-sync-ai-tools/SKILL.md')));
    cli(tmp, 'uninstall', '--tool', 'claude-code', '--skills', 'vinta-sync-ai-tools');
    assert.equal(existsSync(join(tmp, '.claude/skills')), false, 'the emptied vendor dir is removed');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('a copy carries the schemas its skill links to, and records the package version', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'vaw-cli-'));
  try {
    cli(tmp, 'install', '--tool', 'claude-code', '--skills', 'vinta-bootstrap-ai-tools', '--copy');
    const skill = join(tmp, '.claude/skills/vinta-bootstrap-ai-tools');
    const body = readFileSync(join(skill, 'SKILL.md'), 'utf8');
    assert.doesNotMatch(body, /\]\(\.\.\/\.\.\/schemas\//);
    assert.match(body, /\]\(schemas\/vinta-ai-workflows-config\.v1\.schema\.json\)/);
    assert.deepEqual(
      JSON.parse(readFileSync(join(skill, 'schemas/vinta-ai-workflows-config.v1.schema.json'), 'utf8')),
      JSON.parse(readFileSync(join(REPO_ROOT, 'schemas/vinta-ai-workflows-config.v1.schema.json'), 'utf8')),
    );
    const { version } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.match(readFileSync(join(skill, '.installed-by-vinta-ai-workflows'), 'utf8'), new RegExp(`^version: ${version}$`, 'm'));
    cli(tmp, 'uninstall', '--tool', 'claude-code', '--skills', 'vinta-bootstrap-ai-tools');
    assert.equal(existsSync(join(tmp, '.claude/skills')), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
