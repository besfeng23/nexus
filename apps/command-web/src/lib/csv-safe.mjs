// Nexus Phase 7 — RFC-4180 CSV serializer with formula-injection neutralization.
// Any cell whose raw or trimmed string starts with =, +, -, @, \t, or \r is prefixed
// with a leading single quote (') so spreadsheet applications never evaluate formulas.

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function sanitizeCsvCell(value) {
  if (value === null || value === undefined) return "";
  let str;
  if (typeof value === "string") {
    str = value;
  } else if (typeof value === "number" || typeof value === "boolean") {
    str = String(value);
  } else {
    str = JSON.stringify(value);
  }
  if (str.length === 0) return "";
  if (FORMULA_PREFIX_RE.test(str) || FORMULA_PREFIX_RE.test(str.trimStart())) {
    return "'" + str;
  }
  return str;
}

export function formatCsvCell(value) {
  const safe = sanitizeCsvCell(value);
  if (/[",\r\n]/.test(safe)) {
    return '"' + safe.replace(/"/g, '""') + '"';
  }
  return safe;
}

export function buildCsv(headers, rows) {
  const headerLine = headers.map((h) => formatCsvCell(h)).join(",");
  const dataLines = rows.map((row) => row.map((cell) => formatCsvCell(cell)).join(","));
  return [headerLine, ...dataLines].join("\r\n") + "\r\n";
}
