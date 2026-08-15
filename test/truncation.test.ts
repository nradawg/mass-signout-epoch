import { describe, expect, it } from 'vitest';
import {
  ceilDiv,
  evaluateClaim,
  mergeReplicaReadings,
  watermarkFromEvent,
  type MergedWatermark,
  type Watermark,
} from '../src/index.js';

/** 2026-01-01T00:00:00.000Z */
const T0_SEC = 1_767_225_600;
const T0_MS = T0_SEC * 1000;

/**
 * The comparison this library exists to prevent: put both sides onto the
 * claim's coarser grid by flooring the watermark, then compare the numbers.
 */
function naiveFlooredRevoke(iatSeconds: number, watermarkMs: number): boolean {
  return iatSeconds < Math.floor(watermarkMs / 1000);
}

/** The other common naive form: scale the claim up and treat it as a point. */
function naivePointRevoke(iatSeconds: number, watermarkMs: number): boolean {
  return iatSeconds * 1000 < watermarkMs;
}

function complete(watermark: Watermark | null, subject = 'user_8143'): MergedWatermark {
  return {
    subject,
    watermark,
    complete: true,
    missingReplicas: [],
    staleReplicas: [],
    respondingReplicas: ['primary'],
  };
}

function signedOutAtMs(ms: number, subject = 'user_8143'): MergedWatermark {
  return complete(watermarkFromEvent({ subject, signedOutAt: ms, granularityMs: 1 }), subject);
}

describe('the truncated issued at claim', () => {
  it('revokes a token minted 900 ms after a sign out at .100, which the floored comparison allows', () => {
    const merged = signedOutAtMs(T0_MS + 100);
    const decision = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, merged);

    expect(decision.revoked).toBe(true);
    expect(decision.reason).toBe('straddlesWatermark');
    expect(naiveFlooredRevoke(T0_SEC, T0_MS + 100)).toBe(false);
  });

  it('marks that revocation as forced by truncation rather than proved', () => {
    const decision = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, signedOutAtMs(T0_MS + 100));
    expect(decision.forcedByTruncation).toBe(true);
  });

  it('allows the next whole second, whose interval is entirely after the sign out', () => {
    const decision = evaluateClaim(
      { subject: 'user_8143', issuedAt: T0_SEC + 1 },
      signedOutAtMs(T0_MS + 100),
    );
    expect(decision.revoked).toBe(false);
    expect(decision.reason).toBe('issuedAtOrAfterWatermark');
    expect(decision.forcedByTruncation).toBe(false);
  });

  it('proves the revocation when the whole claim interval precedes the sign out', () => {
    const decision = evaluateClaim(
      { subject: 'user_8143', issuedAt: T0_SEC - 1 },
      signedOutAtMs(T0_MS + 100),
    );
    expect(decision.revoked).toBe(true);
    expect(decision.reason).toBe('issuedBeforeWatermark');
    expect(decision.forcedByTruncation).toBe(false);
  });

  it('revokes at an exact second boundary, where the point comparison ties and allows', () => {
    const merged = signedOutAtMs(T0_MS);
    const decision = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, merged);

    expect(decision.revoked).toBe(true);
    expect(naivePointRevoke(T0_SEC, T0_MS)).toBe(false);
    expect(naiveFlooredRevoke(T0_SEC, T0_MS)).toBe(false);
  });

  it('resolves the boundary tie by taking the exclusive upper bound of the event interval', () => {
    const watermark = watermarkFromEvent({ subject: 'user_8143', signedOutAt: T0_MS, granularityMs: 1 });
    expect(watermark.effectiveMs).toBe(T0_MS + 1);
    expect(watermark.recorded.earliestMs).toBe(T0_MS);
  });

  it('reports a threshold that reproduces the decision as a plain integer comparison', () => {
    const merged = signedOutAtMs(T0_MS + 100);
    for (let iat = T0_SEC - 3; iat <= T0_SEC + 3; iat += 1) {
      const decision = evaluateClaim({ subject: 'user_8143', issuedAt: iat }, merged);
      expect(decision.threshold).toBe(T0_SEC + 1);
      expect(decision.revoked).toBe(iat < (decision.threshold ?? 0));
    }
  });

  it('is the ceiling of the watermark and never the floor', () => {
    const floored = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, signedOutAtMs(T0_MS + 100));
    expect(floored.threshold).toBe(T0_SEC + 1);
    expect(Math.floor((T0_MS + 101) / 1000)).toBe(T0_SEC);
  });

  it('exposes the claim interval that drove the decision', () => {
    const decision = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, signedOutAtMs(T0_MS + 100));
    expect(decision.claim.earliestMs).toBe(T0_MS);
    expect(decision.claim.beforeMs).toBe(T0_MS + 1000);
    expect(decision.claim.granularityMs).toBe(1000);
  });

  it('defaults a claim to second granularity, matching JWT NumericDate', () => {
    const decision = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, signedOutAtMs(T0_MS + 100));
    expect(decision.claim.granularityMs).toBe(1000);
  });

  it('narrows the collateral window when the claim carries milliseconds', () => {
    const merged = signedOutAtMs(T0_MS + 100);

    const before = evaluateClaim(
      { subject: 'user_8143', issuedAt: T0_MS + 100, granularityMs: 1 },
      merged,
    );
    expect(before.revoked).toBe(true);
    expect(before.reason).toBe('issuedBeforeWatermark');

    const after = evaluateClaim(
      { subject: 'user_8143', issuedAt: T0_MS + 101, granularityMs: 1 },
      merged,
    );
    expect(after.revoked).toBe(false);
  });

  it('never marks a millisecond claim as forced by truncation against a millisecond event', () => {
    const merged = signedOutAtMs(T0_MS + 100);
    for (let offset = -3; offset <= 3; offset += 1) {
      const decision = evaluateClaim(
        { subject: 'user_8143', issuedAt: T0_MS + 100 + offset, granularityMs: 1 },
        merged,
      );
      expect(decision.forcedByTruncation).toBe(false);
    }
  });

  it('widens the watermark when the sign out itself was only recorded to the second', () => {
    const merged = complete(
      watermarkFromEvent({ subject: 'user_8143', signedOutAt: T0_SEC, granularityMs: 1000 }),
    );
    expect(merged.watermark?.effectiveMs).toBe(T0_MS + 1000);

    expect(evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, merged).revoked).toBe(true);
    expect(evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC + 1 }, merged).revoked).toBe(false);
  });

  it('revokes a millisecond claim inside a second granularity sign out window', () => {
    const merged = complete(
      watermarkFromEvent({ subject: 'user_8143', signedOutAt: T0_SEC, granularityMs: 1000 }),
    );
    const decision = evaluateClaim(
      { subject: 'user_8143', issuedAt: T0_MS + 999, granularityMs: 1 },
      merged,
    );
    expect(decision.revoked).toBe(true);
    expect(decision.reason).toBe('issuedBeforeWatermark');
  });

  it('agrees with the interval definition for every offset around the watermark', () => {
    const watermarkMs = T0_MS + 437;
    const merged = signedOutAtMs(watermarkMs - 1);
    for (let iat = T0_SEC - 2; iat <= T0_SEC + 2; iat += 1) {
      const decision = evaluateClaim({ subject: 'user_8143', issuedAt: iat }, merged);
      expect(decision.revoked).toBe(iat * 1000 < watermarkMs);
    }
  });

  it('is monotone in the issued at claim: later never revokes when earlier did not', () => {
    const merged = signedOutAtMs(T0_MS + 250);
    let sawAllowed = false;
    for (let iat = T0_SEC - 5; iat <= T0_SEC + 5; iat += 1) {
      const { revoked } = evaluateClaim({ subject: 'user_8143', issuedAt: iat }, merged);
      if (revoked) expect(sawAllowed).toBe(false);
      else sawAllowed = true;
    }
  });

  it('allows every token when no replica knows of a sign out', () => {
    const decision = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, complete(null));
    expect(decision.revoked).toBe(false);
    expect(decision.reason).toBe('noWatermark');
    expect(decision.threshold).toBeNull();
  });

  it('keeps the fail closed answer across a randomized sweep of watermarks and claims', () => {
    for (let i = 0; i < 400; i += 1) {
      const eventMs = T0_MS + Math.floor(Math.random() * 10_000);
      const iat = T0_SEC + Math.floor(Math.random() * 12) - 2;
      const merged = signedOutAtMs(eventMs);
      const watermarkMs = eventMs + 1;
      const decision = evaluateClaim({ subject: 'user_8143', issuedAt: iat }, merged);
      expect(decision.revoked).toBe(iat * 1000 < watermarkMs);
      expect(decision.revoked).toBe(iat < ceilDiv(watermarkMs, 1000));
    }
  });

  it('finds the floored comparison disagreeing on exactly the straddling second', () => {
    let disagreements = 0;
    for (let offsetMs = 0; offsetMs < 1000; offsetMs += 1) {
      const merged = signedOutAtMs(T0_MS + offsetMs);
      const ours = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, merged).revoked;
      if (ours !== naiveFlooredRevoke(T0_SEC, T0_MS + offsetMs)) disagreements += 1;
    }
    // The floored comparison allows the token for every sub second offset.
    expect(disagreements).toBe(1000);
  });

  it('keeps the merged watermark decision identical whichever replica supplied it', () => {
    const readings = [
      { replica: 'us-east', subject: 'user_8143', signedOutAt: T0_MS + 100, asOfMs: T0_MS + 5_000 },
      { replica: 'us-west', subject: 'user_8143', signedOutAt: null, asOfMs: T0_MS + 5_000 },
    ];
    const merged = mergeReplicaReadings('user_8143', readings, {
      replicas: ['us-east', 'us-west'],
      nowMs: T0_MS + 5_000,
      maxStalenessMs: 2_000,
    });
    const decision = evaluateClaim({ subject: 'user_8143', issuedAt: T0_SEC }, merged);
    expect(decision.revoked).toBe(true);
    expect(decision.threshold).toBe(T0_SEC + 1);
  });
});

describe('ceilDiv', () => {
  it('rounds a non exact quotient up', () => {
    expect(ceilDiv(1, 1000)).toBe(1);
    expect(ceilDiv(999, 1000)).toBe(1);
    expect(ceilDiv(1001, 1000)).toBe(2);
  });

  it('leaves an exact quotient alone', () => {
    expect(ceilDiv(0, 1000)).toBe(0);
    expect(ceilDiv(1000, 1000)).toBe(1);
    expect(ceilDiv(T0_MS, 1000)).toBe(T0_SEC);
  });

  it('matches a brute force ceiling across a dense range', () => {
    for (let n = 0; n < 3000; n += 1) {
      for (const d of [1, 2, 7, 1000]) {
        expect(ceilDiv(n, d)).toBe(Math.ceil(n / d));
      }
    }
  });

  it('stays exact near the top of the safe integer range', () => {
    const near = Number.MAX_SAFE_INTEGER - 3;
    expect(ceilDiv(near, 1)).toBe(near);
    expect(ceilDiv(near, 2) * 2).toBeGreaterThanOrEqual(near);
  });
});
