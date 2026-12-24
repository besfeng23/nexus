export interface MfaVerifyErrorClassification {
  status: number;
  errorCode: string;
  message: string;
  retryableMismatch: boolean;
}

const DANGEROUS_SVG_PATTERNS: readonly RegExp[] = [
  /<\s*script\b/i,
  /<\s*foreignObject\b/i,
  /<\s*(?:iframe|object|embed|link|meta)\b/i,
  /\bon[a-z]+\s*=/i,
  /javascript\s*:/i,
  /data\s*:\s*text\/html/i,
];

function isSafeSvgMarkup(svg: string): boolean {
  const trimmed = svg.trim();
  if (!/^<svg[\s>]/i.test(trimmed) || !/<\/\s*svg\s*>$/i.test(trimmed)) {
    return false;
  }
  return !DANGEROUS_SVG_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function parsePositiveDimension(svg: string, attr: "width" | "height"): number | null {
  const openTagMatch = svg.match(/^<svg\b[^>]*>/i);
  if (!openTagMatch) return null;
  const attrMatch = openTagMatch[0].match(
    new RegExp(`\\b${attr}\\s*=\\s*["']?\\s*([0-9]+(?:\\.[0-9]+)?)(?:px)?\\s*["']?`, "i")
  );
  if (!attrMatch) return null;
  const value = Number(attrMatch[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function hasViewBoxAttr(svg: string): boolean {
  const openTagMatch = svg.match(/^<svg\b[^>]*>/i);
  if (!openTagMatch) return false;
  return /\bviewBox\s*=\s*["'][^"']+["']/i.test(openTagMatch[0]);
}

function ensureSvgViewBox(svg: string): string | null {
  const trimmed = svg.trim();
  if (!isSafeSvgMarkup(trimmed)) return null;
  if (hasViewBoxAttr(trimmed)) return trimmed;

  const width = parsePositiveDimension(trimmed, "width");
  const height = parsePositiveDimension(trimmed, "height");
  if (width === null || height === null) {
    return trimmed;
  }

  const viewBoxValue = `0 0 ${width} ${height}`;
  return trimmed.replace(/^<svg\b/i, `<svg viewBox="${viewBoxValue}"`);
}

export function normalizeQrDataUri(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^data:image\/png;base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed.replace(/\s+/g, "");
  }

  const svgBase64Match = trimmed.match(/^data:image\/svg\+xml;base64,([A-Za-z0-9+/=\s]+)$/i);
  if (svgBase64Match) {
    const b64 = svgBase64Match[1].replace(/\s+/g, "");
    let decoded = "";
    try {
      decoded = Buffer.from(b64, "base64").toString("utf8");
    } catch {
      return null;
    }
    const normalized = ensureSvgViewBox(decoded);
    if (!normalized) return null;
    return `data:image/svg+xml;base64,${Buffer.from(normalized, "utf8").toString("base64")}`;
  }

  const svgDataMatch = trimmed.match(/^data:image\/svg\+xml(?:;charset=[^,;]+)?,([\s\S]+)$/i);
  if (svgDataMatch) {
    let decoded = "";
    try {
      decoded = decodeURIComponent(svgDataMatch[1]);
    } catch {
      return null;
    }
    const normalized = ensureSvgViewBox(decoded);
    if (!normalized) return null;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized)}`;
  }

  if (trimmed.startsWith("<")) {
    const normalized = ensureSvgViewBox(trimmed);
    if (!normalized) return null;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized)}`;
  }

  return null;
}

export function classifyMfaVerifyError(
  status: number,
  rawBody: string
): MfaVerifyErrorClassification {
  let parsedCode = "";

  if (typeof rawBody === "string" && rawBody.trim().length > 0) {
    try {
      const obj = JSON.parse(rawBody) as Record<string, unknown>;
      if (typeof obj.error_code === "string") {
        parsedCode = obj.error_code.trim();
      } else if (typeof obj.code === "string") {
        parsedCode = obj.code.trim();
      } else if (typeof obj.error === "string") {
        parsedCode = obj.error.trim();
      }
    } catch {
      parsedCode = "";
    }
  }

  if (parsedCode === "mfa_ip_address_mismatch") {
    return {
      status: 502,
      errorCode: "mfa_ip_address_mismatch",
      message: "MFA challenge/verify connection mismatch — please retry once.",
      retryableMismatch: true,
    };
  }

  if (status === 429 || parsedCode === "over_request_rate_limit") {
    return {
      status: 429,
      errorCode: parsedCode || "rate_limited",
      message: "Too many MFA verification attempts — wait a moment and retry.",
      retryableMismatch: false,
    };
  }

  if (parsedCode === "mfa_challenge_expired") {
    return {
      status: 400,
      errorCode: "mfa_challenge_expired",
      message: "MFA challenge expired — request a new verification code.",
      retryableMismatch: false,
    };
  }

  if (parsedCode === "mfa_verification_failed") {
    return {
      status: 401,
      errorCode: "mfa_verification_failed",
      message: "Invalid or expired 6-digit TOTP code.",
      retryableMismatch: false,
    };
  }

  if (status >= 500) {
    return {
      status: 502,
      errorCode: parsedCode || "upstream_mfa_error",
      message: "Authentication provider error during MFA verification.",
      retryableMismatch: false,
    };
  }

  return {
    status: status >= 400 && status < 500 ? status : 401,
    errorCode: parsedCode || "mfa_verify_rejected",
    message: "MFA verification was rejected.",
    retryableMismatch: false,
  };
}
