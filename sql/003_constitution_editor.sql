-- Nexus Control Plane — 003 Constitution Editor (Atomic AAL2 Activation RPC)
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`
-- DO NOT run without owner review.
-- Preserves: FORCE RLS on all 13 tables, zero grants to PUBLIC/anon/authenticated,
--            service_role SELECT-only on tables + EXECUTE on this RPC, zero AWS.

BEGIN;

CREATE OR REPLACE FUNCTION nexus.activate_constitution_version(
  p_org_id text,
  p_version text,
  p_content_yaml text,
  p_compiled_json jsonb,
  p_content_sha256 text,
  p_parent_version_id uuid,
  p_activated_by text,
  p_mfa_verified boolean DEFAULT false,
  p_mfa_amr text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_active nexus.constitution_versions%ROWTYPE;
  v_new_id uuid;
  v_clean_org text := btrim(COALESCE(p_org_id, ''));
  v_clean_version text := btrim(COALESCE(p_version, ''));
  v_clean_sha text := lower(btrim(COALESCE(p_content_sha256, '')));
  v_clean_actor text := btrim(COALESCE(p_activated_by, ''));
  v_required_invariants text[] := ARRAY[
    'fail_closed_on_pdp_unavailable',
    'forbid_self_approval',
    'forbid_raw_secrets_in_prompts',
    'forbid_aws_connectors',
    'require_plan_hash_binding'
  ];
  v_inv text;
  v_has_strict_amr boolean := false;
BEGIN
  IF v_clean_org = '' OR v_clean_version = '' OR btrim(COALESCE(p_content_yaml, '')) = '' THEN
    RAISE EXCEPTION 'INVALID_CONSTITUTION_INPUT: org_id, version, and content_yaml are required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_sha !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_SHA256: content_sha256 must be 64 lowercase hex characters'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_actor = '' THEN
    RAISE EXCEPTION 'UNAUTHENTICATED_ACTOR: activated_by is required'
      USING ERRCODE = '28000';
  END IF;

  -- Strict MFA requirement (AAL2 / TOTP / WebAuthn only — never bare otp)
  IF p_mfa_amr IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
        FROM unnest(p_mfa_amr) AS m
       WHERE lower(btrim(m)) IN ('totp', 'webauthn', 'mfa/totp')
    ) INTO v_has_strict_amr;
  END IF;

  IF NOT COALESCE(p_mfa_verified, false) OR NOT v_has_strict_amr THEN
    RAISE EXCEPTION 'MFA_REQUIRED: Constitution activation requires verified MFA (AAL2/TOTP/WebAuthn)'
      USING ERRCODE = '42501';
  END IF;

  -- Enforce all 5 locked safety invariants inside compiled_json.invariants
  IF p_compiled_json IS NULL OR jsonb_typeof(p_compiled_json -> 'invariants') <> 'array' THEN
    RAISE EXCEPTION 'INVARIANTS_MISSING: compiled_json.invariants must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  FOREACH v_inv IN ARRAY v_required_invariants LOOP
    IF NOT (p_compiled_json -> 'invariants') @> to_jsonb(ARRAY[v_inv]) THEN
      RAISE EXCEPTION 'LOCKED_INVARIANT_REMOVED: required invariant % cannot be removed', v_inv
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- Lock the currently active constitution row for this org
  SELECT *
    INTO v_active
    FROM nexus.constitution_versions
   WHERE org_id = v_clean_org
     AND status = 'active'
   ORDER BY activated_at DESC NULLS LAST, created_at DESC
   LIMIT 1
   FOR UPDATE;

  IF FOUND THEN
    IF p_parent_version_id IS DISTINCT FROM v_active.id THEN
      RAISE EXCEPTION 'PARENT_VERSION_MISMATCH: expected active parent %, got %', v_active.id, p_parent_version_id
        USING ERRCODE = '55000';
    END IF;

    UPDATE nexus.constitution_versions
       SET status = 'superseded'
     WHERE id = v_active.id;
  END IF;

  INSERT INTO nexus.constitution_versions (
    org_id,
    version,
    status,
    content_yaml,
    compiled_json,
    content_sha256,
    parent_version_id,
    activated_by,
    activated_at
  )
  VALUES (
    v_clean_org,
    v_clean_version,
    'active',
    p_content_yaml,
    p_compiled_json,
    v_clean_sha,
    v_active.id,
    v_clean_actor,
    now()
  )
  RETURNING id INTO v_new_id;

  RETURN jsonb_build_object(
    'id', v_new_id,
    'org_id', v_clean_org,
    'version', v_clean_version,
    'status', 'active',
    'content_sha256', v_clean_sha,
    'superseded_id', v_active.id,
    'activated_by', v_clean_actor
  );
END;
$$;

REVOKE ALL ON FUNCTION nexus.activate_constitution_version(text, text, text, jsonb, text, uuid, text, boolean, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.activate_constitution_version(text, text, text, jsonb, text, uuid, text, boolean, text[]) TO service_role;

COMMIT;
