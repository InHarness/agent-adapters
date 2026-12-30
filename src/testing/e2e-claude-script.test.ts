// Offline tests of scripts/e2e-claude.mjs: the pure parts that keep a live run bounded.
import { describe, expect, it } from 'vitest';
import {
  MAX_SELECTED,
  MAX_SUMMARY_CHARS,
  MAX_SUMMARY_LINES,
  buildEnv,
  collectResults,
  envFileKeys,
  exitCode,
  readOptions,
  refusal,
  summary,
  // @ts-expect-error a plain .mjs script without types
} from '../../scripts/e2e-claude.mjs';

const BASE = ['--model', 'sonnet-5.6', '--window', '60000'];

describe('e2e-claude script', () => {
  it('requires exactly one of --name and --full, and valid values', () => {
    expect(readOptions([...BASE, '--name', 'compact-manual'])).toMatchObject({ name: 'compact-manual', full: false });
    expect(readOptions([...BASE, '--full'])).toMatchObject({ name: undefined, full: true });
    expect(() => readOptions(BASE)).toThrow(/either --name/);
    expect(() => readOptions([...BASE, '--full', '--name', 'x'])).toThrow(/either --name/);
    expect(() => readOptions([...BASE, '--name', '('])).toThrow(/regular expression/);
    expect(() => readOptions([...BASE, '--name', ' '])).toThrow(/empty/);
    expect(() => readOptions(['--model', 'x', '--window', 'big', '--full'])).toThrow(/--window/);
    expect(() => readOptions([...BASE, '--full', '--other'])).toThrow();
  });

  it('keeps the model login, drops the parent session and blanks every other secret', () => {
    const env = buildEnv(
      {
        PATH: '/bin',
        CLAUDECODE: '1',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1',
        ANTHROPIC_BASE_URL: 'x',
        SKIP_CLAUDE_E2E: '1',
        E2E_CLAUDE_MODEL: 'old',
        CLAUDE_CODE_OAUTH_TOKEN: 'login',
        NPM_TOKEN: 'secret',
      },
      { model: 'opus-5.6', window: '40000', tmp: '/t', fileKeys: ['SOME_KEY', 'ANTHROPIC_API_KEY'] },
    );
    expect(env).toEqual({
      PATH: '/bin',
      CLAUDE_CODE_OAUTH_TOKEN: 'login',
      NPM_TOKEN: '',
      GEMINI_API_KEY: '',
      OPENROUTER_API_KEY: '',
      SOME_KEY: '',
      TMPDIR: '/t',
      E2E_CLAUDE_MODEL: 'opus-5.6',
      E2E_CC_AUTO_COMPACT_WINDOW: '40000',
    });
  });

  it('reads only the names from a .env file', () => {
    expect(envFileKeys('A=1\n# B=2\nexport C_D = "x=y"\n\nnot a line')).toEqual(['A', 'C_D']);
  });

  it('refuses no match and too many matches, unless the full suite was asked for', () => {
    const many = Array.from({ length: MAX_SELECTED + 1 }, (_, i) => `t${i}`);
    expect(refusal([], { full: false, name: 'zzz' })).toMatch(/No test matches "zzz"/);
    expect(refusal([], { full: true })).toMatch(/No test matches/);
    expect(refusal(many, { full: false, name: 't' })).toMatch(/16 tests match/);
    expect(refusal(many.slice(1), { full: false, name: 't' })).toBeNull();
    expect(refusal(many, { full: true })).toBeNull();
  });

  it('counts a selected test that skipped itself as INCONCLUSIVE and ignores tests outside the selection', () => {
    const t = (title: string, status: string, failureMessages: string[] = []) => ({ ancestorTitles: ['s'], title, status, failureMessages });
    const report = { testResults: [{ assertionResults: [t('a', 'passed'), t('b', 'failed', ['Error: no\nat x']), t('c', 'skipped'), t('d', 'skipped')] }] };
    expect(collectResults(report, ['s > a', 's > b', 's > c'])).toEqual({
      pass: ['s > a'],
      fail: [{ name: 's > b', message: 'Error: no\nat x' }],
      inconclusive: ['s > c'],
    });
    expect(collectResults(null, ['s > a'])).toEqual({ pass: [], fail: [], inconclusive: [] });
  });

  it('never reports success without a PASS', () => {
    const f = [{ name: 'x', message: '' }];
    expect(exitCode({ pass: ['a'], fail: [] }, 0)).toBe(0);
    expect(exitCode({ pass: ['a'], fail: f }, 1)).toBe(1);
    expect(exitCode({ pass: ['a'], fail: [] }, 1)).toBe(1);
    expect(exitCode({ pass: [], fail: [] }, 0)).toBe(3);
  });

  it('fits the summary into the visible end of the output', () => {
    const fail = Array.from({ length: 40 }, (_, i) => ({ name: `f${i} ${'n'.repeat(300)}`, message: `AssertionError: ${'m'.repeat(500)}` }));
    const text = summary({ model: 'm', window: '1' }, { pass: [], fail, inconclusive: ['i'] }, 1);
    expect(text.split('\n').length).toBeLessThanOrEqual(MAX_SUMMARY_LINES);
    expect(text.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
    expect(text).toContain('FAIL f0');
    expect(text).toMatch(/… \d+ more/);
    expect(text.endsWith('PASS 0  FAIL 40  INCONCLUSIVE 1')).toBe(true);
    expect(text).toContain('INCONCLUSIVE is not a PASS');
  });
});
