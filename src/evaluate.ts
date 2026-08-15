/**
 * The comparison itself.
 *
 * This is the file the whole library exists for. Everything else feeds it a
 * watermark; this decides whether a token issued at a truncated timestamp is
 * covered by that watermark.
 */
import { SignOutError } from './errors.js';
import {
  DEFAULT_CLAIM_GRANULARITY_MS,
  type Instant,
  type Plausibility,
  ceilDiv,
  assertGranularityMs,
  assertSubject,
  describe,
  resolveInstant,
  resolvePlausibility,
} from './time.js';
import {
  type MergedWatermark,
  type QuorumOptions,
  type ReplicaReading,
  type Watermark,
  mergeReplicaReadings,
} from './watermark.js';

export interface IssuanceClaim {
  readonly subject: string;
  /**
   * The issued at claim, as a count of `granularityMs` units.
   *
   * For a JWT this is `iat` verbatim, a NumericDate counted in seconds. Do not
   * pre multiply it into milliseconds: the whole point of carrying the
   * granularity alongside the value is that the evaluator knows how much of
   * the real issuance instant the claim threw away.
   */
  readonly issuedAt: number;
  /** Resolution of `issuedAt`. Defaults to 1000, matching JWT NumericDate. */
  readonly granularityMs?: number;
}

export type DecisionReason =
  /** No replica knows of a sign out for this subject. */
  | 'noWatermark'
  /** The claim's whole interval is at or after the watermark. */
  | 'issuedAtOrAfterWatermark'
  /** The claim's whole interval is before the watermark. */
  | 'issuedBeforeWatermark'
  /** The claim's interval contains the watermark, so the claim cannot exonerate the token. */
  | 'straddlesWatermark'
  /** Replicas were missing or stale, so no watermark could be proved current. */
  | 'incompleteReplicaSet';

export interface Decision {
  readonly revoked: boolean;
  readonly reason: DecisionReason;
  readonly subject: string;
  /** The interval of real instants the issued at claim can mean. */
  readonly claim: Instant;
  /** The merged watermark that was compared against, if any. */
  readonly watermark: Watermark | null;
  /**
   * The largest `issuedAt` value that is still revoked, plus one.
   *
   * `revoked` is exactly `claim.issuedAt < threshold`, so this is the number
   * to push into a bulk query such as `WHERE iat < ?` and get the same answer
   * this module gives one token at a time. It is null when there is no
   * watermark to compare against.
   */
  readonly threshold: number | null;
  /**
   * True when the claim's interval contains the watermark.
   *
   * These are the revocations that truncation forced rather than proved. The
   * token may well have been issued after the sign out, and the claim simply
   * cannot say. Counting them tells you how much collateral your issuance
   * rate and claim resolution are producing.
   */
  readonly forcedByTruncation: boolean;
  readonly missingReplicas: readonly string[];
  readonly staleReplicas: readonly string[];
}

export interface EvaluateOptions {
  /**
   * What to do when the replica set was incomplete AND the readings that did
   * arrive would have allowed the token.
   *
   * `'revoke'` (the default) fails closed. `'throw'` surfaces it as a
   * `SignOutError` with code `incompleteReplicaSet` so the caller can decide,
   * which is worth using on a control plane where a hard failure is better
   * than mass revocation.
   *
   * WHY this only fires when the answer would have been to allow: if the
   * replicas that did answer already prove the token is revoked, nothing about
   * the missing ones can change that, because a watermark only advances. There
   * is no ambiguity to report.
   */
  readonly onIncompleteReplicaSet?: 'revoke' | 'throw';
  readonly plausibleRange?: Plausibility;
}

/**
 * Decides whether a token is covered by a subject's sign out watermark.
 *
 * THE COMPARISON, AND WHY THE OBVIOUS ONE IS WRONG.
 *
 * The claim says `iat = 1767225600`, a count of seconds. The watermark is an
 * exact millisecond, say 1767225600101. The comparison every implementation
 * reaches for first is to put both onto the same second:
 *
 *   revoked = claim.issuedAt < Math.floor(watermarkMs / 1000)     // WRONG
 *
 * With those numbers that is `1767225600 < 1767225600`, which is false, so
 * the token is allowed. But a token carrying `iat = 1767225600` was minted at
 * some unknown moment inside [1767225600.000, 1767225601.000), which includes
 * the 899 milliseconds AFTER the sign out at .101. The floor threw away
 * exactly the information that would have distinguished them, and then the
 * comparison used the discarded value as though it were the truth. In a
 * service that mints a token on nearly every request, that is up to a full
 * second of post logout credentials, each one good for its entire remaining
 * lifetime. Nothing errors and nothing logs.
 *
 * The correct comparison never puts the watermark onto the claim's coarser
 * grid by rounding down. It asks whether the claim's INTERVAL can exonerate
 * the token, and only three answers are possible:
 *
 *   claim.beforeMs   <= watermark   the whole interval is before the sign out
 *   claim.earliestMs >= watermark   the whole interval is at or after it
 *   otherwise                       the interval contains the watermark
 *
 * The third case is the one the floor comparison silently resolved in the
 * token's favour. This module resolves it against the token, because the
 * claim does not contain the evidence needed to keep it, and a revocation
 * that should not have happened costs one re authentication while the reverse
 * costs a live session after a logout.
 *
 * Stated as a single integer comparison, that is the watermark ceiled to the
 * granularity the claim can express rather than floored to it:
 *
 *   revoked = claim.issuedAt < ceilDiv(watermarkMs, granularityMs)
 *
 * The two forms are the same rule. `revoked` is `earliestMs < watermarkMs`,
 * and since `earliestMs` is `issuedAt * granularityMs` with both operands
 * integers, that is exactly `issuedAt < ceilDiv(watermarkMs, granularityMs)`.
 * The interval form is what makes the decision explainable; the ceiling form
 * is what you push into a database.
 */
export function evaluateClaim(
  claim: IssuanceClaim,
  merged: MergedWatermark,
  options: EvaluateOptions = {},
): Decision {
  if (typeof claim !== 'object' || claim === null) {
    throw new SignOutError(
      `A claim must be an object with subject and issuedAt, but it was ${describe(claim)}. There is ` +
        `no sensible default for a missing claim: treating it as issued now would exempt it from ` +
        `every sign out, and treating it as issued at the epoch would revoke it always. Decode the ` +
        `token first and pass its claims.`,
      'invalidOptions',
    );
  }
  if (typeof merged !== 'object' || merged === null || typeof merged.complete !== 'boolean') {
    throw new SignOutError(
      `The second argument must be a MergedWatermark produced by mergeReplicaReadings or ` +
        `SignOutRegistry.mergedWatermarkFor, but it was ${describe(merged)}. The completeness flag ` +
        `it carries is what distinguishes "no replica knows of a sign out" from "the replicas could ` +
        `not be read", and a hand built object without it would collapse the two into an allow.`,
      'invalidOptions',
    );
  }

  const subject = assertSubject(claim.subject, 'claim.subject');
  if (merged.subject !== subject) {
    throw new SignOutError(
      `The claim is for subject ${JSON.stringify(subject)} but the merged watermark is for subject ` +
        `${JSON.stringify(merged.subject)}. Evaluating a token against another subject's watermark ` +
        `produces an answer about a user who is not making the request, and half of those answers ` +
        `are to allow a token that should have been revoked. Look the watermark up by the subject ` +
        `in the token you are evaluating.`,
      'subjectMismatch',
    );
  }

  const granularityMs = assertGranularityMs(
    claim.granularityMs ?? DEFAULT_CLAIM_GRANULARITY_MS,
    'claim.granularityMs',
  );
  const plausibility = resolvePlausibility(options.plausibleRange, 'options.plausibleRange');
  const issued = resolveInstant(claim.issuedAt, granularityMs, 'claim.issuedAt', plausibility);

  const onIncomplete = options.onIncompleteReplicaSet ?? 'revoke';
  if (onIncomplete !== 'revoke' && onIncomplete !== 'throw') {
    throw new SignOutError(
      `options.onIncompleteReplicaSet must be 'revoke' or 'throw', but it was ` +
        `${describe(onIncomplete)}. There is deliberately no 'allow': a replica set that could not ` +
        `be read fully is the exact condition under which a sign out is invisible, so allowing on ` +
        `it would turn a partial outage into a silent bypass of every logout that happened during ` +
        `the outage.`,
      'invalidOptions',
    );
  }

  const watermark = merged.watermark;
  const base = {
    subject,
    claim: issued,
    watermark,
    missingReplicas: merged.missingReplicas,
    staleReplicas: merged.staleReplicas,
  };

  if (watermark === null) {
    if (!merged.complete) return incomplete(base, merged, onIncomplete, null);
    return {
      ...base,
      revoked: false,
      reason: 'noWatermark',
      threshold: null,
      forcedByTruncation: false,
    };
  }

  // The ceiling, not the floor. See the comment above this function.
  const threshold = ceilDiv(watermark.effectiveMs, granularityMs);
  const revoked = issued.value < threshold;

  if (!revoked) {
    if (!merged.complete) return incomplete(base, merged, onIncomplete, threshold);
    return {
      ...base,
      revoked: false,
      reason: 'issuedAtOrAfterWatermark',
      threshold,
      forcedByTruncation: false,
    };
  }

  // Proven only when the claim's whole interval lies before the watermark.
  // Anything else is the straddle, which is a revocation the data forced
  // rather than one it demonstrated, and reporting the difference is what
  // lets an operator see the cost of the claim's resolution.
  const proven = issued.beforeMs <= watermark.effectiveMs;
  return {
    ...base,
    revoked: true,
    reason: proven ? 'issuedBeforeWatermark' : 'straddlesWatermark',
    threshold,
    forcedByTruncation: !proven,
  };
}

function incomplete(
  base: Omit<Decision, 'revoked' | 'reason' | 'threshold' | 'forcedByTruncation'>,
  merged: MergedWatermark,
  onIncomplete: 'revoke' | 'throw',
  threshold: number | null,
): Decision {
  if (onIncomplete === 'throw') {
    throw new SignOutError(
      `The replica set for subject ${JSON.stringify(merged.subject)} was incomplete, so no ` +
        `watermark could be proved current. Replicas that sent nothing: ` +
        `[${merged.missingReplicas.map((r) => JSON.stringify(r)).join(', ')}]. Replicas whose ` +
        `reading was too old to count: ` +
        `[${merged.staleReplicas.map((r) => JSON.stringify(r)).join(', ')}]. The replicas that did ` +
        `answer would have allowed this token, but a sign out that reached only a replica you could ` +
        `not read is invisible to the merge, so allowing here would let a logout be undone by an ` +
        `outage. Retry the read, or set onIncompleteReplicaSet to 'revoke' to fail closed instead ` +
        `of raising.`,
      'incompleteReplicaSet',
    );
  }
  return { ...base, revoked: true, reason: 'incompleteReplicaSet', threshold, forcedByTruncation: false };
}

/**
 * Merges the replica readings for the claim's subject and evaluates against
 * the result. The convenience path for a request handler.
 */
export function evaluateAgainstReplicas(
  claim: IssuanceClaim,
  readings: readonly ReplicaReading[],
  options: QuorumOptions & EvaluateOptions,
): Decision {
  if (typeof claim !== 'object' || claim === null) {
    throw new SignOutError(
      `A claim must be an object with subject and issuedAt, but it was ${describe(claim)}. Decode ` +
        `the token and pass its claims, since there is no safe default for a claim that is not ` +
        `there.`,
      'invalidOptions',
    );
  }
  const subject = assertSubject(claim.subject, 'claim.subject');
  const merged = mergeReplicaReadings(subject, readings, options);
  return evaluateClaim(claim, merged, options);
}
