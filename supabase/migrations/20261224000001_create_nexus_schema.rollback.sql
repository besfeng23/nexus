-- Paired rollback for 20261224000001_create_nexus_schema.sql
-- Safe to run only when rolling back the initial additive `nexus` schema.

BEGIN;

DROP SCHEMA IF EXISTS nexus CASCADE;

COMMIT;
