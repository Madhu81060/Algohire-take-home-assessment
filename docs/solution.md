# ParikshaHub — Solution Architecture & Engineering Decisions

## 1. Requirements Derived from the Brief

The brief deliberately supplies stakeholder statements, scale numbers, and 10 strict invariants rather than a formal specification. From those facts, we derived the following hard engineering requirements:

1. **Financial Exactness (Invariant 1):** Exam fees (₹500 or ₹0 waiver) must be charged at most once per applicant even when the payment gateway times out, sends duplicate delayed callbacks, or disagrees between webhook and status query. Upheld answer-key objections (₹100/question) must be refunded **exactly once** under concurrent adjudication retries.
2. **Deterministic, Capacity-Safe, Accessibility-First Allocation (Invariants 2 & 3):** Across 9 lakh applicants, 450 centres, 30 districts, and 3 shifts, no `(centre, shift)` may ever exceed total seats, ground-floor seats, or scribe rooms. Re-running allocation on the same applicant/centre snapshot must yield a bit-for-bit identical seat map regardless of input ordering. Emergency cancellation of a centre must relocate **only** affected candidates without disturbing anyone else.
3. **Priority-Aware, Crash-Safe Admit Card Generation & Revocation (Invariant 8):** Bulk generation (9L PDFs in object storage) must survive worker crashes with zero gaps or duplicates, while urgent photo updates or centre-cancellation reissues jump to the head of the queue. Any replaced or revoked admit card (or selection letter) must immediately return `INVALID` everywhere, including public QR verification.
4. **Resilient Scan Ingestion, Human Review Gate & Exact-Once Scoring (Invariants 4, 5, 6):** 30 district hubs upload over flaky networks; uploads must be chunked, resumable, and batch-deduplicated. Corrupt images must route straight to a Dead-Letter Queue (DLQ) with operator alerts without blocking valid sheets behind them. Machine-unreadable sheets go to a human review queue; raw scoring proceeds immediately for readable sheets, while final normalisation and result publication are hard-gated until zero review sheets remain. Every mark must cryptographically trace back to `(sheetImageSha256, answerKeyVersion, normalisationVersion)`.
5. **Atomic Result Publication, Numbered Revisions & Decoupled Read Model (Invariants 6, 7):** Nobody may see any result before the announced virtual-clock minute. Result lookups must run from an isolated CQRS read model that stays up at peak load (20L/hr) even if `scoring-service` is stopped. Corrections never overwrite history; they publish Revision `N+1` with an explicit reason and push HMAC-SHA256 signed webhooks to all affected departments (surviving 24h+ endpoint downtime).
6. **Multi-Channel Notification Reliability (Invariant 9):** Respect the SMS vendor's 100 msg/s rate limit via back-pressure, detect its 2% silent drops via reconciliation, and fall back to WhatsApp so every candidate is reached on at least one channel with zero duplicates on the same channel.
7. **Strict Privacy Isolation (Invariant 10):** Candidates can only view their own personal details, photo, admit card, answer sheet, and marks. Helpdesk agents can inspect admit card progress and provisional-vs-final mark diffs without seeing raw PII, photos, or answer sheets.
8. **Operability, Schema Evolution & Reconstructability:** All services own isolated databases, communicate through a durable broker via Transactional Outbox, tolerate side-by-side `v1` and `v2` event schemas, propagate a single `X-Correlation-Id` across HTTP/jobs/events, obey an injectable Virtual Clock, and allow deleting and rebuilding the merit list from event history with an identical SHA-256 hash.

---

## 2. Stakeholder Conflicts & Open Questions Resolved

| Conflict / Open Question | Competing Voices | Resolution Adopted |
|---|---|---|
| **When must scoring wait for the 3,000 unreadable sheets?** | Scanning agency wants non-blocking throughput; Chairman demands published results never be wrong (Invariant 6). | **Split pipeline:** Machine-readable sheets are scored immediately (no blocking during ingestion/provisional scoring). However, **shift normalisation and final result publication are hard-gated (`409 Conflict`)** until `pendingReviewCount === 0`, because shift mean/standard deviation mathematically depends on every valid sheet in the shift. |
| **Payment gateway callback vs. status query disagreement** | Finance reports timeouts, duplicate callbacks, and status-query mismatches. | **Single payment intent per candidate** (`UNIQUE(candidate_id)`) + idempotent `callback_id` deduplication + explicit `PENDING_RECONCILIATION` state. A confirmed `CAPTURED` status from either signed webhook or authoritative status-query reconciliation transitions `fee_payments` atomically to `PAID` once (`charge_count = 1`), emitting `ApplicationFeePaid` via Transactional Outbox. |
| **SMS 100/s limit + 2% silent drops vs. WhatsApp cost & late receipts** | IT Cell wants cost efficiency and 9L notifications in 30 minutes without duplicates or missed candidates. | **SMS-first with back-pressure + reconciled WhatsApp fallback:** Primary dispatch uses SMS with a 429-aware back-pressure queue. A reconciler inspects SMS delivery receipts; only the ~2% silently dropped messages fall back to WhatsApp. Database uniqueness `UNIQUE(notification_id, candidate_id, channel)` guarantees zero same-channel duplicates. (See `docs/operations.md` for vendor throughput scaling beyond 100/s to meet the 30-min SLA.) |
| **Accessibility fairness vs. district-preference + application-time order** | Controller requires both strict accessibility compliance and deterministic fairness by district preference + application time. | **Two-tier deterministic ordering:** Candidates with ground-floor or scribe needs are placed first (sorted by `appliedAt ASC, candidateId ASC`) into reserved ground-floor/scribe quotas so general applicants never starve accessible seats; remaining candidates then fill seats strictly by `(districtPrefs[0..2], appliedAt ASC, candidateId ASC)`. Unused ground-floor seats spill back to general applicants afterward. |
| **Late offline attendance vs. already-uploaded/scored sheets** | Centres go offline and sync attendance hours late; sheets might already be uploaded or scored. | **Retroactive reconciliation:** `scoring-service` consumes `AttendanceSynced`. If `ABSENT` arrives before upload, the sheet is stored as `FLAGGED_ABSENT` and never scored. If `ABSENT` arrives *after* scoring, `scoring-service` retroactively sets `status = 'FLAGGED_ABSENT'`, clears `raw_marks`, and excludes the candidate from normalisation. |
| **Helpdesk visibility vs. Candidate Privacy (Invariant 10)** | Helpdesk needs to answer "where is my admit card?" and "why did my marks change?", while Invariant 10 forbids viewing another candidate's personal details, photo, or answer sheet. | **Role-scoped projections:** `HELPDESK` is granted access to `/api/admit-cards/:id/status` (progress/centre only) and `/api/results/:id` (with `fullName` redacted and `selectionQrToken` omitted, returning only provisional/final mark diffs), while receiving `403 Forbidden` on `/api/applications/:id`, `/photo`, and `/pdf`. |

---

## 3. System Architecture

```mermaid
flowchart LR
  UI["React + Vite Web Portal\n(White & Blue UI)"] --> GW["API Gateway :4000\n(Correlation ID, Virtual Clock, Proxy)"]

  GW --> APP["application-service :4001\n(Apps, Fees, Photo, Outbox)"]
  GW --> ALLOC["allocation-service :4002\n(Centres, Allocation, Attendance)"]
  GW --> ADMIT["admitcard-service :4003\n(Orchestrator, QR Registry)"]
  GW --> SCORE["scoring-service :4004\n(Scans, Keys, Objections, Norm)"]
  GW --> RES["results-service :4005\n(Decoupled CQRS Read Model)"]
  GW --> NOTIF["notification-service :4006\n(SMS/WA Dedup, Dept Webhooks)"]
  GW --> SIM["simulator-service :4007\n(Pay, SMS, WA, Hub, 40 Depts)"]

  APP -. Outbox .-> BRK[("Event Broker & Priority Queues\n(Redis Streams+ZSET / broker-local)")]
  ALLOC -. Outbox .-> BRK
  ADMIT -. Outbox .-> BRK
  SCORE -. Outbox .-> BRK
  BRK --> ALLOC
  BRK --> ADMIT
  BRK --> SCORE
  BRK --> RES
  BRK --> NOTIF

  BRK --> W1["worker-admitcard (xN)\nPriority 1 Urgent / 10 Bulk"]
  BRK --> W2["worker-scoring (xN)\nCheckpointed + Corrupt DLQ"]
  BRK --> W3["worker-notifications (xN)\nRate-limited + Fallback + HMAC"]

  W1 --> S3[("MinIO / S3 Object Store\n(Photos, PDFs, OMR Sheets)")]
  APP --> S3
  SCORE --> S3
  W3 --> SIM
  APP --> SIM
```

### Service & Worker Boundaries

1. **`application-service`**: Owns candidate identity, applications, photo versions, and the exam-fee payment ledger. Isolated because payment reconciliation and PII isolation (Invariant 10) have the strictest compliance boundary.
2. **`allocation-service`**: Owns exam centres, shift capacities, deterministic seat allocations, and offline centre attendance. Keeps its own projected copy of eligible candidates populated exclusively via `ApplicationFeePaid` events.
3. **`admitcard-service` + `worker-admitcard`**: Orchestrates bulk and priority-1 urgent PDF generation, owns the QR revocation registry, and serves PDFs from S3/MinIO. Separating the PDF worker lets us scale CPU-bound PDF generation horizontally and survive worker crashes mid-run.
4. **`scoring-service` + `worker-scoring`**: Owns chunked scan sessions, OMR sheet metadata, human review queue, corrupt-sheet DLQ alerts, versioned answer keys, objection fee/refund ledger, and versioned normalisation runs. Heavy scoring/re-scoring runs in `worker-scoring` replicas so crashes recover automatically via lease reclamation.
5. **`results-service`**: **Strictly read-optimized CQRS Read Model.** Owns published result revisions, ranked merit lists, selection QR tokens, and an in-memory hot cache. Never makes synchronous calls to `scoring-service`, so result lookups survive `scoring-service` outages (Scenario 12) and rebuild cleanly from broker event history (Scenario 18).
6. **`notification-service` + `worker-notifications`**: Owns per-channel deduplication ledger and department webhook delivery log. Decouples slow/rate-limited external vendors (100 SMS/s, downed department servers) from core exam transactions via durable back-pressure queues.
7. **`simulator-service`**: Provides controllable fault-injection endpoints for Payment Gateway, SMS Vendor, WhatsApp Vendor, Scanning Hub, and 40 Recruiting Departments.

---

## 4. Architecture Decision Records (ADRs)

### ADR-01: Redis Streams + Sorted-Set Priority Queues (with Dual Local Driver)
- **Decision:** Use Redis 7 (Streams for durable append-only event log + Sorted Sets with `score = priority * 1e13 + availableAt` for priority queues, lease expiration, retries, and DLQ) in Docker, paired with an interface-compatible SQLite-backed `broker-local` server for zero-Docker local runs.
- **Why:** Redis is already in the required stack (avoiding an extra heavy JVM broker like Kafka or RabbitMQ), natively supports atomic priority ordering so Priority-1 photo reissues jump ahead of Priority-10 bulk runs, and preserves full ordered event history for Scenario 18 merit-list rebuilds.

### ADR-02: Transactional Outbox + Idempotent Consumers
- **Decision:** Every state-mutating service writes domain tables and `outbox_events` inside the same ACID SQL transaction; an outbox relay publishes to the broker, and every consumer records `processed_events(event_id, consumer_group)` in its own transaction.
- **Why:** Guarantees a service's state and its published events never disagree even if the process crashes between commit and publish, and handles duplicate/out-of-order deliveries cleanly.

### ADR-03: Separate Database Schema per Service
- **Decision:** In PostgreSQL (`prisma/schema.prisma`), each service owns a dedicated PostgreSQL schema (`application_service`, `allocation_service`, etc.); in local mode, each service owns a dedicated SQLite file (`data/dbs/<service>.db`).
- **Why:** Enforces the "no service reads another's database" rule structurally, making cross-service coupling impossible.

### ADR-04: Strict PDF Tech Stack Adherence (React + Vite SPA + Express/TypeScript + PostgreSQL/Prisma + Redis + MinIO)
- **Decision:** Keep the entire stack strictly aligned with the assessment brief — React 18 + Vite + TypeScript + Tailwind CSS (White & Blue theme) served as a static SPA with lightweight History API routing for `/` and `/verify` (zero extra routing/state frameworks added), paired with Express + TypeScript microservices, PostgreSQL + Prisma multi-schema migrations, Redis, and MinIO S3.
- **Why:** Minimizes moving parts and dependencies ("anything you add, we will ask why it is there"). A pure Vite static bundle deploys trivially behind CDN/Nginx for result-day scale with zero Node SSR overhead on the frontend tier.

### ADR-05: Injectable Distributed Virtual Clock
- **Decision:** All timestamps for publication gates (`publishAt`) and deadlines read through `getVirtualNow()` backed by Redis / broker clock state, controllable via `POST /api/clock/set` and `POST /api/clock/advance`.
- **Why:** Allows testing exact-minute result publication (Scenario 12), 1-hour-late payment callbacks (Scenario 1), and 24-hour department outages (Scenario 14) deterministically in seconds.

---

## 5. Scenario Pass/Fail Matrix

| # | Scenario | Status | Verified By |
|---|---|---|---|
| 1 | Payment timeout + duplicate callbacks (1 hour late) | **PASS** | `scenario-runner.ts` + `scenarios.test.ts` |
| 2 | Deterministic allocation (zero overfill, accessibility met, identical re-run; 120k+ scale unit test) | **PASS** | `unit-core.test.ts` + `invariants.property.test.ts` + `scenario-runner.ts` |
| 3 | Centre cancellation (900-candidate unit test + live minimal reallocation, reissued cards, revoked QRs, 1x notify) | **PASS** | `unit-core.test.ts` + `scenario-runner.ts` |
| 4 | Bulk admit card generation survives live worker `SIGKILL` with zero gaps/duplicates | **PASS** | `scenario-runner.ts` (kills `worker-admitcard-1` mid-run) |
| 5 | Photo update jumps Priority-1 queue & revokes old QR immediately | **PASS** | `scenario-runner.ts` |
| 6 | Concurrent admit card status/downloads while bulk run executes | **PASS** | `scenario-runner.ts` |
| 7 | Broken hub upload resumes halfway; duplicate batch deduplicated | **PASS** | `scenario-runner.ts` |
| 8 | Unreadable sheets -> Human Review Queue; raw scoring proceeds, normalisation waits (`409` gate) | **PASS** | `scenario-runner.ts` |
| 9 | Objections filed & paid; upheld ones refunded exactly once under concurrent adjudication | **PASS** | `scenario-runner.ts` |
| 10 | Revised key (3 answer changes + 1 dropped) -> re-scored, re-normalised, candidate sees mark-change diff | **PASS** | `scenario-runner.ts` |
| 11 | Scoring worker crashes (`SIGKILL`) halfway through re-scoring -> completes with 0 gaps/duplicates | **PASS** | `scenario-runner.ts` (kills `worker-scoring-1` mid-run) |
| 12 | Atomic publication at announced minute; lookups keep working at peak with `scoring-service` STOPPED | **PASS** | `scenario-runner.ts` + `load-test.ts` |
| 13 | SMS 100/s rate limit + silent 2% drop -> detected & delivered via WhatsApp fallback, 0 same-channel dupes | **PASS** | `scenario-runner.ts` |
| 14 | Corrected Revision 2 updates ranks & notifies all affected departments including 24h downed endpoint (HMAC-SHA256) | **PASS** | `scenario-runner.ts` |
| 15 | Late/out-of-order offline attendance retroactively flags absent sheet (not scored) | **PASS** | `scenario-runner.ts` |
| 16 | Corrupt sheet image routed to DLQ + operator alert without blocking queue behind it | **PASS** | `scenario-runner.ts` |
| 17 | Event type `ApplicationFeePaid` changes shape (v1 & v2 side-by-side without breaking) | **PASS** | `unit-core.test.ts` + `scenario-runner.ts` |
| 18 | Merit list deleted & rebuilt from event history matching published SHA-256 exactly | **PASS** | `scenario-runner.ts` + UI Admin Console |

---

## 6. Known Limitations & Honest Trade-Offs

1. **Scaled-down live E2E cohort:** Live HTTP scenarios run with 40–100 candidates so the full 18-scenario suite completes in under 30 seconds on a laptop; 9-lakh-scale algorithmic efficiency is validated directly in `tests/unit-core.test.ts` (120,000 candidates by default, configurable to `SCALE_TEST_N=900000`).
2. **In-memory hot cache invalidation across multiple `results-service` replicas:** In local/single-replica mode, the in-memory `candidateCache` invalidates on event consumption. In multi-replica production, `results-service` should layer Redis cluster caching + pub/sub cache invalidation (detailed in `docs/operations.md`).
3. **PDF visual complexity:** The zero-dependency PDF 1.4 generator produces valid downloadable PDFs with candidate details, SHA-256 photo fingerprint, and signed QR token text rather than rasterizing an embedded JPEG/PNG QR image (keeps worker CPU <2 ms/card for 9L generation).
4. **Single-machine local broker:** `broker-local` is designed for deterministic zero-Docker execution; production and Docker Compose use Redis 7 with AOF persistence.

---

## 7. AI Usage & Verification Discipline

AI assistance was used to accelerate boilerplate generation across microservices, OpenAPI specs, and React + Vite components. Every architectural invariant and failure mode was independently verified by:
- Running `tsc` strict type-checking and Vite production builds.
- Executing 160+ randomized property-based action sequences (`tests/invariants.property.test.ts`) to actively try to break Invariants 2, 3, and 4.
- Executing the seeded live scenario runner (`scripts/scenario-runner.ts`) with real OS-level `SIGKILL` worker crashes, `scoring-service` shutdowns, concurrent payment/refund races, and SHA-256 merit-rebuild comparisons.
- Running a real multi-stage HTTP load test (`scripts/load-test.ts`) and verifying every number reported in `docs/operations.md`.
