/**
 * Every refusal in this module is a `SignOutError` carrying a machine
 * readable `code`.
 *
 * WHY a dedicated class rather than plain `Error`: callers of a revocation
 * check sit on the request path, and the tempting catch block around a
 * revocation check is `catch { return allowed; }`. A typed code lets the
 * caller separate "your input was malformed" from "the replica set could
 * not be read", which are the same exception shape but very different
 * incident reports, and it makes a blanket fail open catch obvious in
 * review instead of invisible.
 */
export type SignOutErrorCode =
  /** A subject identifier was missing, not a string, or empty. */
  | 'invalidSubject'
  /** A timestamp was not a non negative safe integer. */
  | 'invalidInstant'
  /** A granularity was not a positive safe integer number of milliseconds. */
  | 'invalidGranularity'
  /** A timestamp resolved far outside the configured plausible range. */
  | 'implausibleInstant'
  /** value multiplied by granularity would exceed exact integer precision. */
  | 'precisionLoss'
  /** A watermark and a claim disagreed about which subject they describe. */
  | 'subjectMismatch'
  /** A reading arrived from a replica that is not in the declared roster. */
  | 'unknownReplica'
  /** Two readings for the same replica and subject were supplied at once. */
  | 'duplicateReading'
  /** The declared replica roster was empty or contained a duplicate. */
  | 'invalidRoster'
  /** A reading claimed to be current at a time further ahead than tolerated. */
  | 'readingFromTheFuture'
  /** Replicas were missing or stale and the caller asked to be told. */
  | 'incompleteReplicaSet'
  /** A serialized snapshot was malformed, truncated, or of an unknown version. */
  | 'invalidSnapshot'
  /** An options object contained a value this module will not guess about. */
  | 'invalidOptions';

export class SignOutError extends Error {
  constructor(
    message: string,
    readonly code: SignOutErrorCode,
  ) {
    super(message);
    this.name = 'SignOutError';
  }
}
