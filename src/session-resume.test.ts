import { describe, it, expect } from 'vitest';
import {
  getSessionResumeConstraints,
  isSessionFieldMutable,
  findResumeViolations,
} from './session-resume.js';
import { getArchitectureOptions } from './options.js';
import { ALL_TOOL_GROUPS } from './tool-groups.js';

describe('getSessionResumeConstraints', () => {
  it('always includes model as immutable', () => {
    for (const arch of ['claude-code', 'codex', 'gemini', 'opencode']) {
      const paths = getSessionResumeConstraints(arch).map((c) => c.path);
      expect(paths).toContain('model');
    }
  });

  it('derives claude-code thinking/effort constraints from the options schema', () => {
    const paths = getSessionResumeConstraints('claude-code').map((c) => c.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'model',
        'architectureConfig.claude_thinking',
        'architectureConfig.claude_thinking_budget',
        'architectureConfig.claude_effort',
      ]),
    );
  });

  it('does not mark generation-only options (temperature) as immutable', () => {
    const paths = getSessionResumeConstraints('gemini').map((c) => c.path);
    expect(paths).toContain('architectureConfig.gemini_thinkingLevel');
    expect(paths).not.toContain('architectureConfig.gemini_temperature');
    expect(paths).not.toContain('architectureConfig.gemini_topP');
  });

  it('every constraint carries a non-empty reason', () => {
    for (const c of getSessionResumeConstraints('claude-code')) {
      expect(c.reason.length).toBeGreaterThan(0);
    }
  });

  it('always includes the path-scope fields as immutable', () => {
    for (const arch of ['claude-code', 'codex', 'gemini', 'opencode']) {
      const paths = getSessionResumeConstraints(arch).map((c) => c.path);
      expect(paths).toEqual(expect.arrayContaining(['allowedPaths', 'disallowedPaths']));
    }
  });

  it('includes model, path-scope and tool-gating fields even for an unknown architecture', () => {
    expect(getSessionResumeConstraints('does-not-exist')).toEqual([
      { path: 'model', reason: expect.any(String) },
      { path: 'allowedPaths', reason: expect.any(String) },
      { path: 'disallowedPaths', reason: expect.any(String) },
      { path: 'disallowedToolGroups', reason: expect.any(String) },
      { path: 'keepToolGroups', reason: expect.any(String) },
      { path: 'subagentsExclusive', reason: expect.any(String) },
      { path: 'subagents', reason: expect.any(String) },
    ]);
  });

  it('marks keepToolGroups, subagentsExclusive and subagents immutable on every architecture', () => {
    for (const arch of ['claude-code', 'codex', 'gemini', 'opencode']) {
      for (const path of ['keepToolGroups', 'subagentsExclusive', 'subagents']) {
        expect(isSessionFieldMutable(arch, path), `${arch} ${path}`).toBe(false);
      }
    }
  });
});

describe('source-of-truth consistency', () => {
  // Every immutable arch option must map to a key the adapter actually reads.
  // The options schema is the documented single source of truth for that mapping;
  // this guards against the constraints drifting from the schema.
  it('immutable constraint paths all resolve to an existing arch option key', () => {
    for (const arch of ['claude-code', 'codex', 'gemini', 'opencode']) {
      const optionKeys = new Set(getArchitectureOptions(arch).map((o) => o.key));
      const archConfigPaths = getSessionResumeConstraints(arch)
        .map((c) => c.path)
        .filter((p) => p.startsWith('architectureConfig.'))
        .map((p) => p.slice('architectureConfig.'.length));
      for (const key of archConfigPaths) {
        expect(optionKeys.has(key)).toBe(true);
      }
    }
  });
});

describe('isSessionFieldMutable', () => {
  it('reports immutable fields as not mutable', () => {
    expect(isSessionFieldMutable('claude-code', 'model')).toBe(false);
    expect(isSessionFieldMutable('claude-code', 'architectureConfig.claude_thinking')).toBe(false);
  });

  it('reports per-turn fields as mutable', () => {
    expect(isSessionFieldMutable('claude-code', 'architectureConfig.claude_usePreset')).toBe(true);
    expect(isSessionFieldMutable('gemini', 'architectureConfig.gemini_temperature')).toBe(true);
  });
});

describe('findResumeViolations', () => {
  it('flags a changed reasoning effort on claude-code', () => {
    const violations = findResumeViolations(
      'claude-code',
      { model: 'opus-4.8', architectureConfig: { claude_thinking: 'adaptive', claude_effort: 'high' } },
      { model: 'opus-4.8', architectureConfig: { claude_thinking: 'adaptive', claude_effort: 'low' } },
    );
    expect(violations.map((v) => v.path)).toEqual(['architectureConfig.claude_effort']);
  });

  it('flags a changed model', () => {
    const violations = findResumeViolations(
      'claude-code',
      { model: 'opus-4.7' },
      { model: 'opus-4.8' },
    );
    expect(violations.map((v) => v.path)).toContain('model');
  });

  it('returns empty when configs are identical', () => {
    const cfg = { model: 'opus-4.8', architectureConfig: { claude_thinking: 'adaptive', claude_effort: 'high' } };
    expect(findResumeViolations('claude-code', cfg, cfg)).toEqual([]);
  });

  it('does not flag a changed mutable field (temperature)', () => {
    const violations = findResumeViolations(
      'gemini',
      { model: 'gemini-2.5-flash', architectureConfig: { gemini_temperature: 0.2 } },
      { model: 'gemini-2.5-flash', architectureConfig: { gemini_temperature: 0.9 } },
    );
    expect(violations).toEqual([]);
  });

  it('does not flag when a key is absent on one side (partial config = no change)', () => {
    const violations = findResumeViolations(
      'claude-code',
      { model: 'opus-4.8', architectureConfig: { claude_effort: 'high' } },
      { model: 'opus-4.8', architectureConfig: {} },
    );
    expect(violations).toEqual([]);
  });

  it('flags multiple changed immutable fields at once', () => {
    const violations = findResumeViolations(
      'claude-code',
      { model: 'opus-4.7', architectureConfig: { claude_thinking: 'enabled', claude_effort: 'high' } },
      { model: 'opus-4.8', architectureConfig: { claude_thinking: 'adaptive', claude_effort: 'high' } },
    );
    expect(violations.map((v) => v.path).sort()).toEqual(
      ['architectureConfig.claude_thinking', 'model'].sort(),
    );
  });

  it('flags a changed allowedPaths (path scope is frozen for a session)', () => {
    const violations = findResumeViolations(
      'claude-code',
      { model: 'opus-4.8', allowedPaths: ['/work/a'] },
      { model: 'opus-4.8', allowedPaths: ['/work/a', '/work/b'] },
    );
    expect(violations.map((v) => v.path)).toEqual(['allowedPaths']);
  });

  it('flags a changed disallowedPaths', () => {
    const violations = findResumeViolations(
      'codex',
      { model: 'gpt-5-codex', disallowedPaths: ['/work/secret'] },
      { model: 'gpt-5-codex', disallowedPaths: [] },
    );
    expect(violations.map((v) => v.path)).toEqual(['disallowedPaths']);
  });

  it('does not flag identical path scope', () => {
    const cfg = { model: 'opus-4.8', allowedPaths: ['/work/a'], disallowedPaths: ['/work/a/secret'] };
    expect(findResumeViolations('claude-code', cfg, cfg)).toEqual([]);
  });

  it('does not flag path scope absent on one side (partial config = no change)', () => {
    const violations = findResumeViolations(
      'claude-code',
      { model: 'opus-4.8', allowedPaths: ['/work/a'] },
      { model: 'opus-4.8' },
    );
    expect(violations).toEqual([]);
  });
});

// Tool gating (M18) is immutable for the same reason path scope is: a capability
// gate must not shrink or grow mid-session. Because plan mode is a PRESET over
// the same field, flipping it is a violation through the same check.
describe('findResumeViolations — tool gating (M18)', () => {
  it('flags a changed disallowedToolGroups', () => {
    const violations = findResumeViolations(
      'claude-code',
      { disallowedToolGroups: ['shell'] },
      { disallowedToolGroups: ['shell', 'web'] },
    );
    expect(violations.map((v) => v.path)).toContain('disallowedToolGroups');
  });

  it('does not flag a reordered or duplicated set — order is insignificant', () => {
    const violations = findResumeViolations(
      'claude-code',
      { disallowedToolGroups: ['web', 'shell'] },
      { disallowedToolGroups: ['shell', 'web', 'shell'] },
    );
    expect(violations.map((v) => v.path)).not.toContain('disallowedToolGroups');
  });

  it('flags a planMode flip, because plan mode is a preset over the same field', () => {
    const violations = findResumeViolations('claude-code', { planMode: true }, { planMode: false });
    expect(violations.map((v) => v.path)).toContain('disallowedToolGroups');
  });

  it('does not flag when plan mode is restated as its own preset groups', () => {
    const violations = findResumeViolations(
      'claude-code',
      { planMode: true },
      { disallowedToolGroups: ['file-write', 'shell'] },
    );
    expect(violations.map((v) => v.path)).not.toContain('disallowedToolGroups');
  });

  it('does not flag a session that never gated tools at all', () => {
    const violations = findResumeViolations('claude-code', {}, {});
    expect(violations.map((v) => v.path)).not.toContain('disallowedToolGroups');
  });
});

// keepToolGroups is compared AS GIVEN, with presence part of the value: adding,
// removing or omitting it is a violation even when the deny set is the same.
describe('findResumeViolations — keepToolGroups (M18)', () => {
  const allButShell = ALL_TOOL_GROUPS.filter((g) => g !== 'shell');

  it('flags a changed keepToolGroups', () => {
    const violations = findResumeViolations(
      'claude-code',
      { keepToolGroups: ['file-read', 'web'] },
      { keepToolGroups: ['file-read', 'web', 'shell'] },
    );
    expect(violations.map((v) => v.path)).toEqual(['disallowedToolGroups', 'keepToolGroups']);
    expect(violations.find((v) => v.path === 'keepToolGroups')?.reason).toMatch(/keepToolGroups/);
  });

  it('does not flag a reordered or duplicated keep-list', () => {
    const violations = findResumeViolations(
      'claude-code',
      { keepToolGroups: ['web', 'file-read'] },
      { keepToolGroups: ['file-read', 'web', 'web'] },
    );
    expect(violations).toEqual([]);
  });

  it('flags adding keepToolGroups on resume even when the deny set is the same', () => {
    const violations = findResumeViolations(
      'claude-code',
      { disallowedToolGroups: ['shell'] },
      { disallowedToolGroups: ['shell'], keepToolGroups: allButShell },
    );
    expect(violations.map((v) => v.path)).toEqual(['keepToolGroups']);
  });

  it('flags omitting keepToolGroups on resume even when the deny set is the same', () => {
    const violations = findResumeViolations(
      'claude-code',
      { keepToolGroups: allButShell },
      { disallowedToolGroups: ['shell'] },
    );
    expect(violations.map((v) => v.path)).toEqual(['keepToolGroups']);
  });

  it('flags keepToolGroups: [] against an absent keep-list', () => {
    const violations = findResumeViolations('claude-code', {}, { keepToolGroups: [] });
    expect(violations.map((v) => v.path)).toContain('keepToolGroups');
  });

  it('flags a changed deny alongside an unchanged keep-list', () => {
    const violations = findResumeViolations(
      'claude-code',
      { keepToolGroups: ['web', 'shell'] },
      { keepToolGroups: ['web', 'shell'], disallowedToolGroups: ['web'] },
    );
    expect(violations.map((v) => v.path)).toEqual(['disallowedToolGroups']);
  });

  it('never compares implied groups: the compared deny set carries no orchestration implied by web', () => {
    // On claude-code `web` implies `orchestration`; were implied groups part of
    // the compared value, restating the implication explicitly would look equal.
    const violations = findResumeViolations(
      'claude-code',
      { disallowedToolGroups: ['web'] },
      { disallowedToolGroups: ['web', 'orchestration'] },
    );
    expect(violations.map((v) => v.path)).toEqual(['disallowedToolGroups']);
  });
});

// subagentsExclusive is immutable; while it is true, so is the set of
// definition names — compared by name only, bodies may change.
describe('findResumeViolations — subagentsExclusive (M06)', () => {
  const def = (name: string, prompt = 'do it') => ({ name, description: name, prompt });

  it('flags a change to subagentsExclusive', () => {
    const violations = findResumeViolations(
      'claude-code',
      { subagentsExclusive: true, subagents: [def('a')] },
      { subagentsExclusive: false, subagents: [def('a')] },
    );
    expect(violations.map((v) => v.path)).toEqual(['subagentsExclusive']);
    expect(violations[0].reason).toMatch(/subagentsExclusive/);
  });

  it('flags a definition name that appears while subagentsExclusive is true', () => {
    const violations = findResumeViolations(
      'claude-code',
      { subagentsExclusive: true, subagents: [{ name: 'a' }] },
      { subagentsExclusive: true, subagents: [{ name: 'a' }, { name: 'b' }] },
    );
    expect(violations.map((v) => v.path)).toEqual(['subagents']);
  });

  it('flags a definition name that vanishes while subagentsExclusive is true', () => {
    const violations = findResumeViolations(
      'claude-code',
      { subagentsExclusive: true, subagents: [{ name: 'a' }, { name: 'b' }] },
      { subagentsExclusive: true, subagents: [{ name: 'b' }] },
    );
    expect(violations.map((v) => v.path)).toEqual(['subagents']);
  });

  it('compares names only and ignores order: a changed body is not a violation', () => {
    const violations = findResumeViolations(
      'claude-code',
      { subagentsExclusive: true, subagents: [def('a', 'old'), def('b')] },
      { subagentsExclusive: true, subagents: [def('b'), def('a', 'new')] },
    );
    expect(violations).toEqual([]);
  });

  it('does not compare definition names while subagentsExclusive is off', () => {
    const violations = findResumeViolations(
      'claude-code',
      { subagents: [{ name: 'a' }] },
      { subagents: [{ name: 'b' }] },
    );
    expect(violations).toEqual([]);
  });

  it('flags turning subagentsExclusive off and the implied orchestration deny is not compared', () => {
    // On claude-code the flag implies an `orchestration` deny. That implication
    // is derived per run: the effective deny-groups stay unconstrained here, so
    // only the flag itself is reported.
    const violations = findResumeViolations(
      'claude-code',
      { subagentsExclusive: true, subagents: [{ name: 'a' }] },
      { subagentsExclusive: false, subagents: [{ name: 'a' }] },
    );
    expect(violations.map((v) => v.path)).toEqual(['subagentsExclusive']);
  });
});
