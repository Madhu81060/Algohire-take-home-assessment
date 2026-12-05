# ParikshaHub Event & Queue Catalogue

All asynchronous communication in ParikshaHub flows through an append-only **Event Broker** (Redis Streams in Docker / SQLite-backed `broker-local` in local mode) and **Priority Work Queues** (Redis Sorted Sets + DLQ lists / durable local job tables). Every event is written atomically via each service's **Transactional Outbox** (`outbox_events`) and processed idempotently via `processed_events(event_id, consumer_group)`.

---

## 1. Standard Event Envelope

```json
{
  "eventId": "evt_7f9a2c4b1e083d12",
  "eventType": "ApplicationFeePaid",
  "schemaVersion": 2,
  "occurredAt": "2026-12-05T10:00:00.000Z",
  "producer": "application-service",
  "correlationId": "cor_9a1b2c3d4e5f",
  "aggregateId": "CAND-2026-00001",
  "payload": {}
}
```

---

## 2. Domain Events Catalogue

| Event Type | Versions | Producer | Consumers | Key Payload Fields | Notes / Evolution |
|---|---|---|---|---|---|
| `ApplicationFeePaid` | `v1`, `v2` | `application-service` | `allocation-service` | **v1:** `candidateId, applicationId, amountInr, paymentId, paidAt`<br>**v2 adds:** `feeWaived, reconciliationSource, gatewayRef` + candidate prefs & accessibility | **Scenario 17:** Consumers run `upcastApplicationFeePaidToV2()` so `v1` and `v2` producers/consumers coexist without breaking. |
| `CandidatePhotoUpdated` | `v1` | `application-service` | `admitcard-service` | `candidateId, photoKey, photoHash, photoVersion, updatedAt` | Immediately revokes active admit card QR and enqueues **Priority 1** reissue. |
| `AllocationCompleted` | `v1` | `allocation-service` | `admitcard-service`, `scoring-service` | `runId, totalAllocated, fingerprint, assignments[]` | Projects seat & shift assignments into downstream services without DB sharing. |
| `CentreCancelled` | `v1` | `allocation-service` | Audit / Ops | `centreCode, reason, movedCount, untouchedCount, cancelledAt` | Emitted alongside per-candidate reallocations. |
| `CandidateReallocated` | `v1` | `allocation-service` | `admitcard-service` | `candidateId, oldCentreCode, newCentreCode, newCentreName, district, shift, seatNumber, isGroundFloor, scribeAssigned, reason` | Triggers immediate old QR revocation + **Priority 1** admit card regeneration. |
| `AdmitCardRevoked` | `v1` | `admitcard-service` | Audit / Ops | `candidateId, revokedAt, reason, nextVersion` | Guarantees instant QR invalidation (Invariant 8). |
| `AdmitCardIssued` | `v1` | `admitcard-service` | `notification-service` | `cardId, candidateId, version, status, centreCode, centreName, shift, photoHash, qrToken, phone, reason, issuedAt` | When `version > 1` (reissue), triggers Priority-1 candidate SMS notification. |
| `AttendanceSynced` | `v1` | `allocation-service` | `scoring-service` | `centreCode, syncedAt, records[{ candidateId, shift, status }]` | Out-of-order safe: retroactively flags already-scored sheets for `ABSENT` candidates (Scenario 15). |
| `SheetUploaded` | `v1` | `scoring-service` | Audit / Ops | `sheetId, candidateId, shift, hubId, imageSha256, status` | Emitted after S3 object storage commit. |
| `SheetFlaggedForReview` | `v1` | `scoring-service` | Human Review Console | `sheetId, candidateId, shift, hubId, imageSha256, status` | Machine-unreadable sheets isolated for human verification (Scenario 8). |
| `SheetCorruptAlert` | `v1` | `scoring-service` | Ops / Reviewer Alerts | `alertId, sheetId, candidateId, hubId, errorMessage, createdAt` | Emitted when `worker-scoring` routes a corrupt image to DLQ (Scenario 16). |
| `SheetScored` | `v1` | `scoring-service` | Audit / Saga | `sheetId, candidateId, shift, imageSha256, keyVersion, rawMarks, wrongCount` | Every mark linked to image hash + key version (Invariant 5). |
| `RevisedKeyPublished` | `v1` | `scoring-service` | Re-scoring Saga | `keyId, shift, version, status, reason, publishedAt` | Coordinates re-scoring of all valid sheets in affected shift(s). |
| `ObjectionResolved` | `v1` | `scoring-service` | Finance / Audit | `objectionId, candidateId, decision, refundId, refundAmountInr` | Emitted exactly once on upheld objection refund (Invariant 1). |
| `NormalisationCompleted` | `v1` | `scoring-service` | Audit / Publication | `normVersion, keyVersion, candidateCount, overallMean, overallStdDev, shiftStats, reason` | Versioned normalisation metadata. |
| `ResultPublished` | `v1` | `scoring-service` | `results-service`, `notification-service` | `revisionNumber, keyVersion, normVersion, reason, publishAt, publishedAt, totalVacancies, entries[]` | Builds CQRS read model & enqueues candidate notifications + signed department webhooks. Replayable for Scenario 18! |
| `ResultRevisionPublished` | `v1` | `scoring-service` | `results-service`, `notification-service` | Same as `ResultPublished` with `revisionNumber >= 2` | Revokes superseded selection QRs, preserves prior revision history, notifies affected departments (Scenario 14). |

---

## 3. Priority Queues, Retry Backoff & Dead-Letter Queues (DLQ)

| Queue | Producer | Worker | Priorities | Lease / Crash Recovery | Retry & DLQ Policy |
|---|---|---|---|---|---|
| `admitcard` | `admitcard-service` | `worker-admitcard` (xN) | `1` = Photo update / Centre-cancel reissue (URGENT)<br>`10` = Bulk release | 5s lease (2.5s in local tests); expired leases from killed workers auto-reclaimed. | Exponential backoff (`200ms * 2^attempt`, max 4 attempts), then DLQ. Commit endpoint is idempotent on `(candidateId, version)`. |
| `scoring` | `scoring-service` | `worker-scoring` (xN) | `2` = Human-reviewed sheets<br>`3` = Revised-key re-scoring<br>`5` = Initial scoring | 5s lease; killed worker jobs auto-reclaimed without gaps or double-scoring (`UNIQUE(candidate_id, key_version)`). | Transient errors retry up to 4x with backoff. **Corrupt images (`422` / bad header) jump immediately to DLQ (`forceDlq: true`)** + emit `SheetCorruptAlert`, never blocking jobs behind them. |
| `notifications` | `notification-service` | `worker-notifications` (xN) | `1` = Admit card reissue<br>`2` = WhatsApp fallback<br>`5` = Bulk result SMS | 8s lease; DB enforces `UNIQUE(notification_id, candidate_id, channel)`. | `HTTP 429` rate limit triggers back-pressure requeue with backoff (never drops). Background reconciler detects silently dropped SMS and enqueues `WHATSAPP` fallback. |
| `webhooks` | `notification-service` | `worker-notifications` (xN) | `2` = Signed department push | 8s lease; idempotent `X-Pariksha-Delivery-Id`. | Up to **20 retries** with exponential backoff (extends past 24h in production config) so downed department servers receive every revision upon recovery. |

---

## 4. How a Recruiting Department Verifies a Webhook Notification

Every webhook POST sent by `worker-notifications` to a department endpoint includes three security headers:

- `X-Pariksha-Delivery-Id`: Unique idempotency ID (e.g. `WH-DEPT-01-REV2`)
- `X-Pariksha-Timestamp`: ISO-8601 UTC timestamp when signed
- `X-Pariksha-Signature`: Lowercase hex `HMAC-SHA256` digest over `${timestamp}.${deliveryId}.${rawJsonBody}` using the shared `WEBHOOK_SIGNING_SECRET`

### Reference Verification Code (Node.js / TypeScript)

```ts
import crypto from 'node:crypto';

export function verifyParikshaWebhook(req: {
  rawBody: string;
  headers: Record<string, string>;
}, sharedSecret: string): boolean {
  const sig = req.headers['x-pariksha-signature'] || '';
  const ts = req.headers['x-pariksha-timestamp'] || '';
  const deliveryId = req.headers['x-pariksha-delivery-id'] || '';

  // 1. Reject stale replays older than 10 minutes (optional in replay recovery)
  const expected = crypto
    .createHmac('sha256', sharedSecret)
    .update(`${ts}.${deliveryId}.${req.rawBody}`)
    .digest('hex');

  if (expected.length !== sig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sig, 'hex'));
}
```

Departments must deduplicate incoming deliveries on `X-Pariksha-Delivery-Id` and verify `revisionNumber` monotonically so out-of-order network retries never regress a newer selection revision.
