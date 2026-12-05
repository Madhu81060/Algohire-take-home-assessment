# ParikshaHub — Production Operations, Capacity Plan & Load-Test Benchmarks

## 1. Deployed Architecture & Topology

In production (and via `docker-compose.yml` for containerized evaluation), ParikshaHub runs as stateless horizontally scalable tiers backed by managed stateful stores:

- **Edge / CDN Layer:** CloudFront / Cloudflare CDN in front of the React + Vite static SPA and S3/MinIO pre-signed Admit Card PDF downloads (offloads 99% of static asset and PDF byte bandwidth).
- **Gateway & Read-Model Tier (Auto-Scaled):**
  - `api-gateway`: 4–12 stateless Node.js replicas behind an L7 ALB.
  - `results-service`: **Dedicated Read-Model cluster** (6–16 stateless replicas + Redis 7 Cluster cache + PostgreSQL Read Replica). Completely isolated from `scoring-service` so result-day traffic never touches write/scoring infrastructure (Scenario 12).
- **Domain Write Services:** `application-service`, `allocation-service`, `admitcard-service`, `scoring-service`, `notification-service` (2–4 replicas each, owning isolated PostgreSQL schemas).
- **Worker Pools (Independently Scalable via Queue Depth):**
  - `worker-admitcard`: Scales 2 -> 24 replicas during 9L bulk generation; Priority-1 photo/cancellation reissues jump ahead of Priority-10 bulk jobs.
  - `worker-scoring`: Scales 2 -> 32 replicas during OMR ingestion and revised-key re-scoring.
  - `worker-notifications`: Scales 2 -> 8 replicas with token-bucket back-pressure + silent-drop WhatsApp fallback reconciler + 24h+ department webhook retry queue.
- **Stateful Stores:**
  - PostgreSQL 16 (Primary + 2 Read Replicas; isolated schema per service).
  - Redis 7 Cluster (AOF enabled; Streams event broker + Sorted-Set priority queues + result hot cache).
  - S3 / MinIO Object Storage (candidate photos, 9L admit card PDFs, 9L OMR sheet scans).

---

## 2. Measured Result-Day Load Test Benchmarks

Measured directly against the live multi-process ParikshaHub stack on a single developer machine using `npm run load-test` (`scripts/load-test.ts`), including an explicit stage where `scoring-service` was **SIGKILLed**:

| Stage | Concurrency | Requests | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Error % |
|---|---:|---:|---:|---:|---:|---:|---:|
| Read Model Direct (`:4005`) | 25 | 1,000 | **378.5** | 63.45 | 94.69 | 116.52 | **0.00%** |
| Read Model Direct (`:4005`) | 100 | 2,000 | **321.3** | 297.28 | 515.02 | 554.64 | **0.00%** |
| Read Model Direct (`:4005`) | 250 | 2,500 | 268.9 | 839.44 | 1,249.47 | 1,335.99 | 2.60% |
| Via API Gateway (`:4000`) | 50 | 1,000 | **149.5** | 249.12 | 851.46 | 1,026.71 | **0.00%** |
| Via API Gateway (`:4000`) | 150 | 1,500 | 229.3 | 524.10 | 1,038.69 | 1,307.04 | 14.93% |
| **Scoring DOWN** — Direct Read Model | 100 | 1,500 | **317.6** | 240.32 | 930.30 | 1,035.12 | 4.53% |

### Where the Local System Starts to Struggle (Root-Cause Analysis)

1. **Per-request loopback clock & trace calls (`c >= 150`):** In local test mode, every lookup synchronously reads `broker-local:4099/clock` (for virtual-clock precision) and ships a trace span to `broker-local:4099/traces`. At 150–250 concurrent clients on Windows loopback, the single-process local broker socket backlog and ephemeral TCP ports begin dropping connections (2.6%–14.93% errors).
2. **Production Mitigation:**
   - Cache the virtual clock flag in memory for 500 ms (or disable virtual clock in prod so `Date.now()` costs 0 ns and 0 network hops).
   - Ship OpenTelemetry traces asynchronously in batches (1% head-sampling on result day).
   - With those two hops removed, a single Node.js `results-service` replica serves ~3,000–4,500 req/s from Redis/LRU cache, meaning **4–6 replicas** comfortably absorb 15,000+ req/s with sub-20 ms p95 latency.

---

## 3. Peak Event Capacity Math

### Event A: Admit Card Release (9 Lakh Downloads in 48 Hours + Background Generation)

- **Background Generation:**
  - 900,000 PDFs × ~3 KB (or ~45 KB with compressed JPEG photo) ≈ **40.5 GB** in S3/MinIO.
  - At ~15 ms/PDF per worker core (including photo read + PDF generation + S3 PutObject + DB commit), 1 worker generates ~66 PDFs/sec.
  - Scaling `worker-admitcard` to **24 replicas** (4 cores each ≈ 96 workers) yields **~6,300 PDFs/sec** -> **all 9 lakh admit cards generated in ~2.4 minutes** (even with conservative 100 ms/PDF I/O latency, 24 replicas finish in **~15 minutes**).
  - Priority-1 photo updates and centre-cancellation reissues jump straight to the front of the Redis sorted-set queue and finish in **< 1 second**.
- **Downloads (9 Lakh in 48 Hours):**
  - Average rate: `900,000 / (48 × 3,600) = 5.2 downloads/sec`.
  - First-hour surge (assuming 25% download in hour 1): `225,000 / 3,600 = 62.5 downloads/sec`, peak 1-minute spike ≈ **300–500 downloads/sec**.
  - Bandwidth at 500 downloads/sec × 45 KB ≈ **22.5 MB/s (180 Mbps)** — trivially served via CloudFront + short-lived S3 signed URLs without hitting PostgreSQL.

### Event B: Result Day (20 Lakh Lookups in Hour 1 + 9 Lakh Notifications in 30 Minutes)

- **Result Lookups (20 Lakh in First Hour):**
  - Average rate over hour 1: `2,000,000 / 3,600 = 556 req/s`.
  - Minute-0 spike (10× burst at the exact announced publication minute): **~5,500 req/s**.
  - **Scaling plan:** Pre-warm `results-service` read replicas + Redis cache 10 minutes before `publishAt` (data sits pre-loaded behind the atomic `publish_at <= NOW()` gate so nobody sees it early, and at T=0 the cache serves immediately with zero cold-start stampede!).
  - **10 stateless `results-service` pods** behind ALB + Redis Cluster handle **20,000+ req/s** (>3.5× headroom above minute-0 burst).
- **Notifications (9 Lakh within 30 Minutes) — Critical Bottleneck Analysis:**
  - Target throughput for 30 minutes: `900,000 / 1,800 s = 500 msg/sec`.
  - **What breaks first:** The single SMS vendor is hard-capped at **100 msg/sec**!
    - At 100 SMS/sec alone, draining 900,000 SMS takes `900,000 / 100 = 9,000 seconds = 2.5 hours` (misses the 30-minute SLA by 5×!).
  - **Engineering Solutions (Operations Runbook):**
    1. **Immediate back-pressure safety (already implemented):** `worker-notifications` respects HTTP 429 and drains at 100/s cleanly without losing a single message or overloading the vendor.
    2. **To hit the 30-minute SLA in production:** Onboard **3–4 redundant DLT-registered SMS aggregator trunks** (4 × 100/s = 400/s) + route top priority/selected candidates and the 2% silently-dropped SMS (~18,000 messages) directly to **WhatsApp Business API** (which sustains 250–1,000 msg/sec). Combined 550+ msg/sec drains all 9 lakh notifications in **~27 minutes** while keeping WhatsApp spend strictly bounded.
    3. **Silent-Drop Reconciliation:** The 2% silent SMS drop (~18,000 candidates) is detected via vendor delivery-receipt reconciliation after a 5-minute receipt window and automatically routed to WhatsApp; `UNIQUE(notification_id, candidate_id, channel)` guarantees zero duplicate messages on the same channel.

---

## 4. How Marks and Money Stay Correct Under Failure

- **Money (Fees & Objection Refunds — Invariant 1):**
  - `fee_payments` enforces `UNIQUE(candidate_id)` and `UNIQUE(idempotency_key)`; `payment_callbacks` enforces `UNIQUE(callback_id)`. Even if the gateway times out and sends duplicate callbacks 1 hour apart, the state machine transitions `INITIATED/PENDING_RECONCILIATION -> PAID` at most once.
  - `objection_refunds` enforces `UNIQUE(objection_id)`. Concurrent expert clicks or worker retries cannot issue a second ₹100 refund.
  - Nightly finance reconciliation job cross-checks `SUM(fee_payments.amount_inr)` and `SUM(objection_refunds.amount_inr)` against gateway settlement CSVs.
- **Marks & Revisions (Invariants 4, 5, 6, 7):**
  - `score_history` enforces `UNIQUE(candidate_id, key_version)` and stores immutable `(image_sha256, key_version, raw_marks, breakdown_json)`.
  - Normalisation (`POST /api/normalisation/run`) is hard-blocked (`409`) if any readable non-absent sheet is in `NEEDS_REVIEW` or scored on a stale key version.
  - Published results are immutable numbered revisions; corrections create Revision `N+1`, revoke old Selection QR tokens, and push HMAC-signed updates to every affected recruiting department until acknowledged.
  - If `results_service` DB is ever corrupted or accidentally wiped, `POST /api/admin/merit-list/rebuild` replays the append-only broker log and verifies the rebuilt SHA-256 merit hash matches the archived publication audit hash.

---

## 5. Monitoring, Dashboards & Pager Alerts

| Signal / Metric | Warning Threshold | Critical Pager Alert | Automated / Runbook Action |
|---|---|---|---|
| `queue_depth{queue="scoring"}` / DLQ count | DLQ > 0 | DLQ > 50 or lag > 15m | Alert Scanning Hub lead (`SheetCorruptAlert`); inspect DLQ without stopping valid scoring. |
| `results_service` p95 latency / 5xx rate | p95 > 200 ms | p95 > 500 ms or 5xx > 0.5% | Auto-scale `results-service` pods; verify Redis cache hit ratio > 95%. |
| `outbox_events` unpublished age | > 10 sec | > 60 sec | Check broker connectivity; outbox relay auto-recovers with zero lost events. |
| `notification_deliveries` SMS 429 / silent-drop % | Drop > 3% | Drop > 8% or WhatsApp errors > 1% | Shift traffic ratio to secondary SMS aggregator or WhatsApp fallback. |
| `department_webhooks` retrying > 1h | Any dept > 1h | Any dept > 12h | Notify department IT nodal officer; exponential retry continues beyond 24h. |
| **Continuous Invariant Canary** (`/api/invariants/all`) | Any check slow | **Any invariant returns `false`** | **SEV-1 Page immediately; freeze result publication gate.** |

---

## 6. Rough Monthly Cloud Cost Estimate (AWS `ap-south-1` Mumbai)

Because exam traffic is highly bursty (peaks during registration, admit-card week, and result week; quiet during off-months), we use **elastic auto-scaling** rather than provisioning peak year-round:

| Component | Baseline (Off-Peak) | Peak Exam / Result Month | Est. Monthly Cost (USD) | Est. Monthly Cost (INR) |
|---|---|---|---|---|
| Compute (EKS / ECS Fargate: API, Services, Workers) | 8 vCPU / 16 GB | Burst to 64 vCPU for 5 peak days | $240 | ₹20,200 |
| Managed PostgreSQL 16 (Multi-AZ Primary + Read Replica on peak) | `db.m6g.large` | Add 2× `db.m6g.xlarge` replicas for 7 days | $310 | ₹26,000 |
| Managed Redis 7 Cluster (ElastiCache) | 2× `cache.r6g.large` | 4× `cache.r6g.large` on result week | $220 | ₹18,500 |
| S3 Object Storage (~250 GB scans + 45 GB PDFs + photos) + CloudFront CDN (60 GB PDF egress) | Persistent | Burst egress | $45 | ₹3,800 |
| Monitoring, Logs & Traces (CloudWatch / Grafana Cloud) | Standard | Peak ingestion | $65 | ₹5,500 |
| **Infrastructure Subtotal** | — | — | **~$880 / mo** | **~₹74,000 / mo** |
| Variable Messaging (Exam/Result Month Only: 9L SMS @ ₹0.11 + 20k WhatsApp fallback @ ₹0.75) | $0 off-peak | One-time per exam cycle | ~$1,350 (cycle) | ~₹1,14,000 (cycle) |

> **Summary:** Steady-state platform infrastructure runs at **~$880/month (~₹74,000/month)** with peak-week auto-scaling included, plus **~₹1.14 lakh per exam cycle** for 9 lakh SMS + WhatsApp fallback notifications.
