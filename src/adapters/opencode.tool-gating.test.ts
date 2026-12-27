// Unit tests: opencode derives SERVER-SIDE permission buckets from M18
// deny-groups instead of asserting a blanket allow.
//
// Bucket-name correctness is the whole game here. The server's permission
// schema ends in a catch-all, so a mistyped bucket is accepted and silently
// ignored with NO validation error — a typo would not fail, it would quietly
// enforce nothing. These tests pin the names against the vocabulary confirmed
// in the running opencode 1.4.6 server.

import { describe, it, expect } from 'vitest';
import { buildOpencodePermissions, opencodeEffectiveDeniedGroups } from './opencode.js';
import {
  PLAN_MODE_DENY_GROUPS,
  ALL_TOOL_GROUPS,
  MEMBERLESS_ESCAPE_SURFACE,
  IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE,
  checkToolPolicy,
  probeToolGating,
  resolveDeniedGroups,
} from '../tool-groups.js';
import { probePathScope } from '../path-scope.js';
import { AdapterToolPolicyError } from '../types.js';
import type { RuntimeExecuteParams, UnifiedEvent } from '../types.js';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';

// Confirmed against the opencode 1.4.6 binary, whose own read-only agent preset
// is `{"*":"deny", grep, glob, list, bash, webfetch, websearch, codesearch,
// read, external_directory}`. A bucket outside this set is silently ignored.
const SERVER_BUCKETS = new Set([
  '*',
  'read',
  'grep',
  'glob',
  'list',
  'codesearch',
  'bash',
  'edit',
  'write',
  'patch',
  'webfetch',
  'websearch',
  'task',
  'todowrite',
  'doom_loop',
  'external_directory',
]);

describe('opencode permission derivation', () => {
  it('keeps the pre-M18 blanket allow when nothing is denied (byte-for-byte no-op)', () => {
    expect(buildOpencodePermissions([])).toEqual({ edit: 'allow', bash: 'allow' });
  });

  it('switches to a wildcard default the moment anything is denied', () => {
    expect(buildOpencodePermissions(['web'])['*']).toBe('allow');
  });

  it('denies the shell bucket for shell', () => {
    expect(buildOpencodePermissions(['shell']).bash).toBe('deny');
  });

  it('denies every write bucket for file-write', () => {
    const p = buildOpencodePermissions(['file-write']);
    for (const bucket of ['edit', 'write', 'patch']) expect(p[bucket]).toBe('deny');
  });

  it('denies both web buckets for web', () => {
    const p = buildOpencodePermissions(['web']);
    expect(p.webfetch).toBe('deny');
    expect(p.websearch).toBe('deny');
  });

  // file-read must cover the file, listing, search and code-search buckets —
  // and the DELEGATION bucket, or reads get laundered through a subagent.
  it('denies the file, listing and search buckets for file-read', () => {
    const p = buildOpencodePermissions(['file-read']);
    for (const bucket of ['read', 'list', 'grep', 'glob', 'codesearch']) {
      expect(p[bucket], bucket).toBe('deny');
    }
  });

  it('denies the delegation bucket too, so a subagent cannot launder the reads', () => {
    // The adapter-local fold: on opencode a `file-read` deny also denies `delegation`.
    expect(buildOpencodePermissions(['file-read']).task).toBe('deny');
    expect(opencodeEffectiveDeniedGroups(['file-read'])).toEqual(['file-read', 'delegation']);
  });

  it('maps `delegation` onto the server\'s task bucket, and nothing else', () => {
    const p = buildOpencodePermissions(['delegation']);
    expect(p.task).toBe('deny');
    expect(p.read).toBeUndefined();
    expect(p.bash).toBeUndefined();
  });

  it('keeps delegation under the plan-mode preset — the fold is file-read only', () => {
    expect(buildOpencodePermissions([...PLAN_MODE_DENY_GROUPS]).task).toBeUndefined();
    expect(opencodeEffectiveDeniedGroups(['shell', 'file-write'])).toEqual(['shell', 'file-write']);
  });

  it('leaves untouched groups to the wildcard rather than denying them', () => {
    const p = buildOpencodePermissions(['shell']);
    expect(p.read).toBeUndefined();
    expect(p.edit).toBeUndefined();
  });

  it('enforces the plan-mode preset (writes and shell), leaving reads and web alone', () => {
    const p = buildOpencodePermissions([...PLAN_MODE_DENY_GROUPS]);
    expect(p.bash).toBe('deny');
    expect(p.edit).toBe('deny');
    expect(p.read).toBeUndefined();
    expect(p.webfetch).toBeUndefined();
  });

  // The silent-ignore escape surface makes this assertion load-bearing rather
  // than cosmetic: an unrecognised bucket name enforces nothing at all.
  it('emits only bucket names the running server actually consumes', () => {
    const p = buildOpencodePermissions([...ALL_TOOL_GROUPS]);
    for (const bucket of Object.keys(p)) {
      expect(SERVER_BUCKETS.has(bucket), `unknown bucket "${bucket}" would be silently ignored`).toBe(true);
    }
  });

  it.each(['orchestration', 'product-surface', 'product-files', 'mcp-resources'] as const)(
    'accepts a %s deny — no member at the pin, no bucket written, probe soft',
    (group) => {
      expect(checkToolPolicy('opencode', { disallowedToolGroups: [group] })).toBeUndefined();
      expect(buildOpencodePermissions([group])).toEqual({ '*': 'allow' });
      const [report] = probeToolGating('opencode', [group]);
      expect(report.strength).toBe('soft');
      expect(report.escapeSurfaces).toContain(MEMBERLESS_ESCAPE_SURFACE);
    },
  );

  it('covers every group in the vocabulary — only a memberless or no-primitive group maps to an empty bucket set', () => {
    for (const group of ALL_TOOL_GROUPS) {
      const p = buildOpencodePermissions([group]);
      const buckets = Object.keys(p).filter((k) => k !== '*');
      const [report] = probeToolGating('opencode', [group]);
      const memberless = report.escapeSurfaces.includes(MEMBERLESS_ESCAPE_SURFACE);
      // A no-primitive group (`skills`) writes no bucket: its members stay offered.
      if (memberless || report.strength === 'none') expect(buckets, group).toEqual([]);
      else expect(buckets.length, group).toBeGreaterThan(0);
    }
  });
});

const ALL_BUT_SKILLS = ALL_TOOL_GROUPS.filter((g) => g !== 'skills');

/**
 * Run the adapter far enough to hit the pre-dispatch policy gate. A refused run
 * returns before the SDK is loaded or the server is spawned, so no mock is needed.
 */
async function runOpencode(extra: Partial<RuntimeExecuteParams>): Promise<UnifiedEvent[]> {
  const { OpencodeAdapter } = await import('./opencode.js');
  return collectEvents(
    new OpencodeAdapter().execute(
      createTestParams({ cwd: '/work', architectureConfig: { opencode_apiKey: 'test-key' }, ...extra }),
    ),
    10_000,
  );
}

function expectRefusedBeforeDispatch(events: UnifiedEvent[]): void {
  const error = events.find((e) => e.type === 'error') as { error: unknown; phase: string } | undefined;
  expect(error?.phase).toBe('init');
  expect(error?.error).toBeInstanceOf(AdapterToolPolicyError);
  expect((error?.error as AdapterToolPolicyError).unenforceable).toEqual(['skills']);
  // Nothing was dispatched: no server came up, no session was announced.
  expect(events.some((e) => e.type === 'adapter_ready')).toBe(false);
}

// `skills` has a member on opencode (the native `skill` tool) but no confirmed
// permission bucket: a requested deny refuses, the one `shell` implies is soft.
describe('opencode skills (M18) — requested refuses, implied soft', () => {
  it('refuses a named skills deny before dispatch', async () => {
    expectRefusedBeforeDispatch(await runOpencode({ disallowedToolGroups: ['skills'] }));
  });

  it('refuses keepToolGroups that omits skills before dispatch', async () => {
    expectRefusedBeforeDispatch(await runOpencode({ keepToolGroups: [...ALL_BUT_SKILLS] }));
  });

  it('proceeds under planMode: skills reported soft impliedBy shell, no skill bucket written', () => {
    expect(checkToolPolicy('opencode', { planMode: true })).toBeUndefined();
    const { groups } = resolveDeniedGroups({ planMode: true });
    const reports = probeToolGating('opencode', groups);
    const skills = reports.find((r) => r.group === 'skills');
    expect(skills).toBeDefined();
    expect(skills?.enforceable).toBe(true);
    expect(skills?.strength).toBe('soft');
    expect(skills?.impliedBy).toEqual(['shell']);
    expect(skills?.escapeSurfaces).toContain(IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE);

    // The plan-mode preset writes the shell and write buckets, nothing for skills.
    const p = buildOpencodePermissions(groups);
    expect(p).toEqual({ '*': 'allow', bash: 'deny', edit: 'deny', write: 'deny', patch: 'deny' });
    expect(Object.keys(p).some((k) => k.includes('skill'))).toBe(false);
  });

  it('reports shell ⇒ skills beside file-read ⇒ delegation', () => {
    const reports = probeToolGating('opencode', ['shell', 'file-read']);
    expect(reports.find((r) => r.group === 'skills')?.impliedBy).toEqual(['shell']);
    expect(reports.find((r) => r.group === 'delegation')?.impliedBy).toEqual(['file-read']);
  });

  it('path-scope stays unsupported: strength none, nothing hidden', () => {
    const scope = probePathScope('opencode', { cwd: '/work', allowedPaths: ['/work/a'] });
    expect(scope.strength).toBe('none');
    const reports = probeToolGating('opencode', [], { pathScope: scope.strength, pathFields: ['allowedPaths'] });
    expect(reports).toEqual([]);
  });
});
