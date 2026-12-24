# Nexus — Phase 0 Verified Baseline

**Date:** 2026-12-24  
**Scope:** Locked-in V1 architecture (Zero AWS services; Free-tier Supabase retained per owner instruction).

## 1. Platform & Hosting Baseline
- **Vercel team:** `mbanatao` (`team_3yw1CN59ce4pj5SwyQGCAqN3`)
- **`mcpmaster` project:** `prj_Y5rZVcq8xJVzHVt4uvfmg9wPvXMk`
  - **Live production deployment:** `dpl_AW5Dg6qYrfQQYPTFNe5YmQeoyP6b` (`READY` / `PROMOTED`, built in `353681 ms`)
  - **Production commit SHA:** `4cd1bc4326b03b57801373f3c8cc125a7d17d327` (`fix: restore Pandora runtime and release contracts (#1097)`)
  - **Active aliases:** `mcpmaster.vercel.app`, `pandoras-box.sincera.chat`, `pandoras-box-system.vercel.app`, `mcpmaster-hazel.vercel.app`, `mcpmaster-git-main-mbanatao.vercel.app`
  - **Previous 404 root cause:** Resolved after owner updated `GITHUB_TOKEN` and triggered redeploy `dpl_AW5Dg6qYrfQQYPTFNe5YmQeoyP6b`.
- **Target `nexus` Vercel project:** Not created yet (`404 Not Found` on Vercel check). Target domain: `https://nexus.sincera.chat`.
- **Legacy AWS Bedrock env vars still present on `mcpmaster` (flagged for removal):**
  - `AWS_ROLE_ARN` (`iWuyAaVIp4G2FzHG`)
  - `AWS_REGION` (`wsmWteJAhSJSSo6D`)
  - `PANDORA_BEDROCK_FAST_MODEL` (`RAebxoV55wjKDOkj`)
  - `PANDORA_BEDROCK_STANDARD_MODEL` (`bBMq00LDG8qWQQre`)
  - *Note:* `pandora_approve_plan` currently returns `409 Conflict` for `vercel.delete-api` / `vercel.write-api` because `mcpmaster`'s `src/runtime/plan-memory-context.js` lacks a `projectKey` mapping for Vercel write/delete operations. Remove manually in Vercel dashboard or after patching `mcpmaster`.

## 2. GitHub & Pandora Audit Baseline
- **GitHub API via `mcpmaster`:** Currently returning `429 Too Many Requests` (`USER_RATE_LIMITED`) on `github.get-repository` for both `besfeng23/nexus` and `besfeng23/pandoras-box`.
  - **Pending once 429 clears:** Confirm `besfeng23/nexus` default branch/commits, latest `besfeng23/pandoras-box` `main` SHA, and scan for any leftover references to `pandora-rvw-314296438-20260820`.
- **Pandora hash-linked audit chain:** Verified `valid: true`, `24,473` events, last hash `05567eb9e9f14459e344c154e87ed1abd837a6a441717c566e3801764972f28a`.
- **Active MCP provider tools:** 69 provider tools exposed in `pandora_tool_catalog`.

## 3. Supabase Database Baseline (Free Plan Retained)
- **Sydney `pandoras-box` (`jcyqixttuebxqqfkjonq`, org `hcnwqoagmembvbkywwxb`, `ap-southeast-2`, Postgres `17.6.1.147`, `ACTIVE_HEALTHY`):**
  - Read-only verification plan `e85ef52c-de7b-48b0-b7df-e56682ddb614` **succeeded**.
  - **`nexus` schema status:** `nexus_exists: false` — **clean and ready for additive `nexus` schema**.
  - **Existing non-system schemas (19):** `auth`, `calibugan_portal`, `cron`, `cust_cc20c4e257cd42fa81bf_preview`, `euroblend_concierge`, `eurofish`, `extensions`, `graphql`, `graphql_public`, `net`, `pandora_staging`, `plp_runtime`, `private`, `public`, `realtime`, `storage`, `supabase_migrations`, `ube_candy`, `vault`.
  - **Installed extensions (10):** `btree_gist 1.7`, `http 1.6`, `pg_cron 1.6.4`, `pg_net 0.20.4`, `pg_stat_statements 1.11`, `pgcrypto 1.3`, `pgsodium 3.1.8`, `plpgsql 1.0`, `supabase_vault 0.3.1`, `uuid-ossp 1.1`.
  - **RLS note:** All `public` tables have `rls_enabled: true` except `pandora_edge_source_blobs` (`rls_enabled: false`, `rls_forced: false`). Does not block additive `nexus` schema.
  - **Backups:** `walg_enabled: true`, `pitr_enabled: false`, `backups: []` (Free plan retained per owner instruction).
- **Tokyo `Memory` (`xyefkykwuppbweabvvmk`, `ap-northeast-1`):**
  - `walg_enabled: true`, `pitr_enabled: false`, `backups: []` (Free plan retained per owner instruction).
- **Tokyo Auth (`ezevdupejriywcwqaskl`, `ap-northeast-1`, Postgres `17.12.0.002`, `ACTIVE_HEALTHY`):**
  - Warning: `auth_leaked_password_protection` disabled (Pro-tier feature; skipped per owner instruction not to upgrade Supabase).
- **Sydney Vault Inventory (names only — zero secret values recorded):**
  - GitHub: `All`, `mcpmaster_github_account_1_pat`, `mcpmaster-pandoras-box-2026`, `mbanatao_github_pat`, `Github_supabase`, `Github_app`, `Github_app_private_key` (App ID `4785021`).
  - Vercel: `vercel_joven.ong23`, `vercel`, `VERCEL_DEPLOY_HOOK_URL`.
  - LLM Providers: 5 Gemini keys (`gemini_api`, `gemini_api1`, `Gemini_api2`, `Gemini_api3`, `gemini_api_key`), `openai_key`. No Anthropic key stored yet.

## 4. Official LLM Provider API Baseline (Verified 2026-12-24)
| Provider | Current Models | Context / Max Output | Caching & Structured Output | ZDR / Data Retention |
| :--- | :--- | :--- | :--- | :--- |
| **Google Gemini** | `gemini-4-carbon`, `gemini-4-neon`, `gemini-helium`, `gemini-4-hydrogen` (`gemini-4-argon` deprecated Dec 15, 2026 -> routes to `gemini-4-carbon`) | 1M context, 64K/1M max output | Implicit caching only on Gemini 4 (4,096 min tokens, 95% read discount; cache writes bill 1.25x base input starting Jan 12, 2027) | `store=False` on Interactions API opts out of server-side storage; disable implicit caching for strict ZDR |
| **OpenAI** | `gpt-6.3-astra` (\$8/\$40 per 1M), `gpt-6.2-sol` (\$2/\$10), `gpt-6.1-terra` (\$1/\$5) | 1.05M context, 128K max output | Responses API, structured outputs, tool calling, prompt caching up to 95% discount | Default 30-day abuse-monitoring retention (no training by default); ZDR requires enterprise eligibility + Private Safety Processing |
| **Anthropic Claude** | `claude-opus-5-6` (\$4/\$20), `claude-sonnet-5-6` (\$2/\$10), `claude-haiku-5-5`, `claude-fable-5-2` | 1M context (128K output on Sonnet 5.6; thinking always on) | Top-level `cache_control` (5-min / 1-hr TTL); GA `output_config.format` (`json_schema`), `strict: true` tools; handle `schema_enforcement_failed` | `claude-opus-5-6` requires 30-day retention unless org is approved for Legacy ZDR or EFS ZDR (else returns 400) |

## 5. V1 Pilot Projects
1. `mcpmaster-pandoras-box` (Pandora MCP gateway)
2. One live client project: **Nomothea** or **Euroblend**
