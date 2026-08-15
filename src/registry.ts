/**
 * A single replica's watermark table, plus the transport between replicas.
 *
 * The registry is deliberately small. It holds one watermark per subject, it
 * only ever moves a watermark forward, and it can be serialized and merged
 * into another registry by the same maximum rule that governs the read path.
 */
import { SignOutError } from './errors.js';
import {
  type Decision,
  type EvaluateOptions,
  type IssuanceClaim,
  evaluateClaim,
} from './evaluate.js';
import {
  type MergedWatermark,
  type SignOutEvent,
  type Watermark,
  type WatermarkOptions,
  mergeWatermarks,
  watermarkFromEvent,
} from './watermark.js';
import {
  type Plausibility,
  assertGranularityMs,
  assertSubject,
  describe,
  resolvePlausibility,
} from './time.js';

export interface RegistryOptions extends WatermarkOptions {
  /**
   * Name of the replica this registry represents.
   *
   * It appears in snapshots and in the `respondingReplicas` of any decision
   * made from this registry alone, so an audit can tell which machine's view
   * a decision came from.
   */
  readonly replica?: string;
}

export interface SerializedWatermark {
  readonly subject: string;
  readonly signedOutAt: number;
  readonly granularityMs: number;
}

export interface RegistrySnapshot {
  readonly version: 1;
  readonly replica: string;
  /**
   * How many entries the snapshot should contain.
   *
   * WHY a redundant count: a truncated transfer produces a snapshot that is
   * still valid JSON with fewer subjects in it, and a missing subject is
   * indistinguishable from a subject who never signed out. That is the replica
   * staleness bug arriving through the serialization layer instead of the read
   * path, and it silently un revokes everyone whose entry was dropped.
   */
  readonly count: number;
  readonly watermarks: readonly SerializedWatermark[];
}

export interface MergeSummary {
  /** Subjects this registry had never seen. */
  readonly added: readonly string[];
  /** Subjects whose watermark moved forward. */
  readonly advanced: readonly string[];
  /** Subjects where the incoming watermark was not newer. */
  readonly unchanged: readonly string[];
}

export class SignOutRegistry {
  readonly replica: string;
  private readonly plausibility: Plausibility;
  private readonly table = new Map<string, Watermark>();

  constructor(options: RegistryOptions = {}) {
    this.replica = options.replica === undefined ? 'local' : assertSubject(options.replica, 'options.replica');
    this.plausibility = resolvePlausibility(options.plausibleRange, 'options.plausibleRange');
  }

  get size(): number {
    return this.table.size;
  }

  subjects(): string[] {
    return [...this.table.keys()];
  }

  /**
   * Records a sign out and returns the resulting watermark.
   *
   * WHY the recorded event is merged rather than assigned: sign out events
   * arrive out of order all the time, from a retried webhook, a replayed
   * queue, or two admin actions racing. Assigning would let a redelivered
   * older event move the watermark backwards, which un revokes every session
   * issued between the two events. The stored watermark is therefore the
   * maximum of what was there and what arrived, and a late older event is a
   * no op rather than a regression.
   */
  signOut(event: SignOutEvent): Watermark {
    const incoming = watermarkFromEvent(event, { plausibleRange: this.plausibility });
    const merged = mergeWatermarks(this.table.get(incoming.subject) ?? null, incoming);
    // mergeWatermarks only returns null when both inputs are null.
    if (merged === null) throw new SignOutError(
      `Merging a recorded sign out produced no watermark, which cannot happen for a well formed ` +
        `event and indicates a bug in this module rather than in your input. Please report the ` +
        `event that triggered it.`,
      'invalidOptions',
    );
    this.table.set(merged.subject, merged);
    return merged;
  }

  watermarkFor(subject: string): Watermark | null {
    return this.table.get(assertSubject(subject, 'subject')) ?? null;
  }

  /**
   * Presents this registry as a merged watermark of a one replica roster.
   *
   * `complete` is true because a registry always knows its own contents. That
   * is only the same thing as knowing the truth when this registry is
   * authoritative for the subject. If sign outs are written to several
   * replicas and replicated asynchronously, read the others and use
   * `mergeReplicaReadings` instead, or a local read will confidently allow a
   * token that another replica has already revoked.
   */
  mergedWatermarkFor(subject: string): MergedWatermark {
    const wanted = assertSubject(subject, 'subject');
    return {
      subject: wanted,
      watermark: this.table.get(wanted) ?? null,
      complete: true,
      missingReplicas: [],
      staleReplicas: [],
      respondingReplicas: [this.replica],
    };
  }

  /** Evaluates a claim against this registry alone. See `mergedWatermarkFor`. */
  evaluate(claim: IssuanceClaim, options: EvaluateOptions = {}): Decision {
    if (typeof claim !== 'object' || claim === null) {
      throw new SignOutError(
        `A claim must be an object with subject and issuedAt, but it was ${describe(claim)}. ` +
          `Decode the token first and pass its claims.`,
        'invalidOptions',
      );
    }
    const subject = assertSubject(claim.subject, 'claim.subject');
    return evaluateClaim(claim, this.mergedWatermarkFor(subject), {
      plausibleRange: this.plausibility,
      ...options,
    });
  }

  toJSON(): RegistrySnapshot {
    const watermarks: SerializedWatermark[] = [];
    for (const watermark of this.table.values()) {
      watermarks.push({
        subject: watermark.subject,
        // The recorded value is serialized, never the derived effectiveMs.
        // Round tripping the derived value would apply the fail closed ceiling
        // a second time on load, walking the watermark forward by one
        // granularity unit on every hop between replicas.
        signedOutAt: watermark.recorded.value,
        granularityMs: watermark.recorded.granularityMs,
      });
    }
    return { version: 1, replica: this.replica, count: watermarks.length, watermarks };
  }

  static fromJSON(input: unknown, options: RegistryOptions = {}): SignOutRegistry {
    const snapshot = parseSnapshot(input);
    const registry = new SignOutRegistry({
      replica: options.replica ?? snapshot.replica,
      plausibleRange: options.plausibleRange,
    });
    for (const entry of snapshot.watermarks) {
      registry.signOut({
        subject: entry.subject,
        signedOutAt: entry.signedOutAt,
        granularityMs: entry.granularityMs,
      });
    }
    return registry;
  }

  /**
   * Folds another replica's snapshot into this one, subject by subject, by
   * maximum. Never lowers a watermark and never removes a subject.
   *
   * A subject present here but absent from the incoming snapshot is left
   * alone: absence means the other replica has not seen that sign out yet, not
   * that the sign out was undone. Watermarks have no delete.
   */
  mergeFrom(other: SignOutRegistry | unknown): MergeSummary {
    const snapshot = other instanceof SignOutRegistry ? other.toJSON() : parseSnapshot(other);
    const added: string[] = [];
    const advanced: string[] = [];
    const unchanged: string[] = [];

    for (const entry of snapshot.watermarks) {
      const incoming = watermarkFromEvent(
        { subject: entry.subject, signedOutAt: entry.signedOutAt, granularityMs: entry.granularityMs },
        { plausibleRange: this.plausibility },
      );
      const existing = this.table.get(incoming.subject) ?? null;
      if (existing === null) {
        this.table.set(incoming.subject, incoming);
        added.push(incoming.subject);
      } else if (incoming.effectiveMs > existing.effectiveMs) {
        this.table.set(incoming.subject, incoming);
        advanced.push(incoming.subject);
      } else {
        unchanged.push(incoming.subject);
      }
    }

    return { added, advanced, unchanged };
  }
}

function parseSnapshot(input: unknown): RegistrySnapshot {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new SignOutError(
      `A registry snapshot must be an object, but it was ${describe(input)}. Loading nothing would ` +
        `produce an empty watermark table, and an empty table allows every token, so a failed ` +
        `transfer would read as a successful sign out wipe.`,
      'invalidSnapshot',
    );
  }
  const candidate = input as Partial<RegistrySnapshot>;

  if (candidate.version !== 1) {
    throw new SignOutError(
      `A registry snapshot must carry version 1, but it carried ${describe(candidate.version)}. A ` +
        `snapshot written by a version of this module that stored watermarks differently would be ` +
        `loaded under the wrong interpretation, and any misreading of a watermark that lands on a ` +
        `smaller number silently un revokes sessions. Upgrade the reader, or re export the snapshot.`,
      'invalidSnapshot',
    );
  }

  const replica = assertSubject(candidate.replica, 'snapshot.replica');

  if (!Array.isArray(candidate.watermarks)) {
    throw new SignOutError(
      `snapshot.watermarks must be an array, but it was ${describe(candidate.watermarks)}. A ` +
        `snapshot with no watermarks array is a corrupt transfer, and treating it as zero ` +
        `watermarks would hand back a registry that revokes nothing.`,
      'invalidSnapshot',
    );
  }

  if (!Number.isSafeInteger(candidate.count) || candidate.count !== candidate.watermarks.length) {
    throw new SignOutError(
      `snapshot.count is ${describe(candidate.count)} but snapshot.watermarks has ` +
        `${candidate.watermarks.length} entries. The count exists to catch a truncated or partially ` +
        `written snapshot, because a dropped entry looks exactly like a subject who never signed ` +
        `out and every one of that subject's tokens would be allowed again. Re export the snapshot ` +
        `and transfer it atomically.`,
      'invalidSnapshot',
    );
  }

  const seen = new Set<string>();
  const watermarks: SerializedWatermark[] = [];
  for (const entry of candidate.watermarks) {
    if (typeof entry !== 'object' || entry === null) {
      throw new SignOutError(
        `Every entry in snapshot.watermarks must be an object, but one was ${describe(entry)}. A ` +
          `hole in the array is a lost watermark, and a lost watermark allows the tokens it was ` +
          `holding back.`,
        'invalidSnapshot',
      );
    }
    const record = entry as Partial<SerializedWatermark>;
    const subject = assertSubject(record.subject, 'snapshot.watermarks[].subject');
    if (seen.has(subject)) {
      throw new SignOutError(
        `snapshot.watermarks contains subject ${JSON.stringify(subject)} more than once. Two ` +
          `watermarks for one subject means the writer merged them by something other than maximum ` +
          `or did not merge them at all, and this module will not pick between them, because ` +
          `picking the smaller is exactly the mistake that un revokes a session. Deduplicate by ` +
          `subject, keeping the later sign out.`,
        'invalidSnapshot',
      );
    }
    seen.add(subject);
    // The granularity is required rather than defaulted, because defaulting it
    // reinterprets the recorded number: a value counted in seconds read as
    // milliseconds moves the watermark to 1970 and revokes nothing at all.
    if (record.granularityMs === undefined) {
      throw new SignOutError(
        `The snapshot entry for subject ${JSON.stringify(subject)} has no granularityMs. Without ` +
          `it the recorded number has no unit, and guessing one reinterprets the sign out by a ` +
          `factor of a thousand in whichever direction the guess was wrong. Write snapshots with ` +
          `SignOutRegistry.toJSON, which always includes the granularity.`,
        'invalidSnapshot',
      );
    }
    const granularityMs = assertGranularityMs(record.granularityMs, 'snapshot.watermarks[].granularityMs');
    watermarks.push({ subject, signedOutAt: record.signedOutAt as number, granularityMs });
  }

  return { version: 1, replica, count: watermarks.length, watermarks };
}
