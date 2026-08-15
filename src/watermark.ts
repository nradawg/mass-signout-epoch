/**
 * Sign out events, watermarks, and the merge across replicas.
 *
 * A watermark is "revoke everything this subject was issued before T". The
 * two decisions that matter here are what T is, and what happens when the
 * replicas disagree about it.
 */
import { SignOutError } from './errors.js';
import {
  DEFAULT_EVENT_GRANULARITY_MS,
  type Instant,
  type Plausibility,
  assertDurationMs,
  assertEpochMs,
  assertGranularityMs,
  assertSubject,
  describe,
  resolveInstant,
  resolvePlausibility,
} from './time.js';

export interface SignOutEvent {
  /** Stable subject identifier, normally the JWT "sub" claim. */
  readonly subject: string;
  /** When the sign out was recorded, as a count of `granularityMs` units. */
  readonly signedOutAt: number;
  /** Resolution of `signedOutAt`. Defaults to 1, matching `Date.now()`. */
  readonly granularityMs?: number;
}

export interface Watermark {
  readonly subject: string;
  /**
   * The instant used for comparison, epoch milliseconds.
   *
   * This is the EXCLUSIVE UPPER BOUND of the recorded event's interval, not
   * its lower bound. See `watermarkFromEvent` for why.
   */
  readonly effectiveMs: number;
  /** The event exactly as recorded, kept so an audit can reconstruct the decision. */
  readonly recorded: Instant;
}

export interface WatermarkOptions {
  /** Plausible range for wall clock timestamps, or false to disable the check. */
  readonly plausibleRange?: Plausibility;
}

/**
 * Turns a recorded sign out into the watermark that will be compared against.
 *
 * WHY the upper bound and not the recorded value: the event timestamp is
 * truncated too. A sign out recorded at millisecond M happened at some unknown
 * moment inside [M, M + granularity), so a token whose own interval starts at
 * exactly M cannot be shown to have been issued after the sign out. Using M
 * itself as the watermark resolves that tie in favour of the token, which is
 * the fail open direction: it leaves a credential alive across a logout on the
 * strength of a comparison the recorded data cannot actually support. Using
 * the upper bound resolves the same tie in favour of the sign out. The cost is
 * that tokens issued inside the event's own granularity window are revoked
 * even though some of them were legitimately later, and that cost is one
 * millisecond wide for a millisecond clock.
 */
export function watermarkFromEvent(event: SignOutEvent, options: WatermarkOptions = {}): Watermark {
  if (typeof event !== 'object' || event === null) {
    throw new SignOutError(
      `A sign out event must be an object with subject and signedOutAt, but it was ` +
        `${describe(event)}. Recording nothing is indistinguishable from recording a sign out that ` +
        `revokes nothing, and this module will not treat one as the other.`,
      'invalidOptions',
    );
  }
  const subject = assertSubject(event.subject, 'event.subject');
  const granularityMs = assertGranularityMs(
    event.granularityMs ?? DEFAULT_EVENT_GRANULARITY_MS,
    'event.granularityMs',
  );
  const plausibility = resolvePlausibility(options.plausibleRange, 'options.plausibleRange');
  const recorded = resolveInstant(event.signedOutAt, granularityMs, 'event.signedOutAt', plausibility);

  return { subject, effectiveMs: recorded.beforeMs, recorded };
}

/**
 * Combines two watermarks for the same subject.
 *
 * WHY maximum and never anything else: a watermark only ever moves forward,
 * so of two values for the same subject the larger is the one that has seen
 * more sign outs. Taking the newest reading by arrival time, or the value from
 * whichever replica answered first, or the last write, all pick the lagging
 * replica's older epoch some of the time, and an older epoch un revokes every
 * session it is asked about. That failure is invisible in testing because it
 * needs a replica to be behind at the moment of the check.
 */
export function mergeWatermarks(a: Watermark | null, b: Watermark | null): Watermark | null {
  if (a === null) return b;
  if (b === null) return a;
  if (a.subject !== b.subject) {
    throw new SignOutError(
      `Cannot merge a watermark for subject ${JSON.stringify(a.subject)} with a watermark for ` +
        `subject ${JSON.stringify(b.subject)}. Merging across subjects would apply one user's sign ` +
        `out to another user's sessions, which either revokes an uninvolved user or, when the other ` +
        `watermark is older, leaves the signed out user's tokens alive. Group readings by subject ` +
        `before merging them.`,
      'subjectMismatch',
    );
  }
  return b.effectiveMs > a.effectiveMs ? b : a;
}

/** One replica's answer about one subject. */
export interface ReplicaReading {
  /** Which replica answered. Must appear in the declared roster. */
  readonly replica: string;
  readonly subject: string;
  /**
   * The recorded sign out, or `null` when this replica knows of no sign out.
   *
   * `null` is an answer. A replica that did not answer at all is a different
   * thing entirely and is expressed by leaving the reading out.
   */
  readonly signedOutAt: number | null;
  /** Resolution of `signedOutAt`. Defaults to 1. */
  readonly granularityMs?: number;
  /** When this replica's state was known current, epoch milliseconds. */
  readonly asOfMs: number;
}

export interface QuorumOptions extends WatermarkOptions {
  /**
   * Every replica that is expected to answer.
   *
   * WHY the roster is required rather than inferred from the readings: an
   * inferred roster is always complete by construction, so the one case that
   * matters, a replica that failed to answer, becomes invisible.
   */
  readonly replicas: readonly string[];
  /** Current time, epoch milliseconds. */
  readonly nowMs: number;
  /** How old a reading may be before it stops counting as an answer. */
  readonly maxStalenessMs: number;
  /**
   * How far ahead of `nowMs` a reading's `asOfMs` may be before it is refused.
   * Defaults to 0.
   */
  readonly clockSkewToleranceMs?: number;
}

export interface MergedWatermark {
  readonly subject: string;
  /** Maximum across the replicas that answered, or null when none knew of a sign out. */
  readonly watermark: Watermark | null;
  /** True only when every replica in the roster answered with a fresh reading. */
  readonly complete: boolean;
  /** Roster members that supplied no reading at all. */
  readonly missingReplicas: readonly string[];
  /** Roster members whose reading was older than `maxStalenessMs`. */
  readonly staleReplicas: readonly string[];
  /** Roster members whose fresh reading was counted. */
  readonly respondingReplicas: readonly string[];
}

/**
 * Merges every replica's answer for one subject into a single watermark plus
 * an honest account of who did not answer.
 *
 * A missing replica is not the same as a replica reporting no sign out. Under
 * asynchronous replication a sign out can exist on exactly one replica, so the
 * maximum over the replicas that did answer is a lower bound on the true
 * watermark and nothing more. That is why incompleteness is reported instead
 * of being folded away, and why the evaluator treats it as a reason to revoke
 * rather than a reason to allow.
 */
export function mergeReplicaReadings(
  subject: string,
  readings: readonly ReplicaReading[],
  options: QuorumOptions,
): MergedWatermark {
  const wanted = assertSubject(subject, 'subject');
  const roster = assertRoster(options.replicas);
  const plausibility = resolvePlausibility(options.plausibleRange, 'options.plausibleRange');
  const nowMs = assertEpochMs(options.nowMs, 'options.nowMs', plausibility);
  const maxStalenessMs = assertDurationMs(options.maxStalenessMs, 'options.maxStalenessMs');
  const skewToleranceMs = assertDurationMs(
    options.clockSkewToleranceMs ?? 0,
    'options.clockSkewToleranceMs',
  );

  if (!Array.isArray(readings)) {
    throw new SignOutError(
      `readings must be an array of replica readings, but it was ${describe(readings)}. An absent ` +
        `list of readings is not an empty set of sign outs, it is a failed read of the replica set, ` +
        `and the two must not produce the same answer.`,
      'invalidOptions',
    );
  }

  const seen = new Set<string>();
  const responding: string[] = [];
  const stale: string[] = [];
  let merged: Watermark | null = null;

  for (const reading of readings) {
    if (typeof reading !== 'object' || reading === null) {
      throw new SignOutError(
        `Every entry in readings must be an object, but one was ${describe(reading)}. A hole in the ` +
          `readings array is a replica whose answer was lost in transit, and skipping it silently ` +
          `would count a lost answer as a present one.`,
        'invalidOptions',
      );
    }
    const replica = assertSubject(reading.replica, 'reading.replica');
    const readingSubject = assertSubject(reading.subject, 'reading.subject');

    if (readingSubject !== wanted) {
      throw new SignOutError(
        `A reading from replica ${JSON.stringify(replica)} is for subject ` +
          `${JSON.stringify(readingSubject)} but the merge is for subject ` +
          `${JSON.stringify(wanted)}. Folding another subject's watermark into this one would ` +
          `revoke sessions that were never signed out, or, when that subject's watermark is older, ` +
          `count a replica as having answered about a subject it said nothing about. Filter the ` +
          `readings by subject before merging.`,
        'subjectMismatch',
      );
    }

    if (!roster.has(replica)) {
      throw new SignOutError(
        `A reading arrived from replica ${JSON.stringify(replica)}, which is not in the declared ` +
          `roster [${[...roster].map((r) => JSON.stringify(r)).join(', ')}]. A misspelled replica ` +
          `name would leave the replica it was meant to be counted as permanently missing while the ` +
          `misspelled one contributes its watermark anyway, so the completeness check and the merge ` +
          `would be describing two different sets of machines. Correct the name, or add the replica ` +
          `to options.replicas.`,
        'unknownReplica',
      );
    }

    if (seen.has(replica)) {
      throw new SignOutError(
        `Replica ${JSON.stringify(replica)} supplied more than one reading for subject ` +
          `${JSON.stringify(wanted)}. This module will not guess which one is current: silently ` +
          `taking the larger would let a stale high reading outrank the replica's own fresh answer, ` +
          `and taking the last would depend on array order. Deduplicate by replica first, keeping ` +
          `the reading with the newest asOfMs.`,
        'duplicateReading',
      );
    }
    seen.add(replica);

    const asOfMs = assertEpochMs(reading.asOfMs, 'reading.asOfMs', plausibility);
    if (asOfMs > nowMs + skewToleranceMs) {
      throw new SignOutError(
        `Replica ${JSON.stringify(replica)} reported asOfMs ${asOfMs}, which is ` +
          `${asOfMs - nowMs} milliseconds ahead of nowMs ${nowMs} and beyond the tolerated skew of ` +
          `${skewToleranceMs} milliseconds. A reading from the future always passes the staleness ` +
          `check, so accepting it would mean a replica with a fast or wrong clock can never be ` +
          `judged stale again, which is precisely the replica whose answers should be trusted ` +
          `least. Fix the clock, or raise clockSkewToleranceMs to the skew you are willing to ` +
          `accept.`,
        'readingFromTheFuture',
      );
    }

    // WHY staleness demotes a reading to a non answer rather than dropping its
    // watermark: an old reading's watermark is still a true lower bound, since
    // watermarks only advance, so it is safe to fold in. What it cannot do is
    // stand in for the replica having been consulted, because the sign out
    // that matters may have landed after the reading was taken.
    const fresh = nowMs - asOfMs <= maxStalenessMs;

    if (reading.signedOutAt === undefined) {
      throw new SignOutError(
        `The reading from replica ${JSON.stringify(replica)} has no signedOutAt field. An absent ` +
          `field is how a failed lookup and a genuine "this replica knows of no sign out" become ` +
          `indistinguishable, and only one of those two should let a token through. Send ` +
          `signedOutAt: null to mean the replica looked and found nothing.`,
        'invalidInstant',
      );
    }

    if (reading.signedOutAt !== null) {
      const granularityMs = assertGranularityMs(
        reading.granularityMs ?? DEFAULT_EVENT_GRANULARITY_MS,
        'reading.granularityMs',
      );
      const watermark = watermarkFromEvent(
        { subject: wanted, signedOutAt: reading.signedOutAt, granularityMs },
        { plausibleRange: plausibility },
      );
      merged = mergeWatermarks(merged, watermark);
    }

    if (fresh) responding.push(replica);
    else stale.push(replica);
  }

  const missing = [...roster].filter((replica) => !seen.has(replica));

  return {
    subject: wanted,
    watermark: merged,
    complete: missing.length === 0 && stale.length === 0,
    missingReplicas: missing,
    staleReplicas: stale,
    respondingReplicas: responding,
  };
}

function assertRoster(replicas: unknown): Set<string> {
  if (!Array.isArray(replicas) || replicas.length === 0) {
    throw new SignOutError(
      `options.replicas must be a non empty array naming every replica expected to answer, but it ` +
        `was ${describe(replicas)}. With no roster there is nothing to compare the readings ` +
        `against, so a read that returned zero replicas would look exactly like a read of a fully ` +
        `healthy replica set that knows of no sign outs, and every token would be allowed. Name the ` +
        `replicas you query.`,
      'invalidRoster',
    );
  }
  const roster = new Set<string>();
  for (const replica of replicas) {
    const name = assertSubject(replica, 'options.replicas entry');
    if (roster.has(name)) {
      throw new SignOutError(
        `options.replicas lists ${JSON.stringify(name)} more than once. A duplicated roster entry ` +
          `makes the roster larger than the set of machines that can actually answer, so the merge ` +
          `would be permanently incomplete and every evaluation would fail closed for a reason that ` +
          `does not exist. List each replica once.`,
        'invalidRoster',
      );
    }
    roster.add(name);
  }
  return roster;
}
