// Unit tests for AdapterError/AdapterInitError reporting: the message and OS
// fields (code/path/syscall) must survive JSON serialization, since consumers
// stream errors over SSE via JSON.stringify and Error.message is non-enumerable.

import { describe, it, expect } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp } from 'node:fs/promises';
import {
  AdapterError,
  AdapterInitError,
  AdapterAbortError,
  AdapterTimeoutError,
  AdapterBackgroundHoldExpiredError,
  AdapterIdleTimeoutError,
  AdapterToolCallTimeoutError,
  AdapterSubagentTimeoutError,
  AdapterToolPolicyError,
} from './types.js';
import * as root from './index.js';

describe('AdapterToolPolicyError — kept-but-hidden refusal (M18 rule 4)', () => {
  it('names the hidden kept groups and both ways out', () => {
    const err = new AdapterToolPolicyError('claude-code', {
      unenforceable: [],
      unknownGroups: [],
      enforceable: [{ group: 'file-read', strength: 'soft' }],
      keptHidden: [
        { group: 'shell', restorableWith: ['Bash', 'Monitor'] },
        { group: 'skills', restorableWith: ['Skill'] },
      ],
    });
    expect(err.message).toContain('claude-code adapter refused the run before dispatch');
    expect(err.message).toContain('cannot keep `shell`, `skills`');
    expect(err.message).toContain('path-scope hides');
    // Way out 1: drop the group; way out 2: restore identifiers.
    expect(err.message).toContain('For `shell`: leave it out of `keepToolGroups`, or restore the identifiers you want through `autoApproveTools`');
    expect(err.message).toContain('one of `Bash`, `Monitor` suffices');
    expect(err.message).toContain('For `skills`: leave it out of `keepToolGroups`');
    expect(err.message).toContain('one of `Skill` suffices');
    expect(err.message).toContain('Nothing was dispatched.');
  });

  it('offers only dropping the group where the adapter cannot restore', () => {
    const err = new AdapterToolPolicyError('gemini', {
      unenforceable: [],
      unknownGroups: [],
      enforceable: [],
      keptHidden: [{ group: 'shell', restorableWith: [] }],
    });
    expect(err.message).toContain('cannot keep `shell`');
    expect(err.message).toContain('For `shell`: leave it out of `keepToolGroups`');
    expect(err.message).toContain('dropping the group is the only way out');
    expect(err.message).not.toContain('restore the identifiers you want');
  });

  it('adds no structured field: toJSON carries the existing fields only', () => {
    const err = new AdapterToolPolicyError('claude-code', {
      unenforceable: [],
      unknownGroups: [],
      enforceable: [],
      keptHidden: [{ group: 'orchestration', restorableWith: ['Workflow', 'RemoteTrigger'] }],
    });
    const wire = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(wire).not.toHaveProperty('keptHidden');
    expect(wire.unenforceable).toEqual([]);
    expect(String(wire.message)).toContain('cannot keep `orchestration`');
  });
});

describe('AdapterInitError', () => {
  it('surfaces message + OS fields through JSON.stringify (bridge-stripped cause)', () => {
    // Reproduces the user-reported shape: a cause that crossed a bridge and
    // arrived as a bare object with no Error prototype, no message, no path.
    const cause = { errno: -17, code: 'EEXIST', syscall: 'open' };
    const err = new AdapterInitError('claude-code', cause);

    const wire = JSON.parse(JSON.stringify({ type: 'error', error: err, phase: 'init' }));

    expect(wire.error.name).toBe('AdapterInitError');
    expect(wire.error.adapter).toBe('claude-code');
    expect(wire.error.code).toBe('EEXIST');
    expect(wire.error.errno).toBe(-17);
    expect(wire.error.syscall).toBe('open');
    // The message — previously lost in serialization — is now present and actionable.
    expect(wire.error.message).toContain('EEXIST');
    expect(wire.error.message).toContain('Failed to initialize claude-code adapter');
    expect(wire.error.message.toLowerCase()).toContain('leftover file already exists');
  });

  it('includes the filesystem path in message + payload when present', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-adapters-errtest-'));
    const target = join(dir, 'collide');
    await writeFile(target, 'first', 'utf8');

    let caught: unknown;
    try {
      // Exclusive create over an existing file → real Node EEXIST on `open`.
      await writeFile(target, 'second', { flag: 'wx' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();

    const err = new AdapterInitError('claude-code', caught);
    expect(err.code).toBe('EEXIST');
    expect(err.path).toBe(target);
    expect(err.message).toContain(target);

    const wire = JSON.parse(JSON.stringify(err));
    expect(wire.path).toBe(target);
    expect(wire.message).toContain(target);
  });

  it('gives code-specific hints', () => {
    expect(new AdapterInitError('codex', { code: 'EACCES', syscall: 'open' }).message).toContain(
      'permission denied',
    );
    expect(new AdapterInitError('codex', { code: 'EROFS' }).message).toContain('read-only');
    expect(new AdapterInitError('codex', { code: 'ENOSPC' }).message).toContain('no space left');
  });

  it('falls back to the plain message when the cause is not a system error', () => {
    const err = new AdapterInitError('gemini', new Error('boom'));
    expect(err.message).toBe('Failed to initialize gemini adapter: boom');
    expect(err.code).toBeUndefined();
    // No code → no OS fields leak into the payload.
    const wire = JSON.parse(JSON.stringify(err));
    expect(wire.code).toBeUndefined();
    expect(wire.path).toBeUndefined();
  });

  it('handles a bare adapter init failure with no cause', () => {
    const err = new AdapterInitError('opencode');
    expect(err.message).toBe('Failed to initialize opencode adapter');
  });
});

describe('AdapterError', () => {
  it('exposes a serialization-safe toJSON without dumping the raw cause object', () => {
    const err = new AdapterError('wrapped', 'claude-code', {
      code: 'EEXIST',
      errno: -17,
      syscall: 'open',
      path: '/tmp/x',
    });
    const wire = JSON.parse(JSON.stringify(err));
    expect(wire).toEqual({
      name: 'AdapterError',
      message: 'wrapped',
      adapter: 'claude-code',
      code: 'EEXIST',
      errno: -17,
      syscall: 'open',
      path: '/tmp/x',
    });
    // The original cause is still available for programmatic access.
    expect((err.cause as { path: string }).path).toBe('/tmp/x');
  });
});

describe('AdapterBackgroundHoldExpiredError', () => {
  it('is distinguishable from the consumer\'s own abort and timeout', () => {
    // The three reach the consumer through the same `{ type: 'error' }` event and mean
    // very different things: "you called abort()", "your timeoutMs elapsed", and "the
    // adapter ended a run whose background work stopped moving". Branching on them is
    // the point of the class — before this, the third was a warning string.
    const held = new AdapterBackgroundHoldExpiredError('claude-code', 90_000);

    expect(held).toBeInstanceOf(AdapterError);
    expect(held).not.toBeInstanceOf(AdapterAbortError);
    expect(held).not.toBeInstanceOf(AdapterTimeoutError);
    expect(new AdapterAbortError('claude-code')).not.toBeInstanceOf(AdapterBackgroundHoldExpiredError);
  });

  it('carries the bound that was hit through JSON.stringify', () => {
    // Consumers stream errors over SSE, where only enumerable fields and toJSON()
    // survive — `name` and `capMs` are what a remote consumer has to branch on.
    const wire = JSON.parse(JSON.stringify({ type: 'error', error: new AdapterBackgroundHoldExpiredError('claude-code', 6_000) }));

    expect(wire.error.name).toBe('AdapterBackgroundHoldExpiredError');
    expect(wire.error.adapter).toBe('claude-code');
    expect(wire.error.capMs).toBe(6_000);
    expect(wire.error.message).toContain('6000ms');
    // Names the lever that changes it, so the message is actionable on its own.
    expect(wire.error.message).toContain('claude_backgroundHoldCapMs');
  });
});

describe('AdapterIdleTimeoutError', () => {
  it('is typed apart from the backstop, by class and by name', () => {
    // An idle expiry is a stall to diagnose; a backstop expiry is a limit to raise.
    const idle = new AdapterIdleTimeoutError('codex', 30_000);

    expect(idle).toBeInstanceOf(AdapterError);
    expect(idle).not.toBeInstanceOf(AdapterTimeoutError);
    expect(new AdapterTimeoutError('codex', 30_000)).not.toBeInstanceOf(AdapterIdleTimeoutError);
    expect(idle.name).toBe('AdapterIdleTimeoutError');
    expect(idle.idleTimeoutMs).toBe(30_000);
  });

  it('carries idleTimeoutMs through JSON.stringify', () => {
    const wire = JSON.parse(JSON.stringify(new AdapterIdleTimeoutError('gemini', 5_000)));

    expect(wire).toMatchObject({ name: 'AdapterIdleTimeoutError', adapter: 'gemini', idleTimeoutMs: 5_000 });
    expect(wire.message).toContain('5000ms');
  });
});

describe('AdapterToolCallTimeoutError', () => {
  it('is typed apart from the backstop and the idle clock, by class and by name', () => {
    // One call stood still while the run around it was healthy — a tool or a server
    // to look at, not a budget to raise and not an engine gone quiet.
    const e = new AdapterToolCallTimeoutError('claude-code', 30_000, 'mcp__db__query', 'toolu_1');

    expect(e).toBeInstanceOf(AdapterError);
    expect(e).not.toBeInstanceOf(AdapterTimeoutError);
    expect(e).not.toBeInstanceOf(AdapterIdleTimeoutError);
    expect(e.name).toBe('AdapterToolCallTimeoutError');
  });

  it('names the call it cut short through JSON.stringify', () => {
    const wire = JSON.parse(JSON.stringify(new AdapterToolCallTimeoutError('opencode', 5_000, 'bash', 'call_7')));

    expect(wire).toMatchObject({
      name: 'AdapterToolCallTimeoutError',
      adapter: 'opencode',
      toolCallTimeoutMs: 5_000,
      toolName: 'bash',
      toolUseId: 'call_7',
    });
    expect(wire.message).toContain('5000ms');
    expect(wire.message).toContain('bash');
  });
});

describe('AdapterSubagentTimeoutError', () => {
  it('is typed apart from the other timeouts and carries the subagent through JSON', () => {
    const e = new AdapterSubagentTimeoutError('claude-code', 60_000, 'task-9');

    expect(e).toBeInstanceOf(AdapterError);
    expect(e).not.toBeInstanceOf(AdapterTimeoutError);
    expect(e).not.toBeInstanceOf(AdapterToolCallTimeoutError);
    expect(JSON.parse(JSON.stringify(e))).toMatchObject({
      name: 'AdapterSubagentTimeoutError',
      subagentTimeoutMs: 60_000,
      taskId: 'task-9',
    });
  });
});

describe('package-root error exports', () => {
  it('exports every error class from the entry point', () => {
    for (const name of [
      'AdapterError',
      'AdapterInitError',
      'AdapterTimeoutError',
      'AdapterIdleTimeoutError',
      'AdapterToolCallTimeoutError',
      'AdapterSubagentTimeoutError',
      'AdapterAbortError',
      'AdapterBackgroundHoldExpiredError',
      'AdapterToolPolicyError',
    ]) {
      expect(typeof (root as Record<string, unknown>)[name], name).toBe('function');
    }
  });
});
