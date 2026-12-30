#!/usr/bin/env node
/**
 * Live e2e tests of the claude-code adapter, for the project commands `e2e-claude`
 * and `e2e-claude-full` (.claude4spec/config.json). Uses the Claude login of the
 * environment and its real usage limit.
 *
 *   node scripts/e2e-claude.mjs --model <alias> --window <tokens> --name <regex>
 *   node scripts/e2e-claude.mjs --model <alias> --window <tokens> --full
 *
 * Exit code: 0 no FAIL and at least one PASS; 1 a FAIL, or vitest itself failed;
 * 2 refused before any test ran; 3 every test was INCONCLUSIVE.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const MAX_SELECTED = 15;
/** The command result shows the end of the output, cut by lines (~40) and by characters; the summary must fit there. */
export const MAX_SUMMARY_LINES = 36;
export const MAX_SUMMARY_CHARS = 3000;

const PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const VITEST = join(PACKAGE_DIR, 'node_modules', 'vitest', 'vitest.mjs');
const VITEST_ARGS = ['--config', 'vitest.config.e2e.ts', 'claude-code'];

/** Model login: the only variables of these families the tests keep. */
const LOGIN = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR'];
const PARENT_SESSION = /^(CLAUDE|ANTHROPIC|E2E_|SKIP_|DISABLE_)/;
const OTHER_SECRETS = ['NPM_TOKEN', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'];

/** Throws an Error with a message for the caller when the arguments are wrong. */
export function readOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      model: { type: 'string' },
      window: { type: 'string' },
      name: { type: 'string' },
      full: { type: 'boolean', default: false },
    },
  });
  if (!values.model) throw new Error('--model is required');
  if (!/^\d+$/.test(values.window ?? '')) throw new Error('--window must be a number of tokens');
  if (values.full === (values.name !== undefined)) throw new Error('give either --name <regex> or --full');
  if (values.name !== undefined) {
    if (values.name.trim() === '') throw new Error('--name must not be empty');
    try {
      new RegExp(values.name);
    } catch (err) {
      throw new Error(`--name is not a valid regular expression: ${err.message}`);
    }
  }
  return { model: values.model, window: values.window, name: values.name, full: values.full };
}

/** Names of the variables a .env file sets. Values are never returned. */
export function envFileKeys(text) {
  return [...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/gm)].map((m) => m[1]);
}

/**
 * The environment of the tests: no variables of a parent Claude session, no secrets
 * other than the model login. Secrets are set EMPTY, not removed: vitest.config.e2e.ts
 * loads .env, and only a variable present in the process wins over the file.
 */
export function buildEnv(parent, { model, window, tmp, fileKeys = [] }) {
  const env = {};
  for (const [key, value] of Object.entries(parent)) {
    if (LOGIN.includes(key) || !PARENT_SESSION.test(key)) env[key] = value;
  }
  for (const key of [...OTHER_SECRETS, ...fileKeys]) {
    if (!LOGIN.includes(key)) env[key] = '';
  }
  return { ...env, TMPDIR: tmp, E2E_CLAUDE_MODEL: model, E2E_CC_AUTO_COMPACT_WINDOW: window };
}

/** Why the selection must not run, or `null`. */
export function refusal(names, { full, name }) {
  if (names.length === 0) return `No test matches ${JSON.stringify(name ?? '')}. Nothing was run.`;
  if (full || names.length <= MAX_SELECTED) return null;
  return [
    `${names.length} tests match; at most ${MAX_SELECTED} may run in one call. Nothing was run. Narrow the pattern:`,
    ...names.slice(0, 25).map((n) => `  ${n}`),
    ...(names.length > 25 ? [`  … and ${names.length - 25} more`] : []),
  ].join('\n');
}

/** Results of the selected tests from vitest's JSON report. A test that skipped itself is INCONCLUSIVE. */
export function collectResults(report, names) {
  const selected = new Set(names);
  const out = { pass: [], fail: [], inconclusive: [] };
  for (const t of (report?.testResults ?? []).flatMap((f) => f.assertionResults ?? [])) {
    const name = [...t.ancestorTitles, t.title].join(' > ');
    if (!selected.has(name)) continue;
    if (t.status === 'passed') out.pass.push(name);
    else if (t.status === 'failed') out.fail.push({ name, message: t.failureMessages?.[0] ?? '' });
    else out.inconclusive.push(name);
  }
  return out;
}

export function exitCode({ pass, fail }, vitestCode) {
  if (fail.length > 0 || vitestCode !== 0) return 1;
  return pass.length > 0 ? 0 : 3;
}

const short = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Details first, the counts last: a cut from the front never takes the counts. */
export function summary({ model, window }, results, vitestCode) {
  const { pass, fail, inconclusive } = results;
  const end = [
    ...(inconclusive.length > 0
      ? ['INCONCLUSIVE is not a PASS: the model did not meet the precondition. Search the output for [INCONCLUSIVE] or [SKIP].']
      : []),
    ...(vitestCode !== 0 && fail.length === 0 ? [`vitest ended with code ${vitestCode} and no failed test: read the output above`] : []),
    `model=${model} auto-compact-window=${window}`,
    `PASS ${pass.length}  FAIL ${fail.length}  INCONCLUSIVE ${inconclusive.length}`,
  ];
  const details = [
    ...fail.map((f) => `FAIL ${short(f.name, 200)}\n     ${short(f.message.split('\n')[0], 200)}`),
    ...inconclusive.map((n) => `INCONCLUSIVE ${short(n, 200)}`),
  ];
  const lines = ['=== e2e-claude summary ==='];
  const fits = (extra) => {
    const text = [...lines, extra, '… 999 more; search the output for FAIL', ...end].join('\n');
    return text.length <= MAX_SUMMARY_CHARS && text.split('\n').length <= MAX_SUMMARY_LINES;
  };
  let shown = 0;
  while (shown < details.length && fits(details[shown])) lines.push(details[shown++]);
  if (shown < details.length) lines.push(`… ${details.length - shown} more; search the output for FAIL`);
  return [...lines, ...end].join('\n');
}

function listTests(name, env) {
  const args = [VITEST, 'list', ...VITEST_ARGS, '--json', ...(name === undefined ? [] : [`--testNamePattern=${name}`])];
  const r = spawnSync(process.execPath, args, { cwd: PACKAGE_DIR, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`could not list the tests:\n${r.stderr || r.stdout || r.error}`);
  const start = r.stdout.search(/^\[/m);
  if (start < 0) throw new Error(`could not read the list of tests:\n${r.stdout}`);
  return JSON.parse(r.stdout.slice(start)).map((t) => t.name);
}

async function main() {
  let options;
  try {
    options = readOptions(process.argv.slice(2));
  } catch (err) {
    console.error(`Refused: ${err.message}`);
    return 2;
  }
  const tmp = mkdtempSync(join(tmpdir(), 'e2e-claude-'));
  try {
    const envFile = join(PACKAGE_DIR, '.env');
    const fileKeys = existsSync(envFile) ? envFileKeys(readFileSync(envFile, 'utf8')) : [];
    const env = buildEnv(process.env, { ...options, tmp, fileKeys });
    let names;
    try {
      names = listTests(options.name, env);
    } catch (err) {
      console.error(`Refused: ${err.message}`);
      return 2;
    }
    const no = refusal(names, options);
    if (no) {
      console.error(`Refused: ${no}`);
      return 2;
    }
    console.log(`Running ${names.length} live test(s) on ${options.model}, auto-compact window ${options.window}`);
    const reportFile = join(tmp, 'report.json');
    const args = [VITEST, 'run', ...VITEST_ARGS, '--reporter=verbose', '--reporter=json', `--outputFile.json=${reportFile}`];
    if (options.name !== undefined) args.push(`--testNamePattern=${options.name}`);
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, args, { cwd: PACKAGE_DIR, env, stdio: ['ignore', 'inherit', 'inherit'] });
      child.on('error', () => resolve(1));
      child.on('close', (c) => resolve(c ?? 1));
    });
    const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : null;
    const results = collectResults(report, names);
    console.log(`\n${summary(options, results, code)}`);
    return exitCode(results, code);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
