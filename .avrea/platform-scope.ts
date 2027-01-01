#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * platform-scope: which jobs of windows.yml and platforms.yml a change needs. Prints one
 * `<job>=true|false` line for each, and `windows_files=` with the changed tests to run on Windows.
 *
 *   bun .avrea/platform-scope.ts [--base HEAD^1]
 *
 * Without --base (a push to main) every job runs. With --base (a pull request's merge commit
 * against its first parent) a job runs when the change reaches what it checks; the reason for each
 * answer goes to stderr. Path lists come from upstream's workflow files, so they follow upstream.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyMacosScope, macosClosure } from '../lib/macos-scope';
import { matchesAny } from '../lib/ship-policy';
import { spawnSync } from '../lib/spawn-sync';
import { collectFreeTestFiles, curateWindowsSafe } from '../scripts/test-free-shards';

const ROOT = path.resolve(import.meta.dir, '..');
const at = process.argv.indexOf('--base');
const base = at < 0 ? '' : process.argv[at + 1] ?? '';
const git = (...args: string[]) => {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
};
const changed = base ? git('diff', '--name-only', '--no-renames', base, 'HEAD').split('\n').filter(Boolean) : [];

/** `''` when the job can be skipped, otherwise why it runs. */
type Reason = string;
const hit = (test: (file: string) => boolean): Reason => changed.find(test) ?? '';

/** The `on.pull_request.paths` of an upstream workflow: as on GitHub, the last matching pattern decides. */
function upstreamPaths(workflow: string, files = changed): Reason {
  const source = `.github/workflows/${workflow}`;
  const config = Bun.YAML.parse(fs.readFileSync(path.join(ROOT, source), 'utf8')) as { on: { pull_request: { paths: string[] } } };
  const patterns = config.on.pull_request.paths.filter(pattern => pattern !== source);
  return files.find(file => patterns.reduce((match, pattern) =>
    pattern.startsWith('!') ? match && !matchesAny([pattern.slice(1)], file) : match || matchesAny([pattern], file), false)) ?? '';
}

/**
 * What the `smoke` job of windows.yml installs, starts and tests, and every file those reach.
 * Prose does not count: the job installs the skill texts but checks nothing in them.
 */
function smoke(): Reason {
  const tests = fs.readFileSync(path.join(ROOT, '.github/workflows/windows-smoke.yml'), 'utf8').match(/^ +(browse\/)?test\/\S+\.test\.ts$/gm)?.map(line => line.trim()) ?? [];
  if (!tests.length) throw new Error('windows-smoke.yml lists no tests');
  const reached = macosClosure(ROOT, ['setup', 'bin/gstack-skill-start', 'browse/src/cli.ts', 'browse/src/server.ts', 'scripts/build.sh', ...tests]);
  return hit(file => !/\.(md|tmpl)$/.test(file) && (reached.files.has(file) || reached.prefixes.some(prefix => file.startsWith(`${prefix}/`))));
}

/**
 * Changed Windows-safe tests, when the change touches path, file-name or process code. The rules
 * are those of the windows-scope job in .github/workflows/windows-scoped-tests.yml.
 */
function windowsFiles(): string[] {
  const CODE = /\.(ts|tsx|js|mjs|cjs|sh|bash|ps1|cmd|bat)$|(^|\/)bin\/[^/.]+$|(^|\/)setup$/;
  const PATHS = /(^|\/)bin\/|\.(sh|bash|ps1|cmd|bat)$|(^|\/)hosts\/[^/]+\/hooks\/|(^|\/)setup$|^bun\.lock$|^scripts\/test-free-shards\.ts$|^scripts\/lib\/windows-curation\.ts$|^scripts\/free-test-durations-windows\.json$/;
  const NAMES = /(path|spawn|exec|process|shell|launch|win32|windows|tmp|temp|symlink|state-root|slug|claude-bin|bun-isolation|script-invocation)[^/]*$/;
  const CONTENT = /child_process|\b(spawn|spawnSync|execSync|execFile|execFileSync)\s*\(|Bun\.(spawn|spawnSync|\$)|\bpath\.(win32|posix|sep|delimiter|relative|isAbsolute|normalize)\b|process\.(platform|execPath)|\bwin32\b|tmpdir\(|\/dev\/null|\/tmp\/|symlink|realpath|chmod|cygpath|USERPROFILE|homedir\(|fileURLToPath|\.exe\b/;
  const code = changed.filter(file => CODE.test(file));
  const inScope = changed.some(file => PATHS.test(file)) || code.some(file => NAMES.test(file))
    || code.some(file => git('diff', '-U0', '--no-renames', base, 'HEAD', '--', file).split('\n').some(line => /^[+-](?![+-]{2} )/.test(line) && CONTENT.test(line)));
  return inScope ? curateWindowsSafe(collectFreeTestFiles()).safe.filter(file => changed.includes(file)) : [];
}

/** package.json counts as an install file unless only its version line changed (the release stamp). */
function windowsInstall(): Reason {
  const versionOnly = changed.includes('package.json')
    && git('diff', '-U0', base, 'HEAD', '--', 'package.json').split('\n').filter(line => /^[+-](?![+-]{2} )/.test(line)).every(line => /^[+-] {2}"version": "[^"]*",?$/.test(line));
  return upstreamPaths('windows-setup-e2e.yml', changed.filter(file => !(versionOnly && file === 'package.json')));
}

const scopeFile = hit(file => ['.avrea/platform-scope.ts', '.avrea/upstream-job.ts'].includes(file));
const windowsConfig = scopeFile || hit(file => file === '.avrea/workflows/windows.yml');
const platformsConfig = scopeFile || hit(file => file === '.avrea/workflows/platforms.yml');
const files = base ? windowsFiles() : [];
const macos = () => { const scope = classifyMacosScope({ root: ROOT, base, head: 'HEAD' }); return scope.run ? scope.reason : ''; };

const jobs: Record<string, () => Reason> = {
  windows_smoke: () => windowsConfig || files[0] || hit(file => file === '.github/workflows/windows-smoke.yml') || smoke(),
  windows_setup: () => windowsConfig || windowsInstall(),
  windows_pregate: () => windowsConfig || upstreamPaths('windows-pregate-e2e.yml'),
  // The whole Windows-safe suite is for main; a pull request needs it only when it changes how that suite is chosen or run.
  windows_suite: () => windowsConfig || hit(file => /^scripts\/(test-free-shards\.ts|lib\/(windows-curation|shard-jobs|shard-engine)\.ts|free-test-durations-windows\.json)$/.test(file)),
  macos: () => platformsConfig || macos(),
  macos_pdf: () => platformsConfig || upstreamPaths('make-pdf-gate.yml'),
  arm: () => platformsConfig || upstreamPaths('arm-setup-smoke.yml'),
  codex: () => platformsConfig || upstreamPaths('codex-hooks.yml'),
};
for (const [job, decide] of Object.entries(jobs)) {
  const why = base ? decide() : 'not a pull request';
  console.log(`${job}=${why !== ''}`);
  console.error(`${job}: ${why ? `runs (${why})` : 'skipped, the change does not reach it'}`);
}
console.log(`windows_files=${files.join(' ')}`);
