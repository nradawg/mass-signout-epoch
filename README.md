# mass-signout-epoch

Per subject "revoke everything issued before T" watermarks, evaluated against issuance claims that are coarser than the sign out that is supposed to kill them.

```ts
import { evaluateAgainstReplicas } from 'mass-signout-epoch';

const decision = evaluateAgainstReplicas(
  { subject: 'user_8143', issuedAt: 1767225600 },   // JWT iat, a count of seconds
  [
    { replica: 'us-east',    subject: 'user_8143', signedOutAt: 1767225600100, asOfMs: now },
    { replica: 'us-west',    subject: 'user_8143', signedOutAt: null,          asOfMs: now },
    { replica: 'eu-central', subject: 'user_8143', signedOutAt: null,          asOfMs: now },
  ],
  {
    replicas: ['us-east', 'us-west', 'eu-central'],  // the roster that must answer
    nowMs: now,
    maxStalenessMs: 5_000,
  },
);

decision.revoked;            // true
decision.reason;             // 'straddlesWatermark'
decision.threshold;          // 1767225601, the value for `WHERE iat < ?`
decision.forcedByTruncation; // true: the claim could not exonerate this token
```

## The comparison that lets a token outlive the logout

The sign out is recorded in milliseconds. A JWT `iat` is a count of seconds. Every implementation reaches for the same move first, which is to put both onto the claim's grid:

```ts
revoked = claim.iat < Math.floor(watermarkMs / 1000);   // wrong
```

A global sign out at `12:00:00.100`. A token minted 900 ms later, at `12:00:00.900`, carries `iat = 12:00:00`. The floor puts the watermark at `12:00:00` as well. `12:00:00 < 12:00:00` is false, so the token is allowed, and it keeps its full remaining hour.

The floor discarded the `.100`, and then the comparison used the discarded value as though it were the truth. In a service that mints a token on nearly every request, that is up to a full second of post logout credentials, each good for its whole lifetime. Nothing errors, nothing logs, and the incident review concludes the logout worked. Every fixture written with whole seconds a minute apart agrees.

## What this does instead

A recorded timestamp is a count of granularity units, and it denotes the half open interval

```
[ value * granularityMs , value * granularityMs + granularityMs )
```

not the single instant at its lower bound. `iat = 1767225600` does not mean the token was minted at `00:00:00.000`. It means the token was minted somewhere inside `[00:00:00.000, 00:00:01.000)`, and the claim cannot say where.

So the comparison is between the claim's interval and the watermark, and only three answers are possible:

| | |
|---|---|
| `claim.beforeMs <= watermark` | the whole interval is before the sign out, revoked and proved |
| `claim.earliestMs >= watermark` | the whole interval is at or after it, allowed |
| otherwise | the interval contains the watermark |

The third case is the one the floor resolved in the token's favour. This module resolves it against the token: the claim does not contain the evidence needed to keep it, and a revocation that should not have happened costs one re authentication while the reverse costs a live session after a logout. The decision carries `forcedByTruncation: true` in exactly that case, so you can measure the collateral instead of guessing at it.

As a single integer comparison, that is the watermark **ceiled** to the granularity the claim can express rather than floored to it:

```ts
revoked = claim.issuedAt < ceilDiv(watermarkMs, granularityMs);
```

The two forms are the same rule. `revoked` is `earliestMs < watermarkMs`, and `earliestMs` is `issuedAt * granularityMs` with both operands integers. The interval form is what makes a decision explainable. The ceiling form is `decision.threshold`, and it is what you push into a bulk query.

## The sign out is truncated too

A sign out recorded at millisecond `M` happened somewhere inside `[M, M + 1)`. So a token whose own interval starts at exactly `M` cannot be shown to have been issued after it. Comparing against `M` resolves that tie in favour of the token, which is the same fail open direction one level down.

The watermark is therefore the **exclusive upper bound** of the event's interval, not the recorded value:

```ts
watermarkFromEvent({ subject, signedOutAt: 1767225600000 }).effectiveMs;  // 1767225600001
```

For a millisecond clock that widens the revoked set by one millisecond. For a sign out that was itself only recorded to the second, pass `granularityMs: 1000` and it widens by a second, which is the honest cost of that recorder.

## One lagging replica un revokes everything

Watermarks merge across replicas by **maximum**, and by nothing else. A watermark only ever moves forward, so of two values for the same subject the larger has seen more sign outs. Taking the newest reading by arrival, or the first replica to answer, or the last write, picks the lagging replica's older epoch some of the time, and an older epoch un revokes every session it is asked about. That failure needs a replica to be behind at the moment of the check, so it does not reproduce on demand.

Maximum handles a replica that answers with stale data. It cannot handle a replica that does not answer at all:

- A replica reporting `signedOutAt: null` has looked and found nothing. That is an answer, and the merge folds it in.
- A replica that sent no reading is a hole. Under asynchronous replication a sign out can exist on exactly one replica, so the maximum over the replicas that did answer is a lower bound on the true watermark and nothing more.

That is why the roster is a required input rather than something inferred from the readings. An inferred roster is complete by construction, which makes the one case that matters invisible. A merge reports `missingReplicas`, `staleReplicas`, and `respondingReplicas`, and `complete` is true only when every roster member answered with a fresh reading.

An incomplete replica set revokes. It raises instead if you pass `onIncompleteReplicaSet: 'throw'`, which is worth using on a control plane where a hard failure beats mass revocation. Neither fires when the replicas that did answer already prove the token is revoked, because a watermark only advances and nothing the missing ones could say would change that. There is deliberately no `'allow'`.

A reading older than `maxStalenessMs` stops counting as an answer but still contributes its watermark, since an old watermark is still a true lower bound. A reading dated ahead of `nowMs` beyond `clockSkewToleranceMs` is refused outright: a reading from the future always passes the freshness check, so accepting one means the replica with the wrong clock can never be judged stale again.

## Refusals

The module will not guess when the input is ambiguous, because every guess available here has a branch that fails open.

- A fractional `issuedAt` means the recorder had finer resolution than the declared granularity, and there is no way to know how much finer.
- A `NaN` timestamp compares false against every watermark, which reads as "not revoked".
- A wall clock timestamp that resolves far outside a plausible range is refused, with the likely unit named. A millisecond value read as a count of seconds dates the token about fifty thousand years out, and a future dated token is never before any watermark, so it survives every sign out forever. The mirrored mistake lands in 1970 and revokes nothing. Pass `plausibleRange: false` if you are deliberately working outside the window.
- Two readings from one replica, a reading from a replica outside the roster, a duplicated roster entry, and a watermark for a different subject than the claim are all refused rather than reconciled.
- A snapshot carries a redundant `count`. A truncated transfer is still valid JSON with fewer subjects in it, and a missing subject is indistinguishable from a subject who never signed out.

Every message says what went wrong, why it matters, and what to do about it.

## Known limitations

**This is a watermark, not a token blocklist.** It answers "was this issued before the sign out", which is the right question for bulk revocation and the wrong one for revoking a single session. A per token identifier is a different data structure.

**The fail closed window is as wide as your coarsest input.** With a second granularity `iat`, every token minted in the same second as a sign out is revoked, including the ones minted legitimately after it. `forcedByTruncation` counts them. If that rate matters, the fix is a finer claim, not a looser comparison: pass `granularityMs: 1` once your issuer records milliseconds.

**A complete replica set is not a quorum protocol.** `complete` means every roster member returned a fresh reading. It does not establish that those readings reflect a linearizable view, and it cannot detect a sign out that has not yet been durably written anywhere. If your store offers a read that is guaranteed to observe all committed writes, that read is stronger than this merge.

**`SignOutRegistry.evaluate` treats the registry as authoritative.** It reports `complete: true` because a registry always knows its own contents, which is only the same as knowing the truth for a single writer deployment. If sign outs are written to several replicas, read them and use `mergeReplicaReadings`.

**Timestamps are numbers, not BigInt.** Values whose interval would run past `Number.MAX_SAFE_INTEGER` are refused rather than silently rounded, so a granularity coarse enough to overflow is a refusal instead of a wrong answer.

**Nothing here reads or verifies a token.** Signature checks, audience, and expiry are your job, and a revocation check on an unverified claim is theatre.

## Test

```bash
npm install
npm test   # 101 tests: truncation, boundary ties, replica staleness, snapshots, malformed input
```

The truncation suite runs the naive floored comparison alongside this one and asserts they disagree, on every one of the 1000 sub second offsets where the naive version allows a token that should be dead.

## License

MIT
