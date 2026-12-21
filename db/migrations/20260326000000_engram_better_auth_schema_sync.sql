-- Engram: sync Better Auth JWT/JWKS columns added after initial auth migration.
-- Additive + idempotent. Do not edit 20260325000000_engram_better_auth.sql
-- (already applied on Neon production).
--
-- Production SCHEMA_MISMATCH on GET /api/auth/jwks and GET /api/auth/get-session:
--   Missing columns: jwks.alg, jwks.crv
-- Audited against getAuthTables (core + organization + jwt): only these two.

ALTER TABLE "jwks" ADD COLUMN IF NOT EXISTS "alg" text;
ALTER TABLE "jwks" ADD COLUMN IF NOT EXISTS "crv" text;
