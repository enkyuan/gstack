#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * affected-tests: which free test files one CI shard runs. Prints them one per line.
 *
 *   bun .avrea/affected-tests.ts --shard 1/3 [--base HEAD^1]
 *
 * Without --base (a push to main) the shard gets its part of the whole free suite. With --base
 * (a pull request's merge commit against its first parent) it gets its part of:
 *   - the quick tier (every file recorded at 2 s or less), plus every file the change can reach:
 *     imports, quoted paths, generated outputs, .gstack/always-run.json (lib/pregate/lane-selection.ts);
 *   - only the tests that read docs by directory, when every changed path is human docs
 *     (lib/docs-only.ts);
 *   - the whole suite, when the change touches FULL_SUITE, touches a file no test is known to
 *     cover, or cannot be classified.
 *
 * Every shard computes the same plan from the same commit, so the shards need no planning job in
 * front of them, and together they run each file exactly once.
 */
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { classifyDocsOnly } from '../lib/docs-only';
import { buildContext } from '../lib/pregate/context';
import { selectLanes } from '../lib/pregate/lane-selection';
import { matchesAny } from '../lib/ship-policy';
import { collectFreeTestFiles, loadFreeTestDurations, packShardsByDuration, selectQuickFreeFiles } from '../scripts/test-free-shards';

/** What installs, configures or runs the tests: the import graph cannot see its reach. */
const FULL_SUITE = [
  '.avrea/*', '.avrea/workflows/ci.yml', '.github/actions/**', '.gstack/**', 'patches/**',
  'package.json', 'bun.lock', 'bunfig.toml', 'tsconfig*.json', 'test-setup.ts',
  'scripts/test-free-shards.ts', 'scripts/lib/shard-*.ts', 'scripts/build.sh', 'browse/scripts/build-node-server.sh',
];

const ROOT = path.resolve(import.meta.dir, '..');
const BASE_REF = 'refs/remotes/origin/main';
const git = (...args: string[]) => {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

function plan(base: string | undefined, all: string[], durations: Record<string, number>): { why: string; files: string[] } {
  if (!base) return { why: 'not a pull request: the whole suite', files: all };
  const changed = git('diff', '--name-only', '--no-renames', base, 'HEAD').split('\n').filter(Boolean);
  const config = changed.find(file => matchesAny(FULL_SUITE, file));
  if (config) return { why: `${config} changed: the whole suite`, files: all };
  try {
    const docs = classifyDocsOnly({ root: ROOT, base, head: 'HEAD' });
    if (docs.docsOnly) return { why: 'docs only: the tests that read docs', files: all.filter(file => docs.tests.includes(file)) };
  } catch { /* not classifiable as docs: select by reach below */ }

  // Lane selection diffs HEAD against origin/main, which a pull request checkout does not have.
  // The ref goes away again so the tests see the checkout as it was.
  const had = spawnSync('git', ['rev-parse', '--verify', '--quiet', BASE_REF], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  git('update-ref', BASE_REF, git('rev-parse', `${base}^{commit}`));
  try {
    const loaded = buildContext({ repoRoot: ROOT, base: 'main', policyFrom: 'base', allowRepoCommands: false, progress: () => {} });
    if ('refused' in loaded) return { why: `${loaded.refused.code}: the whole suite`, files: all };
    const selection = selectLanes(loaded.ctx);
    if (selection.noLane.length) return { why: `no test is known to cover ${selection.noLane.join(', ')}: the whole suite`, files: all };
    const wanted = new Set([...selection.tests, ...selectQuickFreeFiles(all, durations)]);
    return { why: `${changed.length} changed file(s): the quick tier and the tests they reach`, files: all.filter(file => wanted.has(file)) };
  } finally {
    if (had) git('update-ref', BASE_REF, had); else git('update-ref', '-d', BASE_REF);
  }
}

const flag = (name: string) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const [shard, count] = (flag('--shard') ?? '').split('/').map(Number);
if (!(shard >= 1 && shard <= count)) throw new Error('usage: affected-tests.ts --shard <i>/<n> [--base <ref>]');

const all = collectFreeTestFiles();
const durations = loadFreeTestDurations() ?? {};
const { why, files } = plan(flag('--base') || undefined, all, durations);
const packed = packShardsByDuration(files, count, durations);
console.error(`${why}: ${files.length} of ${all.length} files; shard ${shard} of ${count} has ${packed.shards[shard - 1].length}, about ${Math.round(packed.predictedMs[shard - 1] / 1000)} s one at a time`);
for (const file of packed.shards[shard - 1]) console.log(file);
