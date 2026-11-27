import { describe, expect, it } from 'vitest';
import { ToolPolicy } from '@alfred/contracts';
import {
  actionHash,
  canonicalJson,
  DefaultPermissionEngine,
  InMemoryNonceStore,
  issueGrant,
  ToolPolicyRegistry,
  verifyAndConsumeGrant,
  verifyGrant,
} from './index.js';

const SECRET = 'x'.repeat(32);
const principal = { userId: 'owner', origin: 'dashboard' as const, permissions: [] };
const action = { tool: 'demo_send_note', account: 'default', args: { recipient: 'a', text: 'hi' } };

describe('canonicalJson', () => {
  it('is key-order independent and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: 1, c: [2, { z: 1, y: undefined }] } })).toBe(
      canonicalJson({ a: { c: [2, { z: 1 }], d: 1 }, b: 1 }),
    );
  });
});

describe('approval grants', () => {
  it('verifies an exact match', () => {
    expect(verifyGrant(SECRET, issueGrant(SECRET, { ...action, ttlMs: 1000 }), action)).toEqual({
      ok: true,
    });
  });
  it('rejects modified arguments (approving one email never approves another)', () => {
    const g = issueGrant(SECRET, { ...action, ttlMs: 1000 });
    expect(
      verifyGrant(SECRET, g, { ...action, args: { recipient: 'a', text: 'different' } }),
    ).toEqual({ ok: false, reason: 'mismatch' });
    expect(verifyGrant(SECRET, g, { ...action, account: 'other' })).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(verifyGrant(SECRET, g, { ...action, tool: 'system_get_time' })).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });
  it('rejects tampered, wrongly-signed and expired grants', () => {
    const g = issueGrant(SECRET, { ...action, ttlMs: 1000, now: 0 });
    expect(
      verifyGrant(SECRET, { ...g, argsHash: actionHash({ ...action, args: {} }) }, action, 1),
    ).toEqual({ ok: false, reason: 'signature' });
    expect(verifyGrant('y'.repeat(32), g, action, 1)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyGrant(SECRET, g, action, 1001)).toEqual({ ok: false, reason: 'expired' });
  });
  it('is single-use', async () => {
    const store = new InMemoryNonceStore();
    const g = issueGrant(SECRET, { ...action, ttlMs: 1000 });
    expect(await verifyAndConsumeGrant(SECRET, store, g, action)).toEqual({ ok: true });
    expect(await verifyAndConsumeGrant(SECRET, store, g, action)).toEqual({
      ok: false,
      reason: 'replayed',
    });
  });
});

describe('DefaultPermissionEngine', () => {
  const engine = new DefaultPermissionEngine(new ToolPolicyRegistry(), SECRET);
  const base = { principal, grants: [] };

  it('allows read-only tools', () => {
    expect(engine.decide({ ...base, tool: 'system_get_time', args: {} }).effect).toBe('allow');
  });
  it('denies unknown and restricted tools', () => {
    expect(engine.decide({ ...base, tool: 'nope_tool', args: {} }).effect).toBe('deny');
    expect(engine.decide({ ...base, tool: 'admin_rotate_credentials', args: {} }).effect).toBe(
      'deny',
    );
  });
  it('requires approval for side effects, then allows only the exact approved payload', () => {
    expect(engine.decide({ ...base, tool: 'demo_send_note', args: action.args }).effect).toBe(
      'needs_approval',
    );
    const g = issueGrant(SECRET, { ...action, ttlMs: 1000 });
    expect(
      engine.decide({ ...base, tool: 'demo_send_note', args: action.args, grants: [g] }).effect,
    ).toBe('allow');
    expect(
      engine.decide({
        ...base,
        tool: 'demo_send_note',
        args: { ...action.args, text: 'x' },
        grants: [g],
      }).effect,
    ).toBe('needs_approval');
  });
  it('refuses side effects once the budget is exhausted but still allows reads', () => {
    expect(
      engine.decide({ ...base, tool: 'demo_send_note', args: action.args, budgetExhausted: true })
        .effect,
    ).toBe('deny');
    expect(
      engine.decide({ ...base, tool: 'system_get_time', args: {}, budgetExhausted: true }).effect,
    ).toBe('allow');
  });
  it('enforces required permissions', () => {
    const p = ToolPolicy.parse({
      name: 'lms_get_grades',
      namespace: 'lms',
      description: 'd',
      risk: 'read',
      readOnly: true,
      externalSideEffects: false,
      requiresApproval: false,
      requiredPermissions: ['lms:read'],
      timeoutMs: 1000,
      retry: { maxAttempts: 1, backoffMs: 0 },
      idempotency: 'naturally_idempotent',
    });
    const e = new DefaultPermissionEngine(new ToolPolicyRegistry([p]), SECRET);
    expect(e.decide({ ...base, tool: 'lms_get_grades', args: {} }).effect).toBe('deny');
    expect(
      e.decide({
        ...base,
        tool: 'lms_get_grades',
        args: {},
        principal: { ...principal, permissions: ['lms:read'] },
      }).effect,
    ).toBe('allow');
  });
});

describe('ToolPolicyRegistry', () => {
  it('rejects non-namespaced tool names', () => {
    expect(() =>
      ToolPolicy.parse({
        name: 'search',
        namespace: 'x',
        description: '',
        risk: 'read',
        readOnly: true,
        externalSideEffects: false,
        requiresApproval: false,
        timeoutMs: 1,
        retry: { maxAttempts: 1, backoffMs: 0 },
        idempotency: 'naturally_idempotent',
      }),
    ).toThrow();
  });
});
