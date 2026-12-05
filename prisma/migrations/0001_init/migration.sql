-- ParikshaHub Initial Multi-Schema PostgreSQL Migration
-- Enforces strict database isolation per microservice (no cross-service DB reads).

CREATE SCHEMA IF NOT EXISTS application_service;
CREATE SCHEMA IF NOT EXISTS allocation_service;
CREATE SCHEMA IF NOT EXISTS admitcard_service;
CREATE SCHEMA IF NOT EXISTS scoring_service;
CREATE SCHEMA IF NOT EXISTS results_service;
CREATE SCHEMA IF NOT EXISTS notification_service;

-- Note: Each service also bootstraps its own schema tables idempotently on startup
-- so both fresh PostgreSQL containers and isolated SQLite local runs share identical DDL and constraints.
