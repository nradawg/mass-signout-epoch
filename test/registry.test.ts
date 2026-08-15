import { describe, expect, it } from 'vitest';
import { SignOutError, SignOutRegistry, type RegistrySnapshot } from '../src/index.js';

const T0_SEC = 1_767_225_600;
const T0_MS = T0_SEC * 1000;
const SUBJECT = 'user_8143';

describe('SignOutRegistry', () => {
  it('records a sign out and revokes the second it landed in', () => {
    const registry = new SignOutRegistry({ replica: 'us-east' });
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });

    expect(registry.evaluate({ subject: SUBJECT, issuedAt: T0_SEC }).revoked).toBe(true);
    expect(registry.evaluate({ subject: SUBJECT, issuedAt: T0_SEC + 1 }).revoked).toBe(false);
  });

  it('allows a subject that has never signed out', () => {
    const registry = new SignOutRegistry();
    const decision = registry.evaluate({ subject: SUBJECT, issuedAt: T0_SEC });
    expect(decision.revoked).toBe(false);
    expect(decision.reason).toBe('noWatermark');
  });

  it('keeps subjects independent', () => {
    const registry = new SignOutRegistry();
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });

    expect(registry.evaluate({ subject: 'user_9002', issuedAt: T0_SEC }).revoked).toBe(false);
    expect(registry.watermarkFor('user_9002')).toBeNull();
    expect(registry.size).toBe(1);
    expect(registry.subjects()).toEqual([SUBJECT]);
  });

  it('does not move a watermark backwards when an older event is redelivered', () => {
    const registry = new SignOutRegistry();
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 30_000 });
    const after = registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });

    expect(after.effectiveMs).toBe(T0_MS + 30_001);
    expect(registry.evaluate({ subject: SUBJECT, issuedAt: T0_SEC + 29 }).revoked).toBe(true);
  });

  it('advances a watermark when a newer event arrives', () => {
    const registry = new SignOutRegistry();
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 90_000 });

    expect(registry.watermarkFor(SUBJECT)?.effectiveMs).toBe(T0_MS + 90_001);
  });

  it('is idempotent for a replayed identical event', () => {
    const registry = new SignOutRegistry();
    const first = registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });
    const second = registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });

    expect(second.effectiveMs).toBe(first.effectiveMs);
    expect(registry.size).toBe(1);
  });

  it('presents itself as a complete one replica roster', () => {
    const registry = new SignOutRegistry({ replica: 'us-east' });
    const merged = registry.mergedWatermarkFor(SUBJECT);

    expect(merged.complete).toBe(true);
    expect(merged.respondingReplicas).toEqual(['us-east']);
    expect(merged.missingReplicas).toEqual([]);
  });

  it('defaults its replica name', () => {
    expect(new SignOutRegistry().replica).toBe('local');
  });

  it('round trips through a snapshot without drifting the watermark', () => {
    const registry = new SignOutRegistry({ replica: 'us-east' });
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });
    const original = registry.watermarkFor(SUBJECT)?.effectiveMs;

    let current = registry;
    for (let hop = 0; hop < 5; hop += 1) {
      current = SignOutRegistry.fromJSON(JSON.parse(JSON.stringify(current.toJSON())));
    }

    expect(current.watermarkFor(SUBJECT)?.effectiveMs).toBe(original);
  });

  it('serializes the recorded value and its granularity, not the derived instant', () => {
    const registry = new SignOutRegistry();
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_SEC, granularityMs: 1000 });
    const snapshot = registry.toJSON();

    expect(snapshot.watermarks).toEqual([
      { subject: SUBJECT, signedOutAt: T0_SEC, granularityMs: 1000 },
    ]);
    expect(snapshot.count).toBe(1);
    expect(snapshot.version).toBe(1);
  });

  it('preserves a coarse granularity across a snapshot', () => {
    const registry = new SignOutRegistry();
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_SEC, granularityMs: 1000 });
    const restored = SignOutRegistry.fromJSON(registry.toJSON());

    expect(restored.watermarkFor(SUBJECT)?.effectiveMs).toBe(T0_MS + 1000);
    expect(restored.watermarkFor(SUBJECT)?.recorded.granularityMs).toBe(1000);
  });

  it('carries the writing replica name into the snapshot', () => {
    const registry = new SignOutRegistry({ replica: 'eu-central' });
    expect(SignOutRegistry.fromJSON(registry.toJSON()).replica).toBe('eu-central');
  });

  it('refuses a snapshot whose count disagrees with its entries', () => {
    const registry = new SignOutRegistry();
    registry.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });
    registry.signOut({ subject: 'user_9002', signedOutAt: T0_MS + 200 });
    const snapshot = registry.toJSON();
    const truncated = { ...snapshot, watermarks: snapshot.watermarks.slice(0, 1) };

    try {
      SignOutRegistry.fromJSON(truncated);
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('invalidSnapshot');
      expect((error as SignOutError).message).toMatch(/truncated/);
    }
  });

  it('refuses a snapshot of an unknown version', () => {
    const snapshot = { version: 2, replica: 'us-east', count: 0, watermarks: [] };
    expect(() => SignOutRegistry.fromJSON(snapshot)).toThrow(SignOutError);
  });

  it('refuses a snapshot that is not an object', () => {
    expect(() => SignOutRegistry.fromJSON('{}')).toThrow(SignOutError);
    expect(() => SignOutRegistry.fromJSON(null)).toThrow(SignOutError);
    expect(() => SignOutRegistry.fromJSON([])).toThrow(SignOutError);
  });

  it('refuses a snapshot whose watermarks field is not an array', () => {
    expect(() =>
      SignOutRegistry.fromJSON({ version: 1, replica: 'us-east', count: 0, watermarks: {} }),
    ).toThrow(SignOutError);
  });

  it('refuses a snapshot entry with no granularity', () => {
    try {
      SignOutRegistry.fromJSON({
        version: 1,
        replica: 'us-east',
        count: 1,
        watermarks: [{ subject: SUBJECT, signedOutAt: T0_MS }],
      });
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('invalidSnapshot');
      expect((error as SignOutError).message).toMatch(/granularityMs/);
    }
  });

  it('refuses a snapshot listing the same subject twice', () => {
    const snapshot: RegistrySnapshot = {
      version: 1,
      replica: 'us-east',
      count: 2,
      watermarks: [
        { subject: SUBJECT, signedOutAt: T0_MS + 900, granularityMs: 1 },
        { subject: SUBJECT, signedOutAt: T0_MS + 100, granularityMs: 1 },
      ],
    };
    try {
      SignOutRegistry.fromJSON(snapshot);
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('invalidSnapshot');
    }
  });

  it('merges another replica by maximum and reports what changed', () => {
    const local = new SignOutRegistry({ replica: 'us-east' });
    local.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 30_000 });
    local.signOut({ subject: 'user_9002', signedOutAt: T0_MS + 100 });

    const remote = new SignOutRegistry({ replica: 'us-west' });
    remote.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });
    remote.signOut({ subject: 'user_9002', signedOutAt: T0_MS + 90_000 });
    remote.signOut({ subject: 'user_7001', signedOutAt: T0_MS + 500 });

    const summary = local.mergeFrom(remote);

    expect(summary.added).toEqual(['user_7001']);
    expect(summary.advanced).toEqual(['user_9002']);
    expect(summary.unchanged).toEqual([SUBJECT]);
    expect(local.watermarkFor(SUBJECT)?.effectiveMs).toBe(T0_MS + 30_001);
    expect(local.watermarkFor('user_9002')?.effectiveMs).toBe(T0_MS + 90_001);
  });

  it('never drops a subject the incoming snapshot does not mention', () => {
    const local = new SignOutRegistry();
    local.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });
    local.mergeFrom(new SignOutRegistry({ replica: 'us-west' }));

    expect(local.watermarkFor(SUBJECT)?.effectiveMs).toBe(T0_MS + 101);
  });

  it('merges from a plain snapshot object as well as a registry', () => {
    const remote = new SignOutRegistry({ replica: 'us-west' });
    remote.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });

    const local = new SignOutRegistry();
    local.mergeFrom(JSON.parse(JSON.stringify(remote.toJSON())));

    expect(local.watermarkFor(SUBJECT)?.effectiveMs).toBe(T0_MS + 101);
  });

  it('reaches the same decision after merging in either direction', () => {
    const a = new SignOutRegistry({ replica: 'a' });
    a.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 100 });
    const b = new SignOutRegistry({ replica: 'b' });
    b.signOut({ subject: SUBJECT, signedOutAt: T0_MS + 900 });

    const intoA = SignOutRegistry.fromJSON(a.toJSON());
    intoA.mergeFrom(b);
    const intoB = SignOutRegistry.fromJSON(b.toJSON());
    intoB.mergeFrom(a);

    expect(intoA.watermarkFor(SUBJECT)?.effectiveMs).toBe(intoB.watermarkFor(SUBJECT)?.effectiveMs);
  });

  it('refuses a claim that is not an object', () => {
    const registry = new SignOutRegistry();
    expect(() => registry.evaluate(null as never)).toThrow(SignOutError);
  });

  it('applies the registry plausible range to its own evaluations', () => {
    const registry = new SignOutRegistry({ plausibleRange: false });
    registry.signOut({ subject: SUBJECT, signedOutAt: 1_500 });

    const decision = registry.evaluate({ subject: SUBJECT, issuedAt: 1, granularityMs: 1000 });
    expect(decision.revoked).toBe(true);
    expect(decision.threshold).toBe(2);
  });
});
