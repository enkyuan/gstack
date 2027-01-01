#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * upstream-job: run the `run:` steps of one job in upstream's .github/workflows, in order, in the
 * current checkout. windows.yml and platforms.yml use it, so those checks change when upstream
 * changes them and nothing is copied.
 *
 *   bun .avrea/upstream-job.ts windows-smoke.yml windows-smoke [--set env.NAME=value] [--set matrix.os=value] [--skip "step name"] [--parallel "step name"]
 *
 * --parallel runs that step's test files side by side, one process per CPU, instead of one by one.
 *
 * The calling job does what the `uses:` steps do: checkout, tool setup. Artifact uploads are left
 * out. It understands the small part of the workflow language these jobs use, and stops before
 * running anything when a job uses more, so a new kind of step is never ignored.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';

type Step = {
  name?: string; uses?: string; run?: string; if?: string; shell?: string;
  env?: Record<string, string>; 'working-directory'?: string; 'continue-on-error'?: unknown;
};
const fail = (message: string): never => { console.error(`upstream-job: ${message}`); process.exit(2); };

const root = path.resolve(import.meta.dir, '..');
const [file = '', jobName = '', ...options] = process.argv.slice(2);
const values: Record<string, string> = {
  'runner.temp': process.env.RUNNER_TEMP ?? fail('RUNNER_TEMP is not set'),
  'github.workspace': process.env.GITHUB_WORKSPACE ?? root,
};
const skip = new Set<string>();
const parallel = new Set<string>();
for (let i = 0; i < options.length; i += 2) {
  const value = options[i + 1] ?? fail(`${options[i]} needs a value`);
  const eq = value.indexOf('=');
  if (options[i] === '--skip') skip.add(value);
  else if (options[i] === '--parallel') parallel.add(value);
  else if (options[i] === '--set' && eq > 0) values[value.slice(0, eq)] = value.slice(eq + 1);
  else fail(`unknown option ${options[i]} ${value}`);
}

const workflow = Bun.YAML.parse(fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8')) as {
  env?: Record<string, string>; jobs: Record<string, { env?: Record<string, string>; steps: Step[] }>;
};
const job = workflow.jobs[jobName] ?? fail(`${file} has no job ${jobName}`);

const expand = (text: unknown) => String(text).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, name) =>
  values[name] ?? fail(`cannot work out \${{ ${name} }}; pass --set ${name}=...`));
const expandAll = (env: Record<string, string> = {}) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, expand(v)]));
const wanted = (step: Step) => {
  if (step.if === undefined) return true;
  const m = /^(?:\$\{\{\s*)?([\w.-]+) (==|!=) '([^']*)'(?:\s*\}\})?$/.exec(step.if) ?? fail(`cannot work out "if: ${step.if}"`);
  const value = values[m[1]!] ?? fail(`"if: ${step.if}" needs --set ${m[1]}=...`);
  return (value === m[3]) === (m[2] === '==');
};

const DONE_BY_CALLER = /^(actions\/(checkout|setup-node|upload-artifact)|oven-sh\/setup-bun)@|^\.\/\.github\/actions\/docs-scope$/;
for (const name of [...skip, ...parallel]) {
  if (!job.steps.some(step => step.name === name)) fail(`${file} ${jobName} has no step named ${JSON.stringify(name)}`);
}
const inherited = { ...expandAll(workflow.env), ...expandAll(job.env) };
const steps = job.steps.filter(step => !(step.name && skip.has(step.name))).flatMap(step => {
  if (step.uses) return DONE_BY_CALLER.test(step.uses) ? [] : fail(`no equivalent for "uses: ${step.uses}"`);
  if (!step.run) return fail(`step ${step.name} has neither "run" nor "uses"`);
  if (step.shell && step.shell !== 'bash') fail(`cannot run "shell: ${step.shell}"`);
  if (step['continue-on-error']) fail(`"continue-on-error" in step ${step.name}`);
  if (/GITHUB_(ENV|OUTPUT|PATH)\b/.test(step.run)) fail(`step ${step.name} passes values to later steps`);
  if (!wanted(step)) return [];
  const side = step.name !== undefined && parallel.has(step.name);
  if (side && !/\bbun test /.test(step.run)) fail(`step ${step.name} has no "bun test" to run in parallel`);
  return [{
    name: step.name ?? step.run.split('\n')[0]!,
    script: side ? expand(step.run).replace(/\bbun test /g, 'bun test --parallel ') : expand(step.run),
    env: { ...inherited, ...expandAll(step.env) },
    cwd: path.resolve(root, expand(step['working-directory'] ?? '.')),
  }];
});
if (!steps.length) fail(`${file} ${jobName} has no step to run`);
if (process.env.UPSTREAM_JOB_LIST) {
  for (const step of steps) console.log(step.name);
  process.exit(0);
}

const script = path.join(values['runner.temp']!, `upstream-step-${process.pid}.sh`);
for (const [index, step] of steps.entries()) {
  const started = Date.now();
  console.log(`::group::${index + 1}/${steps.length} ${step.name}`);
  fs.writeFileSync(script, step.script);
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script.replaceAll('\\', '/')], {
    cwd: step.cwd, env: { ...process.env, ...step.env }, stdio: ['ignore', 'inherit', 'inherit'],
  });
  console.log('::endgroup::');
  const seconds = Math.round((Date.now() - started) / 1000);
  if (result.status !== 0) {
    console.error(`::error::${step.name}: failed (${result.error?.message ?? `exit ${result.status ?? result.signal}`}) after ${seconds}s`);
    process.exit(1);
  }
  console.log(`${step.name}: passed in ${seconds}s`);
}
fs.rmSync(script, { force: true });
