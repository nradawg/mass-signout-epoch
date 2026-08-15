/**
 * Integer arithmetic over truncated timestamps.
 *
 * One rule governs this whole module: a recorded timestamp is a COUNT OF
 * GRANULARITY UNITS, and it denotes the half open interval
 *
 *   [ value * granularityMs , value * granularityMs + granularityMs )
 *
 * not the single instant at its lower bound. A JWT `iat` of 1767225600 was
 * not minted at 00:00:00.000. It was minted at some unknown moment inside
 * [00:00:00.000, 00:00:01.000), and the claim cannot say which.
 *
 * Every comparison in this file is between interval bounds rather than
 * between the recorded numbers, because comparing the recorded numbers is
 * exactly the bug this library exists to prevent: it silently treats an
 * interval as its own lower bound and then answers a question about the
 * interval as though it were a question about a point.
 */
import { SignOutError } from './errors.js';

export const MILLIS_PER_SECOND = 1000;

/** JWT NumericDate is a count of seconds, so a claim unit is 1000 ms. */
export const DEFAULT_CLAIM_GRANULARITY_MS = 1000;

/** `Date.now()` is a count of milliseconds, so an event unit is 1 ms. */
export const DEFAULT_EVENT_GRANULARITY_MS = 1;

export interface PlausibleRange {
  /** Inclusive lower bound, epoch milliseconds. */
  readonly fromMs: number;
  /** Inclusive upper bound, epoch milliseconds. */
  readonly untilMs: number;
}

/** `false` disables the range check entirely. */
export type Plausibility = PlausibleRange | false;

/** 2000-01-01T00:00:00.000Z through 2100-01-01T00:00:00.000Z. */
export const DEFAULT_PLAUSIBLE_RANGE: PlausibleRange = {
  fromMs: 946_684_800_000,
  untilMs: 4_102_444_800_000,
};

/** A recorded timestamp resolved to the interval of instants it can mean. */
export interface Instant {
  /** The number as recorded, in units of `granularityMs`. */
  readonly value: number;
  /** How coarse the recording is, in milliseconds. */
  readonly granularityMs: number;
  /** Inclusive lower bound of the interval, epoch milliseconds. */
  readonly earliestMs: number;
  /** Exclusive upper bound of the interval, epoch milliseconds. */
  readonly beforeMs: number;
}

/**
 * Ceiling division for non negative integers.
 *
 * WHY not `Math.ceil(a / b)`: the intermediate quotient is a double, and a
 * quotient that is a hair above an integer can round to that integer, which
 * turns a ceiling into a floor. That is a one unit error in the direction
 * that fails open, since the threshold this feeds is the value below which a
 * token is revoked. Doing the division once and then correcting from the
 * exact remainder keeps every step inside integer range, where the products
 * involved are all well under 2^53 and therefore exact.
 */
export function ceilDiv(numerator: number, denominator: number): number {
  let quotient = Math.floor(numerator / denominator);
  let remainder = numerator - quotient * denominator;
  if (remainder < 0) {
    quotient -= 1;
    remainder += denominator;
  } else if (remainder >= denominator) {
    quotient += 1;
    remainder -= denominator;
  }
  return remainder > 0 ? quotient + 1 : quotient;
}

export function assertSubject(subject: unknown, field: string): string {
  if (typeof subject !== 'string') {
    throw new SignOutError(
      `${field} must be a string, but it was ${describe(subject)}. A subject identifier keys the ` +
        `entire watermark table, and a non string key coerces to something like "[object Object]" ` +
        `that collides with every other object, so one user's sign out would revoke another user's ` +
        `sessions or fail to revoke their own. Pass the stable subject identifier from your identity ` +
        `provider, such as the JWT "sub" claim, as a string.`,
      'invalidSubject',
    );
  }
  if (subject.length === 0) {
    throw new SignOutError(
      `${field} must not be the empty string. An empty subject is the value you get when an ` +
        `identifier was missing upstream, and it would silently become a real key that every other ` +
        `caller with a missing identifier also lands on. Resolve the subject before calling, and ` +
        `refuse the request outright if it has no subject.`,
      'invalidSubject',
    );
  }
  return subject;
}

export function assertGranularityMs(granularityMs: unknown, field: string): number {
  if (typeof granularityMs !== 'number' || !Number.isSafeInteger(granularityMs) || granularityMs < 1) {
    throw new SignOutError(
      `${field} must be a positive safe integer number of milliseconds, but it was ` +
        `${describe(granularityMs)}. The granularity is what turns a recorded number into the ` +
        `interval of real instants it can mean, so a zero, fractional, or negative granularity ` +
        `produces an interval that is empty or runs backwards, and every comparison against it is ` +
        `meaningless. Pass 1000 for a claim counted in seconds, 1 for a value counted in ` +
        `milliseconds, or the exact resolution your recorder actually has.`,
      'invalidGranularity',
    );
  }
  return granularityMs;
}

/** Validates a duration such as a staleness budget. Durations have no plausible range. */
export function assertDurationMs(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SignOutError(
      `${field} must be a non negative safe integer number of milliseconds, but it was ` +
        `${describe(value)}. A NaN or fractional duration makes every freshness comparison against ` +
        `it false, which would quietly accept readings of any age and defeat the staleness check. ` +
        `Pass a whole number of milliseconds.`,
      'invalidInstant',
    );
  }
  return value;
}

/**
 * Validates a wall clock instant already expressed in milliseconds, such as
 * `nowMs` or a replica's `asOfMs`.
 */
export function assertEpochMs(value: unknown, field: string, plausibility: Plausibility): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SignOutError(
      `${field} must be a non negative safe integer number of epoch milliseconds, but it was ` +
        `${describe(value)}. Comparisons against NaN are all false and comparisons against a ` +
        `fractional millisecond are not reproducible across replicas, so an invalid clock reading ` +
        `here would silently disable the freshness rules that keep a lagging replica from ` +
        `un revoking a session. Pass Date.now() or an equivalent integer millisecond clock.`,
      'invalidInstant',
    );
  }
  checkPlausible(value, field, plausibility);
  return value;
}

/**
 * Resolves a recorded value plus its granularity into the interval of
 * instants it can mean.
 */
export function resolveInstant(
  value: unknown,
  granularityMs: number,
  field: string,
  plausibility: Plausibility,
): Instant {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SignOutError(
      `${field} must be a non negative safe integer, but it was ${describe(value)}. A fractional ` +
        `value means the recorder had finer resolution than the granularity you declared, and this ` +
        `module cannot tell how much finer, so it will not guess. A NaN value compares false against ` +
        `every watermark, which reads as "not revoked" and hands back a live token. Pass a whole ` +
        `count of ${granularityMs} millisecond units, or declare the finer granularity you actually ` +
        `have.`,
      'invalidInstant',
    );
  }

  // WHY this check exists at all: above 2^53 the product stops being exact,
  // so two different recorded values can resolve to the same interval and the
  // revocation threshold silently stops discriminating between them.
  if (value > Number.MAX_SAFE_INTEGER / granularityMs - 1) {
    throw new SignOutError(
      `${field} of ${value} at a granularity of ${granularityMs} milliseconds resolves past the ` +
        `largest exactly representable integer, so the interval bounds could not be computed without ` +
        `losing precision. Comparisons that lose precision fail in whichever direction the rounding ` +
        `happens to go, and one of those directions leaves a revoked token valid. Use a finer ` +
        `granularity with a smaller value, or check that the value is not carrying a unit it was ` +
        `never meant to carry.`,
      'precisionLoss',
    );
  }

  const earliestMs = value * granularityMs;
  checkPlausible(earliestMs, field, plausibility);

  return {
    value,
    granularityMs,
    earliestMs,
    beforeMs: earliestMs + granularityMs,
  };
}

/**
 * WHY a range check on wall clock timestamps: the single most common way a
 * revocation check fails open is a unit mix up. A millisecond timestamp read
 * as a count of seconds dates the token about fifty thousand years from now,
 * and a token dated in the far future is never before any watermark, so it
 * survives every sign out forever and no test that uses matching units will
 * ever notice. The mirrored mistake, a seconds value read as milliseconds,
 * lands in January 1970 and revokes everything. Both are configuration bugs
 * that look like working code, and both are caught by asking whether the
 * resolved instant is a time a person could plausibly have signed in at.
 */
function checkPlausible(earliestMs: number, field: string, plausibility: Plausibility): void {
  if (plausibility === false) return;
  const { fromMs, untilMs } = plausibility;
  if (earliestMs >= fromMs && earliestMs <= untilMs) return;

  const tooEarly = earliestMs < fromMs;
  const scaledUp = earliestMs * MILLIS_PER_SECOND;
  const scaledDown = Math.floor(earliestMs / MILLIS_PER_SECOND);

  let hint = '';
  if (tooEarly && scaledUp >= fromMs && scaledUp <= untilMs) {
    hint =
      ` Multiplying it by 1000 lands inside the plausible range, so this is very likely a value ` +
      `counted in seconds being read as a count of milliseconds; declare granularityMs as 1000 ` +
      `instead of 1.`;
  } else if (!tooEarly && scaledDown >= fromMs && scaledDown <= untilMs) {
    hint =
      ` Dividing it by 1000 lands inside the plausible range, so this is very likely a value ` +
      `counted in milliseconds being read as a count of seconds; declare granularityMs as 1 ` +
      `instead of 1000.`;
  }

  throw new SignOutError(
    `${field} resolves to epoch millisecond ${earliestMs}, which is ` +
      `${tooEarly ? 'earlier' : 'later'} than the plausible bound of ` +
      `${tooEarly ? fromMs : untilMs} (${new Date(tooEarly ? fromMs : untilMs).toISOString()}).` +
      hint +
      ` A timestamp that far outside the expected range does not compare against a sign out ` +
      `watermark, it dominates it, so every decision becomes the same constant answer regardless of ` +
      `what actually happened. Fix the unit, or pass plausibleRange: false if you are deliberately ` +
      `working with timestamps outside this window.`,
    'implausibleInstant',
  );
}

export function resolvePlausibility(value: unknown, field: string): Plausibility {
  if (value === undefined) return DEFAULT_PLAUSIBLE_RANGE;
  if (value === false) return false;
  if (
    typeof value !== 'object' ||
    value === null ||
    !Number.isSafeInteger((value as PlausibleRange).fromMs) ||
    !Number.isSafeInteger((value as PlausibleRange).untilMs) ||
    (value as PlausibleRange).fromMs > (value as PlausibleRange).untilMs
  ) {
    throw new SignOutError(
      `${field} must be false or an object with safe integer fromMs and untilMs where fromMs is not ` +
        `greater than untilMs, but it was ${describe(value)}. An inverted or partially specified ` +
        `range rejects every timestamp or accepts every timestamp, and neither is the check you ` +
        `meant to configure. Pass an explicit window in epoch milliseconds, or false to switch the ` +
        `check off.`,
      'invalidOptions',
    );
  }
  return { fromMs: (value as PlausibleRange).fromMs, untilMs: (value as PlausibleRange).untilMs };
}

/** Renders an arbitrary value for an error message without throwing on it. */
export function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (value === null) return 'null';
  if (Array.isArray(value)) return `an array of length ${value.length}`;
  if (typeof value === 'object') return 'an object';
  return `${typeof value} ${String(value)}`;
}
