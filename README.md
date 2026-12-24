# Nexus

Unified AI governance, orchestration, and command platform built on top of Pandora (`besfeng23/pandoras-box`) and canonical Memory (`besfeng23/Memory`).

## Layout
- `apps/command-web` — Next.js App Router (Pandora Command UI + Control Plane APIs) for `https://nexus.sincera.chat`
- `apps/workflow-worker` — Stateless Fly.io worker (12-state PostgreSQL `SKIP LOCKED` engine)
- `packages/contracts` — Shared Zod schemas and Ed25519 Capability Token claims
- `packages/governance` — Global Constitution compiler and fail-closed PDP
- `packages/providers` — ZDR-first multi-provider model router (Google Gemini, OpenAI, Anthropic Claude)
- `packages/memory-mediator` — Project-scoped read/proposal adapter for Tokyo Memory (`xyefkykwuppbweabvvmk`)
- `packages/verifier` — Independent SHA-256 evidence bundler
- `supabase/migrations` — Additive `nexus` schema (`FORCE ROW LEVEL SECURITY`) + paired rollback
- `supabase/tests` — Automated cross-project RLS isolation & approval invalidation tests
- `infra` — Vercel & Fly.io configs (Zero AWS)
- `docs/phase0-baseline.md` — Date-stamped Phase 0 baseline (2026-12-24)
