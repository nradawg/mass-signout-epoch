/**
 * mass-signout-epoch: per subject "revoke everything issued before T"
 * watermarks, evaluated against issuance claims that are coarser than the
 * sign out that is supposed to kill them.
 *
 * A global sign out is recorded in milliseconds. A JWT `iat` is a count of
 * seconds. Those two facts are the whole problem. Putting them onto the same
 * grid by flooring the watermark to a second lets a token minted 900 ms after
 * the logout carry an `iat` equal to the floored watermark, compare as not
 * before it, and keep its full remaining lifetime. Every fixture written with
 * whole seconds a minute apart agrees that the logout worked.
 *
 * This module treats a truncated `iat` as the one second interval it actually
 * denotes, revokes whenever that interval has not been shown to start at or
 * after the watermark, and merges watermarks across replicas by maximum so
 * that one lagging replica cannot answer with an older epoch and un revoke
 * every session it is asked about. Where the recorded data cannot settle the
 * question, it revokes.
 */
export { SignOutError, type SignOutErrorCode } from './errors.js';

export {
  DEFAULT_CLAIM_GRANULARITY_MS,
  DEFAULT_EVENT_GRANULARITY_MS,
  DEFAULT_PLAUSIBLE_RANGE,
  MILLIS_PER_SECOND,
  type Instant,
  type Plausibility,
  type PlausibleRange,
  ceilDiv,
} from './time.js';

export {
  type MergedWatermark,
  type QuorumOptions,
  type ReplicaReading,
  type SignOutEvent,
  type Watermark,
  type WatermarkOptions,
  mergeReplicaReadings,
  mergeWatermarks,
  watermarkFromEvent,
} from './watermark.js';

export {
  type Decision,
  type DecisionReason,
  type EvaluateOptions,
  type IssuanceClaim,
  evaluateAgainstReplicas,
  evaluateClaim,
} from './evaluate.js';

export {
  type MergeSummary,
  type RegistryOptions,
  type RegistrySnapshot,
  type SerializedWatermark,
  SignOutRegistry,
} from './registry.js';
