-- Nexus Phase 8 — Canonical JSON text + SHA-256 matching apps/command-web/src/lib/canonical-hash.ts
-- Target: Sydney pandoras-box (jcyqixttuebxqqfkjonq), schema `nexus`
-- Strictly additive & idempotent: adds three pure helper functions only (canonical_json_number, canonical_json_text, sha256_canonical_json). Does NOT alter
-- create_workflow_with_plan / revise_execution_plan, any table, row, grant on existing objects, or RLS.
-- Keeps sql/002..sql/015 untouched.

BEGIN;

-- ECMAScript Number::toString for a jsonb number (jsonb stores exact decimal; JS parses to IEEE-754 double).
CREATE OR REPLACE FUNCTION nexus.canonical_json_number(p_value jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_f float8;
  v_bits bit(64);
  v_neg boolean;
  v_bexp bigint;
  v_frac bigint;
  v_mant numeric;
  v_e2 integer;
  v_exact numeric;
  v_digits text;
  v_stripped text;
  v_n integer;
  v_p integer;
  v_q integer;
  v_sig numeric;
  v_round numeric;
  v_cand float8;
  v_k integer;
  v_n_adj integer;
  v_sig_txt text;
  v_exp integer;
  v_num numeric;
  v_out text;
BEGIN
  IF jsonb_typeof(p_value) <> 'number' THEN
    RAISE EXCEPTION 'canonical_json_number expects a jsonb number' USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_f := ((p_value #>> '{}')::numeric)::float8;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    -- jsonb accepts magnitudes outside IEEE-754 double; mirror JSON.parse + JSON.stringify.
    v_num := (p_value #>> '{}')::numeric;
    IF abs(v_num) >= 1.7976931348623158079372897140530341507993413271003782693617377898044496829276475e308 THEN
      RETURN 'null'; -- JSON.stringify(Infinity) === "null"
    ELSIF abs(v_num) < 2.4703282292062327208828439643411068618252990130716238221279284125033775363510438e-324 THEN
      RETURN '0';
    ELSE
      RETURN CASE WHEN v_num < 0 THEN '-5e-324' ELSE '5e-324' END;
    END IF;
  END;
  IF v_f = 0 THEN
    RETURN '0';
  END IF;
  v_neg := v_f < 0;

  v_bits := ('x' || encode(float8send(abs(v_f)), 'hex'))::bit(64);
  v_bexp := ((v_bits << 1) >> 53)::bigint;
  v_frac := (v_bits & x'000FFFFFFFFFFFFF'::bit(64))::bigint;
  IF v_bexp = 0 THEN
    v_mant := v_frac::numeric;
    v_e2 := -1074;
  ELSE
    v_mant := (v_frac + (1::bigint << 52))::numeric;
    v_e2 := (v_bexp - 1075)::integer;
  END IF;

  -- Exact decimal value of the double: mant * 2^e2 = mant * 5^-e2 / 10^-e2 (exact in numeric).
  IF v_e2 >= 0 THEN
    v_exact := v_mant * (2::numeric ^ v_e2);
  ELSE
    v_exact := (v_mant * (5::numeric ^ (-v_e2))) / (10::numeric ^ (-v_e2));
  END IF;

  -- Exact significant digits from the integer mant * 5^-e2 (never rely on numeric division text, which rounds at scale 340).
  IF v_e2 >= 0 THEN
    v_stripped := trim_scale(v_mant * (2::numeric ^ v_e2))::text;
    v_n := length(v_stripped);
  ELSE
    v_stripped := trim_scale(v_mant * (5::numeric ^ (-v_e2)))::text;
    -- n such that value = 0.<digits> * 10^n
    v_n := length(v_stripped) + v_e2;
  END IF;
  -- drop trailing zeros of the exact digit string (they do not change the value here because n accounts for leading scale only)
  v_digits := rtrim(v_stripped, '0');

  -- Shortest significant-digit count (1..17) that round-trips to the same double.
  FOR v_p IN 1..17 LOOP
    v_n_adj := v_n;
    IF v_p >= length(v_digits) THEN
      v_sig := v_digits::numeric;
      v_q := v_p - length(v_digits);
    ELSE
      v_sig := left(v_digits, v_p)::numeric;
      IF substr(v_digits, v_p + 1, 1)::integer >= 5 THEN
        v_sig := v_sig + 1;
      END IF;
      v_q := 0;
    END IF;
    IF length(v_sig::text) > v_p THEN
      -- rounding overflow e.g. 999 -> 1000
      v_round := v_sig / 10;
      v_n_adj := v_n_adj + 1;
      v_sig := v_round;
    END IF;
    v_sig_txt := rtrim(trim_scale(v_sig)::text, '0');
    v_exp := v_n_adj - length(v_sig_txt);
    BEGIN
      v_cand := (v_sig_txt || 'e' || v_exp::text)::float8;
    EXCEPTION WHEN numeric_value_out_of_range OR invalid_text_representation THEN
      v_cand := NULL;
    END;
    IF v_cand = abs(v_f) THEN
      v_digits := v_sig_txt;
      v_n := v_n_adj;
      EXIT;
    END IF;
  END LOOP;

  v_k := length(v_digits);
  IF v_k <= v_n AND v_n <= 21 THEN
    v_out := v_digits || repeat('0', v_n - v_k);
  ELSIF 0 < v_n AND v_n <= 21 THEN
    v_out := left(v_digits, v_n) || '.' || substr(v_digits, v_n + 1);
  ELSIF -6 < v_n AND v_n <= 0 THEN
    v_out := '0.' || repeat('0', -v_n) || v_digits;
  ELSE
    IF v_k = 1 THEN
      v_out := v_digits;
    ELSE
      v_out := left(v_digits, 1) || '.' || substr(v_digits, 2);
    END IF;
    v_out := v_out || 'e' || CASE WHEN v_n - 1 >= 0 THEN '+' ELSE '-' END || abs(v_n - 1)::text;
  END IF;

  RETURN CASE WHEN v_neg THEN '-' || v_out ELSE v_out END;
END;
$$;

-- Canonical JSON text: sorted object keys (UTF-8 byte order == JS UTF-16 order for BMP keys),
-- compact separators, arrays in order, JSON.stringify-compatible string escaping.
CREATE OR REPLACE FUNCTION nexus.canonical_json_text(p_value jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_type text;
  v_parts text[] := ARRAY[]::text[];
  v_key text;
  v_elem jsonb;
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
  END IF;
  v_type := jsonb_typeof(p_value);
  CASE v_type
    WHEN 'null' THEN
      RETURN 'null';
    WHEN 'boolean' THEN
      RETURN p_value::text;
    WHEN 'string' THEN
      RETURN (to_jsonb(p_value #>> '{}'))::text;
    WHEN 'number' THEN
      RETURN nexus.canonical_json_number(p_value);
    WHEN 'array' THEN
      FOR v_elem IN
        SELECT e.value FROM jsonb_array_elements(p_value) WITH ORDINALITY AS e(value, ord) ORDER BY e.ord
      LOOP
        v_parts := v_parts || nexus.canonical_json_text(v_elem);
      END LOOP;
      RETURN '[' || array_to_string(v_parts, ',') || ']';
    WHEN 'object' THEN
      FOR v_key IN
        SELECT k FROM jsonb_object_keys(p_value) AS k ORDER BY k COLLATE "C"
      LOOP
        v_parts := v_parts || ((to_jsonb(v_key))::text || ':' || nexus.canonical_json_text(p_value -> v_key));
      END LOOP;
      RETURN '{' || array_to_string(v_parts, ',') || '}';
    ELSE
      RAISE EXCEPTION 'unsupported jsonb type %', v_type USING ERRCODE = '22023';
  END CASE;
END;
$$;

CREATE OR REPLACE FUNCTION nexus.sha256_canonical_json(p_value jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT encode(sha256(convert_to(nexus.canonical_json_text(p_value), 'UTF8')), 'hex');
$$;

COMMENT ON FUNCTION nexus.canonical_json_text(jsonb) IS
  'Phase 8: canonical JSON text identical to Nexus canonicalizeJson (sorted keys, compact, JS number formatting).';
COMMENT ON FUNCTION nexus.sha256_canonical_json(jsonb) IS
  'Phase 8: lowercase hex SHA-256 of canonical_json_text; use for SQL-side plan staging so plan_hash matches the app computePlanHash.';

REVOKE ALL ON FUNCTION nexus.canonical_json_number(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.canonical_json_text(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION nexus.sha256_canonical_json(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION nexus.canonical_json_number(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION nexus.canonical_json_text(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION nexus.sha256_canonical_json(jsonb) TO service_role;

COMMIT;
