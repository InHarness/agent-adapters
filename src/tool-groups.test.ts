// Unit tests: the M18 group vocabulary, the plan-mode preset, the pre-dispatch
// gate and the per-adapter strength matrix. Pure-function level — no SDK calls.

import { describe, it, expect } from 'vitest';
import {
  ALL_TOOL_GROUPS,
  TOOL_GROUPS,
  MEMBERLESS_ESCAPE_SURFACE,
  PLAN_MODE_DENY_GROUPS,
  resolveDeniedGroups,
  probeToolGating,
  checkToolPolicy,
  isPorousCombination,
  CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE,
  type ToolGroup,
} from './tool-groups.js';
import { AdapterToolPolicyError, type SubagentDefinition } from './types.js';

const ADAPTERS = ['claude-code', 'codex', 'opencode', 'gemini'] as const;

const NEW_GROUPS = ['orchestration', 'product-surface', 'mcp-resources'] as const;

describe('ALL_TOOL_GROUPS', () => {
  it('is the whole ToolGroup union, in canonical order', () => {
    expect(ALL_TOOL_GROUPS).toEqual([
      'shell',
      'file-read',
      'file-write',
      'web',
      'delegation',
      'orchestration',
      'product-surface',
      'mcp-resources',
    ]);
  });

  it('keeps TOOL_GROUPS as a deprecated alias of the same constant', () => {
    expect(TOOL_GROUPS).toBe(ALL_TOOL_GROUPS);
  });

  it('accepts the three new groups as known, not as unknown strings', () => {
    const { groups, unknown } = resolveDeniedGroups({ disallowedToolGroups: [...NEW_GROUPS] });
    expect(groups).toEqual([...NEW_GROUPS]);
    expect(unknown).toEqual([]);
  });
});

describe('memberless groups (no member at the adapter pin)', () => {
  // ac-on-an-adapter-with-no-member-of-a-req
  it('accepts the deny and reports it soft with the canon escape surface', () => {
    const memberless: Array<[string, readonly string[]]> = [
      ['codex', ['delegation', ...NEW_GROUPS]],
      ['opencode', NEW_GROUPS],
      ['opencode-openrouter', NEW_GROUPS],
      ['gemini', NEW_GROUPS],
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
    for (const report of probeToolGating('claude-code', [...NEW_GROUPS])) {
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
    for (const report of probeToolGating('does-not-exist', [...NEW_GROUPS])) {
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
  it('returns one record per requested group', () => {
    const out = probeToolGating('gemini', ['shell', 'web']);
    expect(out.map((r) => r.group)).toEqual(['shell', 'web']);
    for (const report of out) expect(report.impliedBy).toBeUndefined();
  });

  it('collapses duplicates', () => {
    expect(probeToolGating('gemini', ['shell', 'shell'])).toHaveLength(1);
  });

  it('collapses duplicates without duplicating impliedBy', () => {
    const out = probeToolGating('claude-code', ['shell', 'shell']);
    expect(out.map((r) => r.group)).toEqual(['shell', 'orchestration']);
    expect(out[1].impliedBy).toEqual(['shell']);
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

  it('caps every gemini group at soft — excludeTools has no allow-list counterpart', () => {
    for (const report of probeToolGating('gemini', [...ALL_TOOL_GROUPS])) {
      expect(report.strength).toBe('soft');
      expect(report.escapeSurfaces.length).toBeGreaterThan(0);
    }
  });

  it('reports opencode as hard for every group with members (server-side refusal, verified buckets)', () => {
    for (const report of probeToolGating('opencode', ['shell', 'file-read', 'file-write', 'web', 'delegation'])) {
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
    for (const report of probeToolGating('gemini', [...ALL_TOOL_GROUPS])) {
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
      const out = probeToolGating('claude-code', [group]);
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
    expect(out.map((r) => r.group)).toEqual(['web', 'product-surface', 'shell', 'orchestration']);
    expect(out[3].impliedBy).toEqual(['web', 'shell']);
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

  it('adds no implied record when orchestration is requested itself', () => {
    const out = probeToolGating('claude-code', ['shell', 'orchestration'], { subagentsExclusive: true });
    expect(out.map((r) => r.group)).toEqual(['shell', 'orchestration']);
    expect(out.every((r) => r.impliedBy === undefined)).toBe(true);
  });

  it('implies nothing on claude-code from product-surface, mcp-resources or an empty request', () => {
    expect(probeToolGating('claude-code', ['product-surface', 'mcp-resources'])).toHaveLength(2);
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
    // Only file-read implies anything on opencode; subagentsExclusive does not.
    expect(probeToolGating('opencode', ['shell', 'web'], { subagentsExclusive: true })).toHaveLength(2);
  });

  it('carries no implication on codex, gemini or an unknown architecture', () => {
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

describe('checkToolPolicy (the pre-dispatch gate)', () => {
  it('permits a run that requested nothing', () => {
    for (const arch of ADAPTERS) expect(checkToolPolicy(arch, {})).toBeUndefined();
  });

  it('permits every enforceable group', () => {
    expect(checkToolPolicy('opencode', { disallowedToolGroups: [...ALL_TOOL_GROUPS] })).toBeUndefined();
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

  it('lets keepToolGroups: [] through on adapters that can enforce every group', () => {
    for (const arch of ['claude-code', 'opencode', 'gemini']) {
      expect(checkToolPolicy(arch, { keepToolGroups: [] }), arch).toBeUndefined();
    }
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

  it('defaults to the hook-authority switch', () => {
    const err = checkToolPolicy('claude-code', { subagentsExclusive: true, subagents: defs });
    if (CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE) expect(err).toBeUndefined();
    else expect(err!.subagentsExclusive).toBe('hook-not-authoritative');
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
