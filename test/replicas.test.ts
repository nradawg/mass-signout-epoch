import { describe, expect, it } from 'vitest';
import {
  SignOutError,
  evaluateAgainstReplicas,
  evaluateClaim,
  mergeReplicaReadings,
  mergeWatermarks,
  watermarkFromEvent,
  type ReplicaReading,
} from '../src/index.js';

const T0_SEC = 1_767_225_600;
const T0_MS = T0_SEC * 1000;
const NOW = T0_MS + 60_000;
const SUBJECT = 'user_8143';
const ROSTER = ['us-east', 'us-west', 'eu-central'];

function options(overrides: Record<string, unknown> = {}) {
  return { replicas: ROSTER, nowMs: NOW, maxStalenessMs: 5_000, ...overrides };
}

function reading(
  replica: string,
  signedOutAt: number | null,
  asOfMs = NOW - 1_000,
): ReplicaReading {
  return { replica, subject: SUBJECT, signedOutAt, asOfMs };
}

describe('merging watermarks across replicas', () => {
  it('takes the maximum, not the last reading', () => {
    const merged = mergeReplicaReadings(
      SUBJECT,
      [
        reading('us-east', T0_MS + 900),
        reading('us-west', T0_MS + 100),
        reading('eu-central', null),
      ],
      options(),
    );
    expect(merged.watermark?.effectiveMs).toBe(T0_MS + 901);
    expect(merged.complete).toBe(true);
  });

  it('is unaffected by the order the readings arrive in', () => {
    const forward = mergeReplicaReadings(
      SUBJECT,
      [reading('us-east', T0_MS + 900), reading('us-west', T0_MS + 100), reading('eu-central', null)],
      options(),
    );
    const reversed = mergeReplicaReadings(
      SUBJECT,
      [reading('eu-central', null), reading('us-west', T0_MS + 100), reading('us-east', T0_MS + 900)],
      options(),
    );
    expect(reversed.watermark?.effectiveMs).toBe(forward.watermark?.effectiveMs);
  });

  it('does not let a lagging replica reporting nothing un revoke a session', () => {
    const readings = [
      reading('us-east', T0_MS + 100),
      reading('us-west', null),
      reading('eu-central', null),
    ];
    const decision = evaluateAgainstReplicas(
      { subject: SUBJECT, issuedAt: T0_SEC },
      readings,
      options(),
    );
    expect(decision.revoked).toBe(true);

    // Taking whichever replica answered last would have allowed it.
    const last = readings[readings.length - 1];
    expect(last?.signedOutAt).toBeNull();
  });

  it('does not let a lagging replica reporting an older epoch un revoke a session', () => {
    const merged = mergeReplicaReadings(
      SUBJECT,
      [
        reading('us-east', T0_MS + 30_000),
        reading('us-west', T0_MS - 90_000),
        reading('eu-central', T0_MS - 90_000),
      ],
      options(),
    );
    expect(merged.watermark?.effectiveMs).toBe(T0_MS + 30_001);

    const decision = evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC + 30 }, merged);
    expect(decision.revoked).toBe(true);
  });

  it('allows the token when every replica answers and none knows of a sign out', () => {
    const merged = mergeReplicaReadings(
      SUBJECT,
      [reading('us-east', null), reading('us-west', null), reading('eu-central', null)],
      options(),
    );
    expect(merged.watermark).toBeNull();
    expect(merged.complete).toBe(true);
    expect(evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC }, merged).reason).toBe('noWatermark');
  });

  it('reports a replica that sent nothing as missing', () => {
    const merged = mergeReplicaReadings(
      SUBJECT,
      [reading('us-east', null), reading('us-west', null)],
      options(),
    );
    expect(merged.complete).toBe(false);
    expect(merged.missingReplicas).toEqual(['eu-central']);
    expect(merged.respondingReplicas).toEqual(['us-east', 'us-west']);
  });

  it('revokes rather than allowing when a replica is missing', () => {
    const decision = evaluateAgainstReplicas(
      { subject: SUBJECT, issuedAt: T0_SEC },
      [reading('us-east', null), reading('us-west', null)],
      options(),
    );
    expect(decision.revoked).toBe(true);
    expect(decision.reason).toBe('incompleteReplicaSet');
    expect(decision.missingReplicas).toEqual(['eu-central']);
  });

  it('raises instead when asked to, so a control plane can retry', () => {
    expect(() =>
      evaluateAgainstReplicas(
        { subject: SUBJECT, issuedAt: T0_SEC },
        [reading('us-east', null)],
        options({ onIncompleteReplicaSet: 'throw' }),
      ),
    ).toThrow(/incomplete/i);
  });

  it('does not raise on an incomplete set that was already going to revoke', () => {
    const decision = evaluateAgainstReplicas(
      { subject: SUBJECT, issuedAt: T0_SEC },
      [reading('us-east', T0_MS + 100)],
      options({ onIncompleteReplicaSet: 'throw' }),
    );
    expect(decision.revoked).toBe(true);
    expect(decision.reason).toBe('straddlesWatermark');
    expect(decision.missingReplicas).toEqual(['us-west', 'eu-central']);
  });

  it('treats a reading older than the staleness budget as a non answer', () => {
    const merged = mergeReplicaReadings(
      SUBJECT,
      [
        reading('us-east', null),
        reading('us-west', null),
        reading('eu-central', null, NOW - 5_001),
      ],
      options(),
    );
    expect(merged.staleReplicas).toEqual(['eu-central']);
    expect(merged.complete).toBe(false);
  });

  it('accepts a reading exactly at the staleness budget', () => {
    const merged = mergeReplicaReadings(
      SUBJECT,
      [
        reading('us-east', null),
        reading('us-west', null),
        reading('eu-central', null, NOW - 5_000),
      ],
      options(),
    );
    expect(merged.staleReplicas).toEqual([]);
    expect(merged.complete).toBe(true);
  });

  it('still folds a stale reading watermark in, since watermarks only advance', () => {
    const merged = mergeReplicaReadings(
      SUBJECT,
      [
        reading('us-east', null),
        reading('us-west', null),
        reading('eu-central', T0_MS + 100, NOW - 30_000),
      ],
      options(),
    );
    expect(merged.watermark?.effectiveMs).toBe(T0_MS + 101);
    expect(merged.complete).toBe(false);
  });

  it('refuses a reading dated ahead of now beyond the tolerated skew', () => {
    expect(() =>
      mergeReplicaReadings(SUBJECT, [reading('us-east', null, NOW + 1)], options()),
    ).toThrow(SignOutError);
  });

  it('accepts a reading inside the tolerated skew', () => {
    const merged = mergeReplicaReadings(
      SUBJECT,
      [
        reading('us-east', null, NOW + 200),
        reading('us-west', null),
        reading('eu-central', null),
      ],
      options({ clockSkewToleranceMs: 250 }),
    );
    expect(merged.complete).toBe(true);
  });

  it('refuses a reading from a replica outside the declared roster', () => {
    try {
      mergeReplicaReadings(SUBJECT, [reading('us-east-1', null)], options());
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(SignOutError);
      expect((error as SignOutError).code).toBe('unknownReplica');
    }
  });

  it('refuses two readings from the same replica', () => {
    try {
      mergeReplicaReadings(
        SUBJECT,
        [reading('us-east', T0_MS + 100), reading('us-east', null)],
        options(),
      );
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('duplicateReading');
    }
  });

  it('refuses a reading about a different subject', () => {
    try {
      mergeReplicaReadings(
        SUBJECT,
        [{ replica: 'us-east', subject: 'user_9002', signedOutAt: null, asOfMs: NOW }],
        options(),
      );
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('subjectMismatch');
    }
  });

  it('refuses a reading whose signedOutAt field is absent rather than null', () => {
    try {
      mergeReplicaReadings(
        SUBJECT,
        [{ replica: 'us-east', subject: SUBJECT, asOfMs: NOW } as unknown as ReplicaReading],
        options(),
      );
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('invalidInstant');
      expect((error as SignOutError).message).toMatch(/signedOutAt: null/);
    }
  });

  it('refuses an empty roster', () => {
    try {
      mergeReplicaReadings(SUBJECT, [], options({ replicas: [] }));
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('invalidRoster');
    }
  });

  it('refuses a roster that lists a replica twice', () => {
    try {
      mergeReplicaReadings(SUBJECT, [], options({ replicas: ['us-east', 'us-east'] }));
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('invalidRoster');
    }
  });

  it('reports every roster member as missing when no reading arrives at all', () => {
    const merged = mergeReplicaReadings(SUBJECT, [], options());
    expect(merged.missingReplicas).toEqual(ROSTER);
    expect(merged.watermark).toBeNull();
    expect(merged.complete).toBe(false);
  });

  it('refuses a readings value that is not an array', () => {
    expect(() =>
      mergeReplicaReadings(SUBJECT, null as unknown as ReplicaReading[], options()),
    ).toThrow(SignOutError);
  });

  it('refuses a hole in the readings array', () => {
    expect(() =>
      mergeReplicaReadings(SUBJECT, [null as unknown as ReplicaReading], options()),
    ).toThrow(SignOutError);
  });

  it('merges two watermarks by taking the later one', () => {
    const earlier = watermarkFromEvent({ subject: SUBJECT, signedOutAt: T0_MS });
    const later = watermarkFromEvent({ subject: SUBJECT, signedOutAt: T0_MS + 5 });
    expect(mergeWatermarks(earlier, later)?.effectiveMs).toBe(T0_MS + 6);
    expect(mergeWatermarks(later, earlier)?.effectiveMs).toBe(T0_MS + 6);
  });

  it('passes a null watermark through the merge unchanged', () => {
    const only = watermarkFromEvent({ subject: SUBJECT, signedOutAt: T0_MS });
    expect(mergeWatermarks(null, only)).toBe(only);
    expect(mergeWatermarks(only, null)).toBe(only);
    expect(mergeWatermarks(null, null)).toBeNull();
  });

  it('refuses to merge watermarks belonging to different subjects', () => {
    const a = watermarkFromEvent({ subject: SUBJECT, signedOutAt: T0_MS });
    const b = watermarkFromEvent({ subject: 'user_9002', signedOutAt: T0_MS + 5 });
    try {
      mergeWatermarks(a, b);
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('subjectMismatch');
    }
  });

  it('compares a second granularity claim against a merged replica watermark correctly', () => {
    const decision = evaluateAgainstReplicas(
      { subject: SUBJECT, issuedAt: T0_SEC + 30 },
      [
        reading('us-east', T0_MS + 30_400),
        reading('us-west', T0_MS + 100),
        reading('eu-central', null),
      ],
      options(),
    );
    expect(decision.revoked).toBe(true);
    expect(decision.reason).toBe('straddlesWatermark');
    expect(decision.threshold).toBe(T0_SEC + 31);
  });
});
