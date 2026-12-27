// Unit tests: the M18 group vocabulary, the plan-mode preset, the pre-dispatch
// gate and the per-adapter strength matrix. Pure-function level — no SDK calls.

import { describe, it, expect } from 'vitest';
import {
  ALL_TOOL_GROUPS,
  TOOL_GROUPS,
  MEMBERLESS_ESCAPE_SURFACE,
  IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE,
  PLAN_MODE_DENY_GROUPS,
  resolveDeniedGroups,
  probeToolGating,
  pathScopeHiddenGroups,
  resolvePathScopeHiding,
  CLAUDE_CODE_RESTORABLE_IDENTIFIERS,
  checkToolPolicy,
  isPorousCombination,
  CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE,
  type ToolGroup,
} from './tool-groups.js';
import { AdapterToolPolicyError, type SubagentDefinition } from './types.js';

const ADAPTERS = ['claude-code', 'codex', 'opencode', 'gemini'] as const;

const NEW_GROUPS = ['orchestration', 'product-surface', 'mcp-resources'] as const;

/** Every group except `skills` — what opencode can take as a requested deny (no primitive for `skills`). */
const ALL_BUT_SKILLS = ALL_TOOL_GROUPS.filter((g) => g !== 'skills');

describe('ALL_TOOL_GROUPS', () => {
  it('is the whole ten-group ToolGroup union, in M18 order', () => {
    expect(ALL_TOOL_GROUPS).toHaveLength(10);
    expect(ALL_TOOL_GROUPS).toEqual([
      'shell',
      'skills',
      'file-read',
      'file-write',
      'web',
      'delegation',
      'orchestration',
      'product-surface',
      'product-files',
      'mcp-resources',
    ]);
  });

  it('places product-files right after product-surface and accepts it as known', () => {
    expect(ALL_TOOL_GROUPS.indexOf('product-files')).toBe(ALL_TOOL_GROUPS.indexOf('product-surface') + 1);
    const { groups, unknown } = resolveDeniedGroups({ disallowedToolGroups: ['product-files'] });
    expect(groups).toEqual(['product-files']);
    expect(unknown).toEqual([]);
  });

  it('keeps TOOL_GROUPS as a deprecated alias of the same constant', () => {
    expect(TOOL_GROUPS).toBe(ALL_TOOL_GROUPS);
  });

  it('accepts skills and the 0.15.0 groups as known, not as unknown strings', () => {
    const { groups, unknown } = resolveDeniedGroups({ disallowedToolGroups: [...NEW_GROUPS, 'skills'] });
    expect(groups).toEqual(['skills', ...NEW_GROUPS]);
    expect(unknown).toEqual([]);
  });
});

describe('skills group and shell ⇒ skills', () => {
  const EVERY_ARCH = [...ADAPTERS, 'claude-code-ollama', 'claude-code-minimax', 'opencode-openrouter', 'does-not-exist'];

  it('implies skills from a shell deny on every adapter, with impliedBy: [\'shell\']', () => {
    for (const arch of EVERY_ARCH) {
      const skills = probeToolGating(arch, ['shell']).find((r) => r.group === 'skills');
      expect(skills, arch).toBeDefined();
      expect(skills!.impliedBy, arch).toEqual(['shell']);
      expect(skills!.enforceable, arch).toBe(true);
      expect(skills!.strength, arch).toBe('soft');
    }
  });

  it('reports the implied skills record first among the implied records', () => {
    expect(probeToolGating('claude-code', ['shell']).map((r) => r.group)).toEqual(['shell', 'skills', 'orchestration']);
    expect(probeToolGating('gemini', ['shell']).map((r) => r.group)).toEqual(['shell', 'skills']);
    expect(probeToolGating('opencode', ['shell', 'file-read']).map((r) => r.group)).toEqual([
      'shell',
      'file-read',
      'skills',
      'delegation',
    ]);
  });

  it('on claude-code the implied skills is enforced soft with the matrix escape surfaces, not rule 1', () => {
    const skills = probeToolGating('claude-code', ['shell']).find((r) => r.group === 'skills')!;
    expect(skills.escapeSurfaces).not.toContain(IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE);
    expect(skills.escapeSurfaces.join(' ')).toMatch(/subagent/);
  });

  it('reports a requested skills deny soft on claude-code, naming the subagent and by-design shell surfaces', () => {
    const [skills] = probeToolGating('claude-code', ['skills']);
    expect(skills).toMatchObject({ group: 'skills', enforceable: true, strength: 'soft' });
    expect(skills.impliedBy).toBeUndefined();
    expect(skills.escapeSurfaces.join(' ')).toMatch(/subagent/);
    expect(skills.escapeSurfaces.join(' ')).toMatch(/drive the shell — by design/);
    expect(checkToolPolicy('claude-code', { disallowedToolGroups: ['skills'] })).toBeUndefined();
  });

  it('never denies shell from a skills deny', () => {
    for (const arch of EVERY_ARCH) {
      expect(probeToolGating(arch, ['skills']).map((r) => r.group), arch).toEqual(['skills']);
    }
    expect(resolveDeniedGroups({ disallowedToolGroups: ['skills'] }).groups).toEqual(['skills']);
  });

  it('adds no implied record when skills is requested alongside shell', () => {
    const out = probeToolGating('gemini', ['shell', 'skills']);
    expect(out.map((r) => r.group)).toEqual(['shell', 'skills']);
    expect(out.every((r) => r.impliedBy === undefined)).toBe(true);
  });

  // Rule 1 (M18 L2): implied + members + no primitive → accepted, soft.
  it('accepts an implied no-primitive skills on opencode, soft with the canon surface', () => {
    for (const arch of ['opencode', 'opencode-openrouter', 'does-not-exist']) {
      const skills = probeToolGating(arch, ['shell']).find((r) => r.group === 'skills')!;
      expect(skills, arch).toEqual({
        group: 'skills',
        enforceable: true,
        strength: 'soft',
        escapeSurfaces: [IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE],
        impliedBy: ['shell'],
      });
    }
    expect(checkToolPolicy('opencode', { disallowedToolGroups: ['shell'] })).toBeUndefined();
  });

  it('names the rule-1 surface in the exact canon wording', () => {
    expect(IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE).toBe(
      'implied group with no primitive on this adapter; its members stay offered',
    );
  });

  it('on gemini enforces skills soft through excludeTools, requested or implied by shell', () => {
    const [requested] = probeToolGating('gemini', ['skills']);
    expect(requested).toMatchObject({ group: 'skills', enforceable: true, strength: 'soft' });
    expect(requested.escapeSurfaces.join(' ')).toMatch(/deny-only/);
    expect(checkToolPolicy('gemini', { disallowedToolGroups: ['skills'] })).toBeUndefined();
    const implied = probeToolGating('gemini', ['shell']).find((r) => r.group === 'skills')!;
    expect(implied).toMatchObject({ enforceable: true, strength: 'soft', impliedBy: ['shell'] });
    expect(implied.escapeSurfaces).not.toContain(IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE);
  });

  it('still refuses a requested skills deny on opencode and an unknown architecture', () => {
    for (const arch of ['opencode', 'opencode-openrouter', 'does-not-exist']) {
      const [report] = probeToolGating(arch, ['skills']);
      expect(report, arch).toMatchObject({ group: 'skills', enforceable: false, strength: 'none' });
      const err = checkToolPolicy(arch, { disallowedToolGroups: ['skills'] });
      expect(err, arch).toBeInstanceOf(AdapterToolPolicyError);
      expect(err!.unenforceable, arch).toEqual(['skills']);
    }
  });

  it('lets planMode proceed on opencode (no primitive for skills), with skills reported soft and implied by shell', () => {
    const { groups } = resolveDeniedGroups({ planMode: true });
    expect(groups).not.toContain('skills');
    const skills = probeToolGating('opencode', groups).find((r) => r.group === 'skills')!;
    expect(skills).toMatchObject({ strength: 'soft', enforceable: true, impliedBy: ['shell'] });
    expect(skills.escapeSurfaces).toEqual([IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE]);
    expect(checkToolPolicy('opencode', { planMode: true })).toBeUndefined();
  });

  it('lets planMode proceed on gemini, where the implied skills is mapped (activate_skill), not rule 1', () => {
    const { groups } = resolveDeniedGroups({ planMode: true });
    const skills = probeToolGating('gemini', groups).find((r) => r.group === 'skills')!;
    expect(skills).toMatchObject({ strength: 'soft', enforceable: true, impliedBy: ['shell'] });
    expect(skills.escapeSurfaces).not.toContain(IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE);
    expect(checkToolPolicy('gemini', { planMode: true })).toBeUndefined();
  });

  it('accepts a keepToolGroups that omits skills on gemini', () => {
    for (const keep of [[], ['shell'], ['file-read', 'web']] as ToolGroup[][]) {
      expect(checkToolPolicy('gemini', { keepToolGroups: keep }), keep.join(',')).toBeUndefined();
    }
    expect(checkToolPolicy('gemini', { planMode: true, keepToolGroups: ['shell'] })).toBeUndefined();
  });

  it('refuses a keepToolGroups that omits skills on opencode', () => {
    for (const arch of ['opencode']) {
      for (const keep of [[], ['shell'], ['file-read', 'web']] as ToolGroup[][]) {
        const err = checkToolPolicy(arch, { keepToolGroups: keep });
        expect(err, `${arch} ${keep.join(',')}`).toBeInstanceOf(AdapterToolPolicyError);
        expect(err!.unenforceable, arch).toEqual(['skills']);
      }
      // planMode + a keep that omits skills: rule 1 on the requested skills.
      expect(checkToolPolicy(arch, { planMode: true, keepToolGroups: ['shell'] })!.unenforceable, arch).toEqual([
        'skills',
      ]);
      // Keeping skills lets the same runs through.
      expect(checkToolPolicy(arch, { keepToolGroups: ['skills'] }), arch).toBeUndefined();
      expect(checkToolPolicy(arch, { planMode: true, keepToolGroups: ['shell', 'skills'] }), arch).toBeUndefined();
    }
  });

  it('keepToolGroups naming shell but not skills denies skills and keeps shell', () => {
    const { groups } = resolveDeniedGroups({ keepToolGroups: ['shell'] });
    expect(groups).toContain('skills');
    expect(groups).not.toContain('shell');
    expect(checkToolPolicy('claude-code', { keepToolGroups: ['shell'] })).toBeUndefined();
  });

  it('keepToolGroups: [\'skills\'] denies skills through shell ⇒ skills, despite the keep', () => {
    const { groups } = resolveDeniedGroups({ keepToolGroups: ['skills'] });
    expect(groups).toContain('shell');
    expect(groups).not.toContain('skills');
    for (const arch of ['claude-code', 'opencode', 'gemini']) {
      const skills = probeToolGating(arch, groups).find((r) => r.group === 'skills')!;
      expect(skills, arch).toMatchObject({ enforceable: true, strength: 'soft', impliedBy: ['shell'] });
    }
    expect(
      probeToolGating('opencode', groups).find((r) => r.group === 'skills')!.escapeSurfaces,
    ).toEqual([IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE]);
  });

  it('accepts a codex skills deny — requested or implied — as memberless soft', () => {
    const [requested] = probeToolGating('codex', ['skills']);
    expect(requested).toEqual({
      group: 'skills',
      enforceable: true,
      strength: 'soft',
      escapeSurfaces: [MEMBERLESS_ESCAPE_SURFACE],
    });
    expect(checkToolPolicy('codex', { disallowedToolGroups: ['skills'] })).toBeUndefined();
    const implied = probeToolGating('codex', ['shell']).find((r) => r.group === 'skills')!;
    expect(implied).toMatchObject({ strength: 'soft', escapeSurfaces: [MEMBERLESS_ESCAPE_SURFACE], impliedBy: ['shell'] });
    // The codex shell itself still refuses; the implied skills does not join the refusal.
    expect(checkToolPolicy('codex', { disallowedToolGroups: ['shell'] })!.unenforceable).toEqual(['shell']);
  });
});

describe('memberless groups (no member at the adapter pin)', () => {
  // ac-on-an-adapter-with-no-member-of-a-req
  it('accepts the deny and reports it soft with the canon escape surface', () => {
    const memberless: Array<[string, readonly string[]]> = [
      ['codex', ['skills', 'delegation', ...NEW_GROUPS, 'product-files']],
      ['opencode', [...NEW_GROUPS, 'product-files']],
      ['opencode-openrouter', [...NEW_GROUPS, 'product-files']],
      ['gemini', [...NEW_GROUPS, 'product-files']],
    ];
    for (const [arch, groups] of memberless) {
      for (const report of probeToolGating(arch, groups as ToolGroup[])) {
        expect(report.enforceable, `${arch}/${report.group}`).toBe(true);
        expect(report.strength, `${arch}/${report.group}`).toBe('soft');
        expect(report.escapeSurfaces, `${arch}/${report.group}`).toEqual([MEMBERLESS_ESCAPE_SURFACE]);
      }
      expect(checkToolPolicy(arch, { disallowedToolGroups: groups as ToolGroup[] }), arch).toBeUndefined();
    }
  });

  it('names the surface in the exact canon wording', () => {
    expect(MEMBERLESS_ESCAPE_SURFACE).toBe(
      'no member at this pin; a member added by a peer-SDK bump is not gated until the mapping names it',
    );
  });

  // ac-on-codex-denying-delegation-is-accept
  it('accepts a delegation deny on codex and reports it soft', () => {
    const [report] = probeToolGating('codex', ['delegation']);
    expect(report).toMatchObject({ group: 'delegation', enforceable: true, strength: 'soft' });
    expect(checkToolPolicy('codex', { disallowedToolGroups: ['delegation'] })).toBeUndefined();
  });

  it('reports the new claude-code groups soft, with the orchestration escape surface named', () => {
    for (const report of probeToolGating('claude-code', [...NEW_GROUPS, 'product-files'])) {
      expect(report.enforceable, report.group).toBe(true);
      expect(report.strength, report.group).toBe('soft');
      expect(report.escapeSurfaces, report.group).not.toContain(MEMBERLESS_ESCAPE_SURFACE);
    }
    const [orch] = probeToolGating('claude-code', ['orchestration']);
    expect(orch.escapeSurfaces.join(' ')).toMatch(/workflow or a remote trigger/);
    const [deleg] = probeToolGating('claude-code', ['delegation']);
    expect(deleg.escapeSurfaces.join(' ')).toMatch(/subagentsExclusive/);
    const [shell] = probeToolGating('claude-code', ['shell']);
    expect(shell.escapeSurfaces).toHaveLength(2);
  });

  it('refuses the new groups on an unknown architecture (no primitive, members unknown)', () => {
    for (const report of probeToolGating('does-not-exist', [...NEW_GROUPS, 'skills', 'product-files'])) {
      expect(report.strength).toBe('none');
    }
    expect(checkToolPolicy('does-not-exist', { disallowedToolGroups: ['orchestration'] })).toBeDefined();
  });

  // ac-a-requested-group-with-no-primitive-o
  it('still refuses a group that has members but no primitive, with no partial application', () => {
    const err = checkToolPolicy('codex', { disallowedToolGroups: ['shell', 'delegation', 'web'] });
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
    expect(err!.unenforceable).toEqual(['shell']);
    expect(err!.enforceable).toEqual([
      { group: 'web', strength: 'hard' },
      { group: 'delegation', strength: 'soft' },
    ]);
  });
});

describe('resolveDeniedGroups', () => {
  it('is a no-op when nothing is requested (backward compatible)', () => {
    expect(resolveDeniedGroups({})).toEqual({ groups: [], unknown: [], requested: false });
  });

  it('treats an explicit empty array as a request for nothing — the documented plan-mode opt-out', () => {
    expect(resolveDeniedGroups({ disallowedToolGroups: [] })).toEqual({
      groups: [],
      unknown: [],
      requested: false,
    });
  });

  it('desugars planMode into the preset', () => {
    expect(resolveDeniedGroups({ planMode: true }).groups).toEqual([...PLAN_MODE_DENY_GROUPS].sort(byCanonicalOrder));
  });

  // A preset can never be weakened by omitting its groups: the two sets are
  // UNIONED, not replaced.
  it('unions preset-derived and explicitly requested groups', () => {
    const { groups } = resolveDeniedGroups({ planMode: true, disallowedToolGroups: ['web'] });
    expect(new Set(groups)).toEqual(new Set(['file-write', 'shell', 'web']));
  });

  it('cannot be weakened by naming fewer groups than the preset', () => {
    const { groups } = resolveDeniedGroups({ planMode: true, disallowedToolGroups: ['file-write'] });
    expect(new Set(groups)).toEqual(new Set(['file-write', 'shell']));
  });

  it('collapses duplicates and ignores order', () => {
    const a = resolveDeniedGroups({ disallowedToolGroups: ['web', 'shell', 'web'] });
    const b = resolveDeniedGroups({ disallowedToolGroups: ['shell', 'web'] });
    expect(a.groups).toEqual(b.groups);
    expect(a.groups.length).toBe(2);
  });

  it('separates unknown strings instead of silently dropping them', () => {
    const { groups, unknown } = resolveDeniedGroups({
      disallowedToolGroups: ['shell', 'netwrok' as ToolGroup],
    });
    expect(groups).toEqual(['shell']);
    expect(unknown).toEqual(['netwrok']);
  });
});

describe('resolveDeniedGroups — keepToolGroups', () => {
  // ac-with-keeptoolgroups-set-every-group-o
  it('denies every group of ALL_TOOL_GROUPS not named in keepToolGroups', () => {
    const resolved = resolveDeniedGroups({ keepToolGroups: ['file-read', 'web'] });
    expect(resolved).toEqual({
      groups: ALL_TOOL_GROUPS.filter((g) => g !== 'file-read' && g !== 'web'),
      unknown: [],
      requested: true,
    });
  });

  it('denies product-files when keepToolGroups does not name it', () => {
    const keep = ALL_TOOL_GROUPS.filter((g) => g !== 'product-files');
    expect(resolveDeniedGroups({ keepToolGroups: keep }).groups).toEqual(['product-files']);
    expect(resolveDeniedGroups({ keepToolGroups: ['file-read', 'product-surface'] }).groups).toContain('product-files');
    expect(resolveDeniedGroups({ keepToolGroups: ['product-files'] }).groups).not.toContain('product-files');
  });

  it('denies every group for keepToolGroups: [] — the empty-array asymmetry', () => {
    expect(resolveDeniedGroups({ keepToolGroups: [] })).toEqual({
      groups: [...ALL_TOOL_GROUPS],
      unknown: [],
      requested: true,
    });
    // …while an empty disallowedToolGroups stays a no-op.
    expect(resolveDeniedGroups({ disallowedToolGroups: [] }).requested).toBe(false);
  });

  it('denies nothing when every group is kept, but still counts as a request', () => {
    expect(resolveDeniedGroups({ keepToolGroups: [...ALL_TOOL_GROUPS] })).toEqual({
      groups: [],
      unknown: [],
      requested: true,
    });
  });

  // ac-a-group-named-in-both-keeptoolgroups
  it('denies a group named in both keepToolGroups and disallowedToolGroups', () => {
    const { groups } = resolveDeniedGroups({
      keepToolGroups: ['shell', 'file-read'],
      disallowedToolGroups: ['shell'],
    });
    expect(groups).toContain('shell');
    expect(groups).not.toContain('file-read');
  });

  it('cannot re-admit a preset group', () => {
    const { groups } = resolveDeniedGroups({ planMode: true, keepToolGroups: [...ALL_TOOL_GROUPS] });
    expect(groups).toEqual(['shell', 'file-write']);
  });

  it('collapses duplicates and ignores order in keepToolGroups', () => {
    const a = resolveDeniedGroups({ keepToolGroups: ['web', 'shell', 'web'] });
    const b = resolveDeniedGroups({ keepToolGroups: ['shell', 'web'] });
    expect(a).toEqual(b);
    expect(a.groups).toHaveLength(ALL_TOOL_GROUPS.length - 2);
  });

  it('collects an unknown string in keepToolGroups instead of dropping it', () => {
    const { unknown } = resolveDeniedGroups({ keepToolGroups: ['web', 'netwrok' as ToolGroup] });
    expect(unknown).toEqual(['netwrok']);
  });

  it('reports unknown strings from both fields, each once', () => {
    const { unknown } = resolveDeniedGroups({
      disallowedToolGroups: ['sehll' as ToolGroup],
      keepToolGroups: ['sehll' as ToolGroup, 'webb' as ToolGroup],
    });
    expect(unknown).toEqual(['sehll', 'webb']);
  });
});

describe('probeToolGating', () => {
  it('collapses duplicates', () => {
    expect(probeToolGating('gemini', ['web', 'web'])).toHaveLength(1);
  });

  it('returns one record per requested group (plus shell ⇒ skills)', () => {
    const out = probeToolGating('gemini', ['shell', 'web']);
    expect(out.map((r) => r.group)).toEqual(['shell', 'web', 'skills']);
    expect(out[0].impliedBy).toBeUndefined();
    expect(out[1].impliedBy).toBeUndefined();
  });

  it('collapses duplicates without duplicating impliedBy', () => {
    const out = probeToolGating('claude-code', ['shell', 'shell']);
    expect(out.map((r) => r.group)).toEqual(['shell', 'skills', 'orchestration']);
    expect(out[1].impliedBy).toEqual(['shell']);
    expect(out[2].impliedBy).toEqual(['shell']);
  });

  it('reports `delegation` per adapter: soft on claude-code and gemini, hard on opencode, memberless soft on codex', () => {
    const strength = (arch: string) => probeToolGating(arch, ['delegation'])[0].strength;
    expect(strength('claude-code')).toBe('soft');
    expect(strength('gemini')).toBe('soft');
    expect(strength('opencode')).toBe('hard');
    expect(strength('codex')).toBe('soft');
    expect(checkToolPolicy('codex', { disallowedToolGroups: ['delegation'] })).toBeUndefined();
  });

  it('keeps delegation out of the plan-mode preset', () => {
    expect(PLAN_MODE_DENY_GROUPS).toEqual(['file-write', 'shell']);
    expect(resolveDeniedGroups({ planMode: true }).groups).not.toContain('delegation');
  });

  it('names the gemini file-read laundering route through the SDK\'s own subagents', () => {
    const [report] = probeToolGating('gemini', ['file-read']);
    expect(report.escapeSurfaces.join(' ')).toMatch(/codebase_investigator/);
  });

  it('reports codex shell and file-read as unenforceable (no primitive at all)', () => {
    for (const group of ['shell', 'file-read'] as const) {
      const [report] = probeToolGating('codex', [group]);
      expect(report.enforceable).toBe(false);
      expect(report.strength).toBe('none');
    }
  });

  it('reports codex file-write and web as hard (OS posture / SDK toggle)', () => {
    for (const group of ['file-write', 'web'] as const) {
      const [report] = probeToolGating('codex', [group]);
      expect(report.enforceable).toBe(true);
      expect(report.strength).toBe('hard');
    }
  });

  it('caps every mapped gemini group at soft — excludeTools has no allow-list counterpart', () => {
    for (const report of probeToolGating('gemini', [...ALL_TOOL_GROUPS])) {
      expect(report.strength).toBe('soft');
      expect(report.escapeSurfaces.length).toBeGreaterThan(0);
    }
  });

  it('reports opencode as hard for every group with members (server-side refusal, verified buckets)', () => {
    const requested = probeToolGating('opencode', ['shell', 'file-read', 'file-write', 'web', 'delegation']).filter(
      (r) => r.impliedBy === undefined,
    );
    expect(requested).toHaveLength(5);
    for (const report of requested) {
      expect(report.strength).toBe('hard');
    }
  });

  it('reports claude-code as soft across the board — a catalog gate is not a sandbox', () => {
    for (const report of probeToolGating('claude-code', [...ALL_TOOL_GROUPS])) {
      expect(report.strength).toBe('soft');
    }
  });

  it('unknown architectures fall back to no enforcement', () => {
    for (const report of probeToolGating('does-not-exist', [...ALL_TOOL_GROUPS])) {
      expect(report.enforceable).toBe(false);
      expect(report.strength).toBe('none');
    }
  });

  // The invariant that makes the strength axis trustworthy: a documented hole
  // means the gate is a model-behaviour gate at best, never a sandbox.
  it('never reports a group as hard when it has a documented escape surface', () => {
    for (const arch of [...ADAPTERS, 'claude-code-ollama', 'opencode-openrouter']) {
      for (const report of probeToolGating(arch, [...ALL_TOOL_GROUPS])) {
        if (report.escapeSurfaces.length > 0) {
          expect(report.strength, `${arch}/${report.group}`).not.toBe('hard');
        }
      }
    }
  });

  it('names the surface rather than merely flagging it', () => {
    for (const report of probeToolGating('gemini', ALL_BUT_SKILLS)) {
      for (const surface of report.escapeSurfaces) {
        expect(typeof surface).toBe('string');
        expect(surface.length).toBeGreaterThan(20);
      }
    }
  });
});

describe('probeToolGating — adapter-local implications (impliedBy)', () => {
  // ac-probetoolgating-on-claude-code-return
  it('on claude-code returns an orchestration record whose impliedBy names the requested group', () => {
    for (const group of ['delegation', 'shell', 'file-read', 'file-write', 'web'] as const) {
      const out = probeToolGating('claude-code', [group]).filter(
        (r) => r.group !== 'skills' && r.group !== 'product-files',
      );
      expect(out.map((r) => r.group), group).toEqual([group, 'orchestration']);
      expect(out[0].impliedBy, group).toBeUndefined();
      expect(out[1], group).toMatchObject({
        group: 'orchestration',
        enforceable: true,
        strength: 'soft',
        impliedBy: [group],
      });
    }
  });

  it('names every implying group, in request order, after the requested records', () => {
    const out = probeToolGating('claude-code', ['web', 'product-surface', 'shell']);
    expect(out.map((r) => r.group)).toEqual(['web', 'product-surface', 'shell', 'skills', 'orchestration']);
    expect(out[4].impliedBy).toEqual(['web', 'shell']);
  });

  it('implies orchestration from subagentsExclusive through the optional third argument', () => {
    expect(probeToolGating('claude-code', [], { subagentsExclusive: true })).toEqual([
      expect.objectContaining({ group: 'orchestration', impliedBy: ['subagentsExclusive'] }),
    ]);
    const [, orch] = probeToolGating('claude-code', ['delegation'], { subagentsExclusive: true });
    expect(orch.impliedBy).toEqual(['delegation', 'subagentsExclusive']);
  });

  it('applies to the whole claude-code family', () => {
    for (const arch of ['claude-code-ollama', 'claude-code-minimax']) {
      expect(probeToolGating(arch, ['web']).map((r) => r.group), arch).toEqual(['web', 'orchestration']);
    }
  });

  it('adds no implied orchestration record when orchestration is requested itself', () => {
    const out = probeToolGating('claude-code', ['shell', 'orchestration'], { subagentsExclusive: true });
    expect(out.map((r) => r.group)).toEqual(['shell', 'orchestration', 'skills']);
    expect(out.filter((r) => r.impliedBy !== undefined).map((r) => r.group)).toEqual(['skills']);
  });

  it('implies nothing on claude-code from skills, product-surface, mcp-resources or an empty request', () => {
    expect(probeToolGating('claude-code', ['skills', 'product-surface', 'mcp-resources'])).toHaveLength(3);
    expect(probeToolGating('claude-code', [])).toEqual([]);
    expect(probeToolGating('claude-code', [], { subagentsExclusive: false })).toEqual([]);
  });

  it('on opencode reports delegation implied by file-read, hard', () => {
    for (const arch of ['opencode', 'opencode-openrouter']) {
      const out = probeToolGating(arch, ['file-read']);
      expect(out.map((r) => r.group), arch).toEqual(['file-read', 'delegation']);
      expect(out[1], arch).toMatchObject({ enforceable: true, strength: 'hard', impliedBy: ['file-read'] });
    }
    // Requested explicitly, delegation is a plain record.
    const both = probeToolGating('opencode', ['file-read', 'delegation']);
    expect(both).toHaveLength(2);
    expect(both.every((r) => r.impliedBy === undefined)).toBe(true);
    // Beside shell ⇒ skills, only file-read implies anything on opencode;
    // subagentsExclusive does not.
    expect(probeToolGating('opencode', ['file-write', 'web'], { subagentsExclusive: true })).toHaveLength(2);
  });

  it('carries no adapter-local implication on codex, gemini or an unknown architecture', () => {
    for (const arch of ['codex', 'gemini', 'does-not-exist']) {
      const out = probeToolGating(arch, ['file-read', 'web'], { subagentsExclusive: true });
      expect(out.map((r) => r.group), arch).toEqual(['file-read', 'web']);
    }
  });

  it('keeps implied records out of the pre-dispatch error', () => {
    const err = checkToolPolicy('opencode', { disallowedToolGroups: ['file-read', 'sehll' as ToolGroup] });
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
    expect(err!.enforceable).toEqual([{ group: 'file-read', strength: 'hard' }]);
    expect(checkToolPolicy('claude-code', { disallowedToolGroups: ['web'] })).toBeUndefined();
  });
});

describe('probeToolGating — a file deny implies product-files on claude-code (D18)', () => {
  const CLAUDE_FAMILY = ['claude-code', 'claude-code-ollama', 'claude-code-minimax'];
  const scoped = { allowedPaths: ['/work/scope'] };

  // ac: probeToolGating on claude-code with only file-read denied
  it('with only file-read denied returns a product-files record whose impliedBy is [\'file-read\']', () => {
    for (const arch of CLAUDE_FAMILY) {
      const out = probeToolGating(arch, ['file-read']);
      expect(out.map((r) => r.group), arch).toEqual(['file-read', 'orchestration', 'product-files']);
      expect(out[2], arch).toMatchObject({
        group: 'product-files',
        enforceable: true,
        strength: 'soft',
        impliedBy: ['file-read'],
      });
    }
  });

  it('with only file-write denied names file-write', () => {
    const record = probeToolGating('claude-code', ['file-write']).find((r) => r.group === 'product-files');
    expect(record?.impliedBy).toEqual(['file-write']);
  });

  it('lists file-read before file-write whatever the request order', () => {
    for (const requested of [
      ['file-read', 'file-write'],
      ['file-write', 'file-read'],
    ] as ToolGroup[][]) {
      const record = probeToolGating('claude-code', requested).find((r) => r.group === 'product-files');
      expect(record?.impliedBy, requested.join()).toEqual(['file-read', 'file-write']);
    }
  });

  it('is implied by nothing else: not shell, web, delegation nor subagentsExclusive', () => {
    for (const group of ['shell', 'web', 'delegation', 'skills', 'product-surface', 'mcp-resources'] as const) {
      const out = probeToolGating('claude-code', [group], { subagentsExclusive: true });
      expect(out.map((r) => r.group), group).not.toContain('product-files');
    }
    expect(probeToolGating('claude-code', [], { subagentsExclusive: true }).map((r) => r.group)).toEqual([
      'orchestration',
    ]);
  });

  it('adds no implied record when product-files is requested itself', () => {
    const out = probeToolGating('claude-code', ['file-read', 'product-files']);
    expect(out.filter((r) => r.group === 'product-files')).toHaveLength(1);
    expect(out.find((r) => r.group === 'product-files')!.impliedBy).toBeUndefined();
  });

  it('runs even when orchestration is requested itself', () => {
    const out = probeToolGating('claude-code', ['orchestration', 'file-write']);
    expect(out.map((r) => r.group)).toEqual(['orchestration', 'file-write', 'product-files']);
    expect(out[2].impliedBy).toEqual(['file-write']);
  });

  it('the plan-mode preset implies product-files by file-write, beside skills and orchestration', () => {
    const { groups } = resolveDeniedGroups({ planMode: true });
    const out = probeToolGating('claude-code', groups);
    expect(out.find((r) => r.group === 'product-files')?.impliedBy).toEqual(['file-write']);
    expect(out.find((r) => r.group === 'skills')?.impliedBy).toEqual(['shell']);
    expect(out.find((r) => r.group === 'orchestration')?.impliedBy).toEqual(['shell', 'file-write']);
    expect(out.map((r) => r.group)).not.toContain('product-surface');
  });

  it('under soft path-scope reports product-files denied by the file deny, not hidden', () => {
    const out = probeToolGating('claude-code', ['file-write'], { pathScope: 'soft', pathFields: ['allowedPaths'] });
    const records = out.filter((r) => r.group === 'product-files');
    expect(records).toHaveLength(1);
    expect(records[0].impliedBy).toEqual(['file-write']);
    const hiding = resolvePathScopeHiding('claude-code', ['file-write'], { pathScope: 'soft' });
    expect(hiding.denied).toContain('product-files');
    expect(hiding.hidden.map((h) => h.group)).not.toContain('product-files');
  });

  it('a keepToolGroups complement leaving out file-write denies product-files instead of refusing', () => {
    const keep = ALL_TOOL_GROUPS.filter((g) => g !== 'file-write');
    for (const pathScope of ['soft', 'hard'] as const) {
      const params = {
        ...scoped,
        keepToolGroups: keep,
        autoApproveTools: ['Bash', 'Skill', 'Workflow'],
      };
      expect(checkToolPolicy('claude-code', params, { pathScope }), pathScope).toBeUndefined();
    }
  });

  it('keeping product-files, file-read and file-write under path-scope with no restoration refuses', () => {
    for (const pathScope of ['soft', 'hard'] as const) {
      const err = checkToolPolicy(
        'claude-code',
        { ...scoped, keepToolGroups: ['product-files', 'file-read', 'file-write'] },
        { pathScope },
      );
      expect(err, pathScope).toBeInstanceOf(AdapterToolPolicyError);
      expect(err!.message, pathScope).toContain('`product-files`');
    }
  });

  it('implies nothing of the kind on codex, opencode or gemini', () => {
    for (const arch of ['codex', 'opencode', 'opencode-openrouter', 'gemini']) {
      const out = probeToolGating(arch, ['file-read', 'file-write']);
      expect(out.map((r) => r.group), arch).not.toContain('product-files');
    }
  });
});

describe('path-scope hiding and autoApproveTools restoration (M15 L2)', () => {
  const CLAUDE_FAMILY = ['claude-code', 'claude-code-ollama', 'claude-code-minimax'];

  it('hides per architecture and post-degradation strength', () => {
    for (const arch of CLAUDE_FAMILY) {
      expect(pathScopeHiddenGroups(arch, 'soft'), arch).toEqual(['shell', 'skills', 'orchestration', 'product-files']);
      expect(pathScopeHiddenGroups(arch, 'hard'), arch).toEqual(['orchestration', 'product-files']);
      expect(pathScopeHiddenGroups(arch, 'none'), arch).toEqual([]);
      expect(pathScopeHiddenGroups(arch, undefined), arch).toEqual([]);
    }
    expect(pathScopeHiddenGroups('gemini', 'soft')).toEqual(['shell', 'skills']);
    expect(pathScopeHiddenGroups('gemini', 'hard')).toEqual([]);
    for (const arch of ['codex', 'opencode', 'opencode-openrouter', 'does-not-exist']) {
      for (const strength of ['soft', 'hard', 'none'] as const) {
        expect(pathScopeHiddenGroups(arch, strength), `${arch}/${strength}`).toEqual([]);
      }
    }
  });

  it('returns its records synchronously, before any dispatch', () => {
    const out = probeToolGating('claude-code', [], { pathScope: 'soft', pathFields: ['allowedPaths'] });
    expect(Array.isArray(out)).toBe(true);
    expect(out).not.toBeInstanceOf(Promise);
  });

  it('reports a hidden group with impliedBy naming the path field(s)', () => {
    const soft = probeToolGating('claude-code', [], { pathScope: 'soft', pathFields: ['allowedPaths'] });
    expect(soft.map((r) => r.group)).toEqual(['shell', 'skills', 'orchestration', 'product-files']);
    for (const r of soft) {
      expect(r, r.group).toMatchObject({ enforceable: true, strength: 'soft', impliedBy: ['allowedPaths'] });
      expect(r.restoredBy, r.group).toBeUndefined();
    }
    const both = probeToolGating('claude-code', [], {
      pathScope: 'hard',
      pathFields: ['allowedPaths', 'disallowedPaths', 'allowedPaths'],
    });
    expect(both).toEqual([
      expect.objectContaining({ group: 'orchestration', impliedBy: ['allowedPaths', 'disallowedPaths'] }),
      expect.objectContaining({ group: 'product-files', impliedBy: ['allowedPaths', 'disallowedPaths'] }),
    ]);
    const gemini = probeToolGating('gemini', [], { pathScope: 'soft', pathFields: ['disallowedPaths'] });
    expect(gemini).toEqual([
      expect.objectContaining({ group: 'shell', strength: 'soft', impliedBy: ['disallowedPaths'] }),
      expect.objectContaining({ group: 'skills', strength: 'soft', impliedBy: ['disallowedPaths'] }),
    ]);
  });

  it('hides product-files on claude-code at soft and at hard, its record naming the path field', () => {
    for (const pathScope of ['soft', 'hard'] as const) {
      const out = probeToolGating('claude-code', [], { pathScope, pathFields: ['disallowedPaths'] });
      const record = out.find((r) => r.group === 'product-files');
      expect(record, pathScope).toMatchObject({
        group: 'product-files',
        enforceable: true,
        strength: 'soft',
        impliedBy: ['disallowedPaths'],
      });
      expect(resolvePathScopeHiding('claude-code', [], { pathScope }).hidden.map((h) => h.group), pathScope).toContain(
        'product-files',
      );
    }
  });

  it('reports nothing hidden without a confirmed strength, and leaves the two-argument form unchanged', () => {
    expect(probeToolGating('claude-code', [], { pathScope: 'none', pathFields: ['allowedPaths'] })).toEqual([]);
    expect(probeToolGating('claude-code', ['web'], { pathFields: ['allowedPaths'] })).toEqual(
      probeToolGating('claude-code', ['web']),
    );
    for (const arch of ['codex', 'opencode', 'does-not-exist']) {
      expect(probeToolGating(arch, [], { pathScope: 'hard', pathFields: ['allowedPaths'] }), arch).toEqual([]);
    }
  });

  it('orders records: requested, then implied, then hidden', () => {
    const out = probeToolGating('claude-code', ['web', 'web'], { pathScope: 'soft', pathFields: ['allowedPaths'] });
    // web implies orchestration on claude-code (layer 1), so orchestration is denied, not hidden.
    expect(out.map((r) => r.group)).toEqual(['web', 'orchestration', 'shell', 'skills', 'product-files']);
    expect(out[1].impliedBy).toEqual(['web']);
    expect(out[2].impliedBy).toEqual(['allowedPaths']);
    expect(out[3].impliedBy).toEqual(['allowedPaths']);
    expect(out[4].impliedBy).toEqual(['allowedPaths']);
  });

  it('never reports a layer-1-denied group as hidden', () => {
    // planMode denies shell and file-write; shell ⇒ skills and the orchestration
    // implication deny the rest of what soft path-scope would hide.
    const { groups } = resolveDeniedGroups({ planMode: true, keepToolGroups: ['shell'] });
    const out = probeToolGating('claude-code', groups, { pathScope: 'soft', pathFields: ['allowedPaths'] });
    const pathRecords = out.filter((r) => r.impliedBy?.includes('allowedPaths'));
    expect(pathRecords).toEqual([]);
    for (const group of ['shell', 'skills', 'orchestration'] as const) {
      expect(out.filter((r) => r.group === group), group).toHaveLength(1);
    }
    // On gemini an explicit shell deny takes both groups soft path-scope would
    // hide: shell itself, and skills through shell ⇒ skills.
    const shellDenied = probeToolGating('gemini', ['shell'], { pathScope: 'soft', pathFields: ['allowedPaths'] });
    expect(shellDenied.map((r) => r.group)).toEqual(['shell', 'skills']);
    expect(shellDenied[0].impliedBy).toBeUndefined();
  });

  it('fires no implication from hiding', () => {
    // On gemini skills is hidden by its own reach class, not implied by the
    // hidden shell; on claude-code hiding does not imply orchestration.
    const gemini = probeToolGating('gemini', [], { pathScope: 'soft', pathFields: ['allowedPaths'] });
    expect(gemini.map((r) => r.group)).toEqual(['shell', 'skills']);
    expect(gemini[1].impliedBy).toEqual(['allowedPaths']);
    const hard = probeToolGating('claude-code', ['product-surface'], { pathScope: 'hard', pathFields: ['allowedPaths'] });
    expect(hard.map((r) => r.group)).toEqual(['product-surface', 'orchestration', 'product-files']);
    expect(hard[1].impliedBy).toEqual(['allowedPaths']);
    expect(hard[2].impliedBy).toEqual(['allowedPaths']);
    expect(resolvePathScopeHiding('gemini', [], { pathScope: 'soft' }).denied).toEqual([]);
  });

  it('carries restoredBy on a hidden group whose identifiers autoApproveTools restored', () => {
    const out = probeToolGating('claude-code', [], {
      pathScope: 'soft',
      pathFields: ['allowedPaths'],
      autoApproveTools: ['Bash', 'mcp__srv__tool', 'Bash', 'Read'],
    });
    const shell = out.find((r) => r.group === 'shell')!;
    expect(shell.restoredBy).toEqual({ field: 'autoApproveTools', tools: ['Bash'] });
    expect(shell.impliedBy).toEqual(['allowedPaths']);
    // The siblings stay hidden; the other hidden groups carry no restoredBy.
    expect(out.find((r) => r.group === 'skills')!.restoredBy).toBeUndefined();
    expect(out.find((r) => r.group === 'orchestration')!.restoredBy).toBeUndefined();
  });

  it('restores single identifiers only, never siblings', () => {
    const hiding = resolvePathScopeHiding('claude-code', [], {
      pathScope: 'soft',
      autoApproveTools: ['Skill', 'Monitor', 'WebFetch'],
    });
    expect(hiding.hidden).toEqual([
      { group: 'shell', restored: ['Monitor'] },
      { group: 'skills', restored: ['Skill'] },
      { group: 'orchestration', restored: [] },
      { group: 'product-files', restored: [] },
    ]);
    expect(hiding.restored).toEqual(['Monitor', 'Skill']);
    expect(hiding.restored).not.toContain('Bash');
    expect(hiding.restored).not.toContain('WebFetch');
  });

  it('never restores anything a layer-1 deny removed', () => {
    const out = probeToolGating('claude-code', ['shell'], {
      pathScope: 'soft',
      pathFields: ['allowedPaths'],
      autoApproveTools: ['Bash', 'Skill', 'Workflow'],
    });
    // shell denied, skills and orchestration implied: only product-files is
    // hidden, and nothing a deny removed is restored.
    expect(out.map((r) => r.group)).toEqual(['shell', 'skills', 'orchestration', 'product-files']);
    expect(out.every((r) => r.restoredBy === undefined)).toBe(true);
    const hiding = resolvePathScopeHiding('claude-code', ['shell'], {
      pathScope: 'soft',
      autoApproveTools: ['Bash', 'Skill', 'Workflow'],
    });
    expect(hiding.denied).toEqual(['shell', 'skills', 'orchestration']);
    expect(hiding.hidden).toEqual([{ group: 'product-files', restored: [] }]);
    expect(hiding.restored).toEqual([]);
  });

  it('keeps the claude-code restoration table equal to the adapter group table for every hideable group', async () => {
    const { CLAUDE_CODE_TOOL_GROUPS } = await import('./adapters/claude-code.js');
    const hideable = [...new Set([...pathScopeHiddenGroups('claude-code', 'soft'), ...pathScopeHiddenGroups('claude-code', 'hard')])];
    expect(Object.keys(CLAUDE_CODE_RESTORABLE_IDENTIFIERS).sort()).toEqual([...hideable].sort());
    for (const group of hideable) {
      expect(CLAUDE_CODE_RESTORABLE_IDENTIFIERS[group], group).toEqual(CLAUDE_CODE_TOOL_GROUPS[group]);
    }
  });

  it('restores nothing on gemini, which has no auto-approval primitive', () => {
    const [shell] = probeToolGating('gemini', [], {
      pathScope: 'soft',
      pathFields: ['allowedPaths'],
      autoApproveTools: ['run_shell_command'],
    });
    expect(shell.group).toBe('shell');
    expect(shell.restoredBy).toBeUndefined();
  });
});

describe('checkToolPolicy — kept-but-hidden refusal (M18 rule 4)', () => {
  const scoped = { allowedPaths: ['/work/scope'] };

  it('refuses a kept group path-scope hides when autoApproveTools restores none of it', () => {
    const err = checkToolPolicy('claude-code', { ...scoped, keepToolGroups: ['shell', 'skills'] }, { pathScope: 'soft' });
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
    expect(err!.unenforceable).toEqual([]);
    expect(err!.unknownGroups).toEqual([]);
    expect(err!.message).toContain('cannot keep `shell`, `skills`');
    expect(err!.message).toContain('leave it out of `keepToolGroups`');
    expect(err!.message).toContain('through `autoApproveTools`');
  });

  it('fires on disallowedPaths alone, too', () => {
    const err = checkToolPolicy(
      'claude-code',
      { disallowedPaths: ['/work/secret'], keepToolGroups: ['shell', 'skills'] },
      { pathScope: 'soft' },
    );
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
  });

  it('on claude-code soft, keeping shell and skills needs one identifier of each restored', () => {
    const onlyBash = checkToolPolicy(
      'claude-code',
      { ...scoped, keepToolGroups: ['shell', 'skills'], autoApproveTools: ['Bash'] },
      { pathScope: 'soft' },
    );
    expect(onlyBash).toBeInstanceOf(AdapterToolPolicyError);
    expect(onlyBash!.message).toContain('cannot keep `skills`');
    expect(onlyBash!.message).not.toContain('`shell`');

    expect(
      checkToolPolicy(
        'claude-code',
        { ...scoped, keepToolGroups: ['shell', 'skills'], autoApproveTools: ['Bash', 'Skill'] },
        { pathScope: 'soft' },
      ),
    ).toBeUndefined();
  });

  it('one restored identifier of a group suffices', () => {
    expect(
      checkToolPolicy(
        'claude-code',
        { ...scoped, keepToolGroups: ['shell', 'skills'], autoApproveTools: ['TaskStop', 'Skill'] },
        { pathScope: 'soft' },
      ),
    ).toBeUndefined();
  });

  it('is judged on the strength after degradation', () => {
    const params = { ...scoped, keepToolGroups: ['shell', 'skills'] as ToolGroup[] };
    // Hard hides only orchestration, which the complement already denies here
    // (file-read etc. imply it on claude-code).
    expect(checkToolPolicy('claude-code', params, { pathScope: 'hard' })).toBeUndefined();
    expect(checkToolPolicy('claude-code', params, { pathScope: 'soft' })).toBeInstanceOf(AdapterToolPolicyError);
    expect(checkToolPolicy('claude-code', params, { pathScope: 'none' })).toBeUndefined();
    expect(checkToolPolicy('claude-code', params)).toBeUndefined();
  });

  it('under hard, a kept orchestration refuses unless an orchestration identifier is restored', () => {
    const keepAll = { ...scoped, keepToolGroups: [...ALL_TOOL_GROUPS] };
    const err = checkToolPolicy('claude-code', keepAll, { pathScope: 'hard' });
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
    expect(err!.message).toContain('`orchestration`');
    expect(err!.message).toContain('`product-files`');
    expect(
      checkToolPolicy('claude-code', { ...keepAll, autoApproveTools: ['Workflow', 'Artifact'] }, { pathScope: 'hard' }),
    ).toBeUndefined();
  });

  it('does not fire for a kept group layer 1 denies through subagentsExclusive', () => {
    const defs: SubagentDefinition[] = [{ name: 'helper', description: 'd', prompt: 'p' }];
    expect(
      checkToolPolicy(
        'claude-code',
        {
          ...scoped,
          keepToolGroups: ALL_TOOL_GROUPS.filter((g) => g !== 'product-files'),
          subagentsExclusive: true,
          subagents: defs,
        },
        { pathScope: 'hard' },
      ),
    ).toBeUndefined();
  });

  it('does not fire without a declared path field', () => {
    const keep = { keepToolGroups: ['shell', 'skills'] as ToolGroup[] };
    expect(checkToolPolicy('claude-code', keep, { pathScope: 'soft' })).toBeUndefined();
    expect(checkToolPolicy('claude-code', { ...keep, allowedPaths: [] }, { pathScope: 'soft' })).toBeUndefined();
  });

  it('does not fire for disallowedToolGroups alone, nor with both fields absent', () => {
    expect(checkToolPolicy('claude-code', { ...scoped, disallowedToolGroups: ['web'] }, { pathScope: 'soft' })).toBeUndefined();
    expect(checkToolPolicy('claude-code', scoped, { pathScope: 'soft' })).toBeUndefined();
    expect(checkToolPolicy('gemini', scoped, { pathScope: 'soft' })).toBeUndefined();
  });

  it('keepToolGroups: [\'shell\'] + planMode + soft proceeds on claude-code: the preset denies shell in layer 1', () => {
    expect(
      checkToolPolicy('claude-code', { ...scoped, planMode: true, keepToolGroups: ['shell'] }, { pathScope: 'soft' }),
    ).toBeUndefined();
  });

  it('keepToolGroups: [\'skills\'] denies skills through shell ⇒ skills instead of refusing', () => {
    const params = { ...scoped, keepToolGroups: ['skills'] as ToolGroup[] };
    expect(checkToolPolicy('claude-code', params, { pathScope: 'soft' })).toBeUndefined();

    const { groups } = resolveDeniedGroups(params);
    const reports = probeToolGating('claude-code', groups, { pathScope: 'soft', pathFields: ['allowedPaths'] });
    const skills = reports.filter((r) => r.group === 'skills');
    expect(skills).toHaveLength(1);
    expect(skills[0].impliedBy).toEqual(['shell']);
    expect(skills[0].restoredBy).toBeUndefined();
  });

  it('gemini cannot restore: a kept-but-hidden shell always refuses, and the message offers only dropping it', () => {
    const params = { ...scoped, keepToolGroups: ['shell', 'skills'] as ToolGroup[] };
    for (const autoApproveTools of [undefined, ['run_shell_command']]) {
      const err = checkToolPolicy(
        'gemini',
        { ...params, ...(autoApproveTools ? { autoApproveTools } : {}) },
        { pathScope: 'soft' },
      );
      expect(err).toBeInstanceOf(AdapterToolPolicyError);
      expect(err!.unenforceable).toEqual([]);
      expect(err!.message).toContain('cannot keep `shell`');
      expect(err!.message).toContain('dropping the group is the only way out');
      expect(err!.message).not.toContain('restore the identifiers you want');
    }
  });

  it('adapters that hide nothing never refuse on rule 4', () => {
    const keepAll = { ...scoped, keepToolGroups: [...ALL_TOOL_GROUPS] };
    expect(checkToolPolicy('opencode', keepAll, { pathScope: 'soft' })).toBeUndefined();
    expect(checkToolPolicy('codex', keepAll, { pathScope: 'hard' })).toBeUndefined();
    expect(checkToolPolicy('gemini', keepAll, { pathScope: 'hard' })).toBeUndefined();
  });
});

describe('checkToolPolicy (the pre-dispatch gate)', () => {
  it('permits a run that requested nothing', () => {
    for (const arch of ADAPTERS) expect(checkToolPolicy(arch, {})).toBeUndefined();
  });

  it('permits every enforceable group', () => {
    expect(checkToolPolicy('opencode', { disallowedToolGroups: ALL_BUT_SKILLS })).toBeUndefined();
    expect(checkToolPolicy('claude-code', { disallowedToolGroups: [...ALL_TOOL_GROUPS] })).toBeUndefined();
  });

  it('refuses a group with no primitive, carrying which ones', () => {
    const err = checkToolPolicy('codex', { disallowedToolGroups: ['shell', 'web'] });
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
    expect(err!.unenforceable).toEqual(['shell']);
    expect(err!.enforceable).toEqual([{ group: 'web', strength: 'hard' }]);
  });

  // No partial application: the refusal is total, so the caller can never run
  // with only some of the requested policy in force.
  it('refuses the whole run rather than applying the enforceable remainder', () => {
    const err = checkToolPolicy('codex', { disallowedToolGroups: ['file-write', 'shell'] });
    expect(err).toBeDefined();
    expect(err!.enforceable.map((e) => e.group)).toEqual(['file-write']);
  });

  it('refuses an unknown group string rather than dropping it', () => {
    const err = checkToolPolicy('opencode', {
      disallowedToolGroups: ['shell', 'sehll' as ToolGroup],
    });
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
    expect(err!.unknownGroups).toEqual(['sehll']);
  });

  // planMode desugars into ['file-write','shell'], and codex has no shell
  // primitive — so plan mode refuses there instead of silently delivering a
  // read-only sandbox with a live shell.
  it('makes planMode refuse on codex', () => {
    const err = checkToolPolicy('codex', { planMode: true });
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
    expect(err!.unenforceable).toEqual(['shell']);
  });

  it('lets planMode through on the adapters that can enforce it', () => {
    for (const arch of ['claude-code', 'opencode', 'gemini']) {
      expect(checkToolPolicy(arch, { planMode: true })).toBeUndefined();
    }
  });

  // ac-an-unknown-group-string-in-keeptoolgr
  it('refuses an unknown group string in keepToolGroups', () => {
    for (const arch of ADAPTERS) {
      const err = checkToolPolicy(arch, {
        keepToolGroups: [...ALL_TOOL_GROUPS, 'netwrok' as ToolGroup],
      });
      expect(err, arch).toBeInstanceOf(AdapterToolPolicyError);
      expect(err!.unknownGroups, arch).toEqual(['netwrok']);
    }
  });

  it('gates the keepToolGroups complement: codex refuses a keep-list without shell and file-read', () => {
    const err = checkToolPolicy('codex', { keepToolGroups: ['web'] });
    expect(err).toBeInstanceOf(AdapterToolPolicyError);
    expect(err!.unenforceable).toEqual(['shell', 'file-read']);
  });

  it('lets a codex keep-list through when it keeps shell and file-read', () => {
    expect(checkToolPolicy('codex', { keepToolGroups: ['shell', 'file-read'] })).toBeUndefined();
  });

  it('lets keepToolGroups: [] through on claude-code, which can enforce every group', () => {
    expect(checkToolPolicy('claude-code', { keepToolGroups: [] })).toBeUndefined();
  });

  it('refuses everything on an unknown architecture (safe default)', () => {
    expect(checkToolPolicy('does-not-exist', { disallowedToolGroups: ['web'] })).toBeDefined();
  });
});

describe('AdapterToolPolicyError', () => {
  const err = checkToolPolicy('codex', { planMode: true })!;

  it('is distinguishable by a name that survives serialization', () => {
    expect(err.name).toBe('AdapterToolPolicyError');
    expect(JSON.parse(JSON.stringify(err)).name).toBe('AdapterToolPolicyError');
  });

  it('carries the adapter and the groups through toJSON', () => {
    const json = err.toJSON();
    expect(json.adapter).toBe('codex');
    expect(json.unenforceable).toEqual(['shell']);
    expect(json.enforceable).toEqual([{ group: 'file-write', strength: 'hard' }]);
  });

  it('names the unenforceable group in the human-readable message', () => {
    expect(err.message).toContain('shell');
    expect(err.message).toContain('codex');
  });
});

describe('checkToolPolicy — subagentsExclusive (M06 definitions-only delegation)', () => {
  const defs: SubagentDefinition[] = [{ name: 'reviewer', description: 'reviews code', prompt: 'You review.' }];
  const CLAUDE_FAMILY = ['claude-code', 'claude-code-ollama', 'claude-code-minimax'];
  const NO_DEFINITION_ADAPTERS = ['codex', 'opencode', 'opencode-openrouter', 'gemini'];

  it('plays no part when absent or false', () => {
    for (const arch of [...CLAUDE_FAMILY, ...NO_DEFINITION_ADAPTERS]) {
      expect(checkToolPolicy(arch, { subagents: defs }), arch).toBeUndefined();
      expect(checkToolPolicy(arch, { subagentsExclusive: false }), arch).toBeUndefined();
      expect(checkToolPolicy(arch, { subagentsExclusive: false, subagents: [] }), arch).toBeUndefined();
    }
  });

  // ac-subagentsexclusive-true-with-no-subag
  it('refuses true with no definitions — absent or empty — on every adapter', () => {
    for (const arch of [...CLAUDE_FAMILY, ...NO_DEFINITION_ADAPTERS]) {
      for (const subagents of [undefined, []]) {
        const err = checkToolPolicy(
          arch,
          { subagentsExclusive: true, subagents },
          { hookAuthoritative: true },
        );
        expect(err, arch).toBeInstanceOf(AdapterToolPolicyError);
        expect(err!.subagentsExclusive, arch).toBe('no-definitions');
        expect(err!.unenforceable, arch).toEqual([]);
        expect(err!.unknownGroups, arch).toEqual([]);
        expect(err!.message, arch).toContain('delegation');
      }
    }
  });

  // ac-on-an-adapter-that-cannot-enforce-sub
  it('refuses on adapters without subagentDefinition, even with definitions', () => {
    for (const arch of NO_DEFINITION_ADAPTERS) {
      const err = checkToolPolicy(arch, { subagentsExclusive: true, subagents: defs });
      expect(err, arch).toBeInstanceOf(AdapterToolPolicyError);
      expect(err!.subagentsExclusive, arch).toBe('unsupported');
      expect(err!.message, arch).toContain('subagentsExclusive');
    }
  });

  it('refuses on an unknown architecture (no subagentDefinition)', () => {
    const err = checkToolPolicy('does-not-exist', { subagentsExclusive: true, subagents: defs });
    expect(err!.subagentsExclusive).toBe('unsupported');
  });

  it('refuses on claude-code while the hook is not authoritative', () => {
    for (const arch of CLAUDE_FAMILY) {
      const err = checkToolPolicy(
        arch,
        { subagentsExclusive: true, subagents: defs },
        { hookAuthoritative: false },
      );
      expect(err, arch).toBeInstanceOf(AdapterToolPolicyError);
      expect(err!.subagentsExclusive, arch).toBe('hook-not-authoritative');
    }
  });

  it('lets claude-code through when the hook is authoritative', () => {
    for (const arch of CLAUDE_FAMILY) {
      expect(
        checkToolPolicy(arch, { subagentsExclusive: true, subagents: defs }, { hookAuthoritative: true }),
        arch,
      ).toBeUndefined();
    }
  });

  it('defaults to the hook-authority switch, which is authoritative', () => {
    expect(CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE).toBe(true);
    const err = checkToolPolicy('claude-code', { subagentsExclusive: true, subagents: defs });
    expect(err).toBeUndefined();
  });

  it('reports a group refusal and the subagentsExclusive refusal together', () => {
    const err = checkToolPolicy('codex', {
      disallowedToolGroups: ['shell', 'web'],
      subagentsExclusive: true,
      subagents: defs,
    });
    expect(err!.unenforceable).toEqual(['shell']);
    expect(err!.enforceable).toEqual([{ group: 'web', strength: 'hard' }]);
    expect(err!.subagentsExclusive).toBe('unsupported');
  });

  it('refuses even when every requested group is enforceable', () => {
    const err = checkToolPolicy('gemini', {
      disallowedToolGroups: ['web'],
      subagentsExclusive: true,
      subagents: defs,
    });
    expect(err!.unenforceable).toEqual([]);
    expect(err!.enforceable).toEqual([expect.objectContaining({ group: 'web' })]);
    expect(err!.subagentsExclusive).toBe('unsupported');
  });

  it('words a subagentsExclusive-only refusal without the tool-group probe advice', () => {
    const reasons: Array<[string, Parameters<typeof checkToolPolicy>[1], boolean | undefined, RegExp]> = [
      ['opencode', { subagentsExclusive: true, subagents: defs }, undefined, /subagentDefinition: true/],
      ['claude-code', { subagentsExclusive: true }, true, /disallowedToolGroups/],
      ['claude-code', { subagentsExclusive: true, subagents: defs }, false, /drop `subagentsExclusive`/],
    ];
    for (const [arch, params, hookAuthoritative, remedy] of reasons) {
      const err = checkToolPolicy(arch, params, hookAuthoritative === undefined ? undefined : { hookAuthoritative })!;
      expect(err.message, arch).toContain('Nothing was dispatched');
      expect(err.message, arch).toMatch(remedy);
      expect(err.message, arch).not.toContain('probeToolGating');
    }
  });

  it('keeps the probe advice when a group is also refused', () => {
    const err = checkToolPolicy('codex', {
      disallowedToolGroups: ['shell'],
      subagentsExclusive: true,
      subagents: defs,
    })!;
    expect(err.message).toContain('probeToolGating');
    expect(err.message).toContain('subagentDefinition: true');
  });

  it('carries the reason through toJSON, and omits it when the flag played no part', () => {
    const err = checkToolPolicy('opencode', { subagentsExclusive: true, subagents: defs })!;
    expect(err.toJSON().subagentsExclusive).toBe('unsupported');
    expect(JSON.parse(JSON.stringify(err)).subagentsExclusive).toBe('unsupported');
    const plain = checkToolPolicy('codex', { planMode: true })!;
    expect(plain.subagentsExclusive).toBeUndefined();
    expect('subagentsExclusive' in plain.toJSON()).toBe(false);
  });
});

describe('isPorousCombination', () => {
  it('is porous when reads or writes are denied but the shell is not', () => {
    expect(isPorousCombination(['file-read'])).toBe(true);
    expect(isPorousCombination(['file-write'])).toBe(true);
  });

  it('is not porous once the shell is denied too', () => {
    expect(isPorousCombination(['file-write', 'shell'])).toBe(false);
  });

  it('is not porous when no filesystem group is denied', () => {
    expect(isPorousCombination(['web'])).toBe(false);
    expect(isPorousCombination([])).toBe(false);
  });

  // The plan-mode preset denies both, so it is deliberately NOT porous.
  it('does not fire for the plan-mode preset', () => {
    expect(isPorousCombination(PLAN_MODE_DENY_GROUPS)).toBe(false);
  });
});

function byCanonicalOrder(a: ToolGroup, b: ToolGroup): number {
  return ALL_TOOL_GROUPS.indexOf(a) - ALL_TOOL_GROUPS.indexOf(b);
}
