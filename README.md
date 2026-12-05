# ParikshaHub — Saptagiri State Recruitment Board Platform

> End-to-end, event-driven state examination platform engineered to take 9 lakh applicants from registration and fee reconciliation to deterministic centre allocation, priority admit cards, resumable OMR scan ingestion, versioned scoring & normalisation, atomic result publication, and verified multi-channel notifications — without repeating last year's failures.

## Quick Start (One Command)

### Option A: Docker Compose (Recommended for Reviewers — Postgres 16 + Redis 7 + MinIO + All Services)

```bash
docker compose up --build
```

This starts PostgreSQL (with isolated schemas per service), Redis, MinIO (S3-compatible object storage), 7 Express/TypeScript microservices, the API Gateway, 3 independently scalable worker pools (2 replicas each), all 5 fault-injectable simulators, automatic demo seeding, and the React + Vite frontend.

- **Web Portal (White & Blue React + Vite UI):** `http://localhost:3000`
- **Public QR Verifier:** `http://localhost:3000/verify`
- **API Gateway:** `http://localhost:4000/api/health`
- **MinIO Console:** `http://localhost:9001` (`minioadmin` / `minioadmin`)

### Option B: Local Multi-Process Mode (Zero Docker Required — Node.js 22+)

```bash
npm install
npm --prefix frontend install
npm run start:local
# In a second terminal:
npm run seed
npm run dev:frontend
```

Every microservice and worker runs as its own isolated OS process with its own isolated SQLite database (`data/dbs/<service>.db`), durable local event broker/queue (`broker-local` on `:4099`), and local S3 object store (`data/s3/`).

---

## Scaling, Stopping, and Fault Injection

### Scale Any Worker Independently

```bash
# Docker Compose
docker compose up -d --scale worker-admitcard=4 --scale worker-scoring=4 --scale worker-notifications=3

# Stop or kill a single service/worker while watching the rest cope
docker compose kill worker-scoring
docker compose stop scoring-service   # results-service keeps serving peak lookups!
```

In local mode, the process supervisor listens on `http://127.0.0.1:4098`:
```bash
curl -X POST http://127.0.0.1:4098/supervisor/kill/worker-scoring-1
curl -X POST http://127.0.0.1:4098/supervisor/kill/scoring-service
curl -X POST http://127.0.0.1:4098/supervisor/start/scoring-service
```

---

## Running Tests, Scenario Runner, and Load Test

```bash
# 1. Full automated test suite (unit + property-based random sequences + live E2E scenarios)
npm test

# 2. Unit & 120,000+ applicant scale determinism tests
npm run test:unit

# 3. Property-based random action sequence tests (Invariants 2, 3, 4)
npm run test:property

# 4. Seeded End-to-End Scenario Runner against live system (all 18 scenarios + fault injection)
npm run scenario -- --all --seed=20261205
# Run a single scenario:
npm run scenario -- --scenario=14 --seed=20261205

# 5. Scaled-down Result-Day Load Test (includes stage with scoring-service STOPPED)
npm run load-test
```

---

## Demo Logins (All 6 Roles)

The React + Vite portal includes a one-click **Demo Role Login** bar at the top, or you can authenticate via `POST /api/auth/login` with `{ "demoKey": "<key>" }`:

| Role | Demo Key | Email | Password | Capabilities |
|---|---|---|---|---|
| **Controller / Admin** | `admin` | `controller@ssrb.gov.in` | `password123` | Virtual clock, allocation, emergency centre cancel, bulk admit cards, result publication & revisions, Scenario 18 merit rebuild, trace explorer |
| **Candidate 1 (PWD + Scribe)** | `candidate1` | `aarav.sharma@demo.parikshahub.gov.in` | `password123` | Own application/fee, photo update (Priority-1 reissue), PDF download, mark-change diff, objections, notifications |
| **Candidate 2 (Fee Waived)** | `candidate2` | `priya.nair@demo.parikshahub.gov.in` | `password123` | Own application (fee waived), admit card, result lookup (blocked from Candidate 1 PII by Invariant 10) |
| **Subject Expert** | `expert` | `expert@ssrb.gov.in` | `password123` | Versioned answer keys (multi-correct & dropped), objection adjudication & exact-once ₹100 refund |
| **Scanning Hub / Reviewer** | `reviewer` | `scanner@ssrb.gov.in` | `password123` | Resumable hub uploads, Human Review Queue, Corrupt Sheet DLQ alerts, offline attendance |
| **Recruiting Department** | `department` | `revenue@dept.ssrb.gov.in` | `password123` | Selected candidates for `DEPT-01`, HMAC-SHA256 verified webhook inbox, endpoint outage simulator |
| **Candidate Helpdesk** | `helpdesk` | `helpdesk@ssrb.gov.in` | `password123` | Admit card status & mark-change inquiry (PII, photo, and answer sheet blocked by Invariant 10) |

---

## Documentation Index

| Document | Path | Contents |
|---|---|---|
| **Solution Document** | [`docs/solution.md`](docs/solution.md) | Derived requirements, stakeholder conflicts resolved, Mermaid architecture diagram, service/worker boundaries, ADRs (including broker & stack choices), 18-scenario status matrix, known limitations, AI usage & verification |
| **OpenAPI Specification** | [`docs/openapi.yaml`](docs/openapi.yaml) | OpenAPI 3.1 contract for all public, candidate, admin, hub, and department endpoints |
| **Event & Queue Catalogue** | [`docs/events.md`](docs/events.md) | Every event shape, v1/v2 schema evolution, producers, consumers, priority queues, retry/DLQ rules, and department HMAC-SHA256 verification guide |
| **Operations Document** | [`docs/operations.md`](docs/operations.md) | Deployment topology, 9L admit card & 20L/hr result-day capacity math, measured load-test numbers, bottlenecks, queue drain analysis, monitoring/alerts, and monthly cost estimate |

---

## Live Deployment & Walkthrough Video

- **Live URL:** _Deploy via Railway / Render / Fly.io using `docker-compose.yml` or split React+Vite static bundle (Cloudflare Pages / Vercel) + Backend services, then paste public URL here before submission._
- **Walkthrough Video (≤3 min):** _Record architecture + candidate flow + live worker kill (Scenario 4 or 11) and paste Google Drive / Loom view link here._
