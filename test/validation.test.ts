import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLAUSIBLE_RANGE,
  SignOutError,
  SignOutRegistry,
  evaluateClaim,
  watermarkFromEvent,
  type MergedWatermark,
} from '../src/index.js';

const T0_SEC = 1_767_225_600;
const T0_MS = T0_SEC * 1000;
const SUBJECT = 'user_8143';

function merged(signedOutAt = T0_MS + 100): MergedWatermark {
  return {
    subject: SUBJECT,
    watermark: watermarkFromEvent({ subject: SUBJECT, signedOutAt, granularityMs: 1 }),
    complete: true,
    missingReplicas: [],
    staleReplicas: [],
    respondingReplicas: ['primary'],
  };
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SignOutError);
    return (error as SignOutError).code;
  }
  throw new Error('expected a refusal, but the call returned');
}

describe('refusing ambiguous input', () => {
  it('refuses a non string subject', () => {
    expect(codeOf(() => evaluateClaim({ subject: 42 as never, issuedAt: T0_SEC }, merged()))).toBe(
      'invalidSubject',
    );
  });

  it('refuses an empty subject', () => {
    expect(codeOf(() => evaluateClaim({ subject: '', issuedAt: T0_SEC }, merged()))).toBe(
      'invalidSubject',
    );
  });

  it('refuses a claim evaluated against another subject watermark', () => {
    expect(
      codeOf(() => evaluateClaim({ subject: 'user_9002', issuedAt: T0_SEC }, merged())),
    ).toBe('subjectMismatch');
  });

  it('refuses a claim that is not an object', () => {
    expect(codeOf(() => evaluateClaim(undefined as never, merged()))).toBe('invalidOptions');
  });

  it('refuses a hand built merged watermark with no completeness flag', () => {
    expect(
      codeOf(() =>
        evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC }, { subject: SUBJECT } as never),
      ),
    ).toBe('invalidOptions');
  });

  it('refuses a fractional issued at claim rather than guessing its resolution', () => {
    expect(
      codeOf(() => evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC + 0.5 }, merged())),
    ).toBe('invalidInstant');
  });

  it('refuses a NaN issued at claim, which would compare false against everything', () => {
    expect(codeOf(() => evaluateClaim({ subject: SUBJECT, issuedAt: NaN }, merged()))).toBe(
      'invalidInstant',
    );
  });

  it('refuses an infinite issued at claim', () => {
    expect(
      codeOf(() => evaluateClaim({ subject: SUBJECT, issuedAt: Infinity }, merged())),
    ).toBe('invalidInstant');
  });

  it('refuses a negative issued at claim', () => {
    expect(codeOf(() => evaluateClaim({ subject: SUBJECT, issuedAt: -1 }, merged()))).toBe(
      'invalidInstant',
    );
  });

  it('refuses a string issued at claim even when it looks like a number', () => {
    expect(
      codeOf(() => evaluateClaim({ subject: SUBJECT, issuedAt: '1767225600' as never }, merged())),
    ).toBe('invalidInstant');
  });

  it('refuses a zero granularity', () => {
    expect(
      codeOf(() => evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC, granularityMs: 0 }, merged())),
    ).toBe('invalidGranularity');
  });

  it('refuses a negative granularity', () => {
    expect(
      codeOf(() =>
        evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC, granularityMs: -1000 }, merged()),
      ),
    ).toBe('invalidGranularity');
  });

  it('refuses a fractional granularity', () => {
    expect(
      codeOf(() =>
        evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC, granularityMs: 0.5 }, merged()),
      ),
    ).toBe('invalidGranularity');
  });

  it('refuses an onIncompleteReplicaSet value other than revoke or throw', () => {
    expect(
      codeOf(() =>
        evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC }, merged(), {
          onIncompleteReplicaSet: 'allow' as never,
        }),
      ),
    ).toBe('invalidOptions');
  });

  it('refuses an inverted plausible range', () => {
    expect(
      codeOf(() =>
        evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC }, merged(), {
          plausibleRange: { fromMs: 10, untilMs: 1 },
        }),
      ),
    ).toBe('invalidOptions');
  });
});

describe('catching a unit mix up', () => {
  it('refuses milliseconds passed where a count of seconds was declared', () => {
    const code = codeOf(() => evaluateClaim({ subject: SUBJECT, issuedAt: T0_MS }, merged()));
    expect(code).toBe('implausibleInstant');
  });

  it('names the likely mistake when milliseconds are read as seconds', () => {
    try {
      evaluateClaim({ subject: SUBJECT, issuedAt: T0_MS }, merged());
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).message).toMatch(/Dividing it by 1000/);
      expect((error as SignOutError).message).toMatch(/granularityMs as 1 instead of 1000/);
    }
  });

  it('refuses seconds passed where a count of milliseconds was declared', () => {
    try {
      watermarkFromEvent({ subject: SUBJECT, signedOutAt: T0_SEC, granularityMs: 1 });
      expect.unreachable('expected a refusal');
    } catch (error) {
      expect((error as SignOutError).code).toBe('implausibleInstant');
      expect((error as SignOutError).message).toMatch(/Multiplying it by 1000/);
    }
  });

  it('would have allowed the token forever had the future dated claim been accepted', () => {
    // The mistaken claim resolves to roughly the year 57000, which is not
    // before any watermark, so the naive comparison allows it for good.
    expect(T0_MS * 1000).toBeGreaterThan(DEFAULT_PLAUSIBLE_RANGE.untilMs);
    expect(T0_MS < DEFAULT_PLAUSIBLE_RANGE.untilMs).toBe(true);
  });

  it('refuses a timestamp before the plausible range', () => {
    expect(codeOf(() => evaluateClaim({ subject: SUBJECT, issuedAt: 5 }, merged()))).toBe(
      'implausibleInstant',
    );
  });

  it('accepts out of range timestamps when the check is switched off', () => {
    const decision = evaluateClaim(
      { subject: SUBJECT, issuedAt: 5, granularityMs: 1000 },
      {
        subject: SUBJECT,
        watermark: watermarkFromEvent(
          { subject: SUBJECT, signedOutAt: 5_500, granularityMs: 1 },
          { plausibleRange: false },
        ),
        complete: true,
        missingReplicas: [],
        staleReplicas: [],
        respondingReplicas: ['primary'],
      },
      { plausibleRange: false },
    );
    expect(decision.revoked).toBe(true);
    expect(decision.threshold).toBe(6);
  });

  it('accepts a custom plausible range', () => {
    const decision = evaluateClaim(
      { subject: SUBJECT, issuedAt: 5, granularityMs: 1000 },
      {
        subject: SUBJECT,
        watermark: watermarkFromEvent(
          { subject: SUBJECT, signedOutAt: 5_500, granularityMs: 1 },
          { plausibleRange: { fromMs: 0, untilMs: 10_000 } },
        ),
        complete: true,
        missingReplicas: [],
        staleReplicas: [],
        respondingReplicas: ['primary'],
      },
      { plausibleRange: { fromMs: 0, untilMs: 10_000 } },
    );
    expect(decision.revoked).toBe(true);
  });

  it('refuses a value whose interval would exceed exact integer precision', () => {
    const code = codeOf(() =>
      evaluateClaim(
        { subject: SUBJECT, issuedAt: Number.MAX_SAFE_INTEGER - 1, granularityMs: 1000 },
        merged(),
        { plausibleRange: false },
      ),
    );
    expect(code).toBe('precisionLoss');
  });

  it('refuses an event that is not an object', () => {
    expect(codeOf(() => watermarkFromEvent(null as never))).toBe('invalidOptions');
  });

  it('refuses a registry replica name that is not a string', () => {
    expect(codeOf(() => new SignOutRegistry({ replica: 7 as never }))).toBe('invalidSubject');
  });

  it('states what to do in every refusal it raises', () => {
    const messages = [
      () => evaluateClaim({ subject: '', issuedAt: T0_SEC }, merged()),
      () => evaluateClaim({ subject: SUBJECT, issuedAt: NaN }, merged()),
      () => evaluateClaim({ subject: SUBJECT, issuedAt: T0_SEC, granularityMs: 0 }, merged()),
      () => watermarkFromEvent({ subject: SUBJECT, signedOutAt: T0_SEC, granularityMs: 1 }),
    ];
    for (const run of messages) {
      try {
        run();
        expect.unreachable('expected a refusal');
      } catch (error) {
        const message = (error as SignOutError).message;
        expect(message.length).toBeGreaterThan(120);
        expect(message).toMatch(/\.$/);
        expect(message).not.toMatch(/[–—]/);
      }
    }
  });
});
