import { scrubString } from "../logger";

export const MAX_SCRUB_INPUT_CHARS = 256 * 1024;

const GITHUB_TOKEN_PATTERN = /\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const AWS_KEY_PATTERN = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const SK_API_KEY_PATTERN = /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g;
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const SLACK_TOKEN_PATTERN = /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g;
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi;

const PEM_BEGIN_MARKER = "-----BEGIN ";
const PEM_KEY_HEADER_SUFFIX = "PRIVATE KEY-----";
const PEM_END_MARKER = "-----END ";

/**
 * Linear O(n) PEM private key redactor. Handles both closed and unclosed PEM blocks without
 * backtracking regexes.
 */
function redactPemBlocks(input: string): string {
  let cursor = 0;
  let out = "";

  while (cursor < input.length) {
    const start = input.indexOf(PEM_BEGIN_MARKER, cursor);
    if (start === -1) {
      out += input.slice(cursor);
      break;
    }

    const headerEnd = input.indexOf(PEM_KEY_HEADER_SUFFIX, start + PEM_BEGIN_MARKER.length);
    if (headerEnd === -1 || headerEnd - start > 96) {
      out += input.slice(cursor, start + PEM_BEGIN_MARKER.length);
      cursor = start + PEM_BEGIN_MARKER.length;
      continue;
    }

    out += input.slice(cursor, start);
    out += "[REDACTED_PRIVATE_KEY]";

    const afterHeader = headerEnd + PEM_KEY_HEADER_SUFFIX.length;
    const endStart = input.indexOf(PEM_END_MARKER, afterHeader);
    if (endStart === -1) {
      // Unclosed private key block: redact through the end of the string.
      break;
    }

    const endSuffix = input.indexOf(PEM_KEY_HEADER_SUFFIX, endStart + PEM_END_MARKER.length);
    if (endSuffix === -1 || endSuffix - endStart > 96) {
      break;
    }

    cursor = endSuffix + PEM_KEY_HEADER_SUFFIX.length;
  }

  return out;
}

export function scrubSecrets(value: string, maxChars = MAX_SCRUB_INPUT_CHARS): string {
  if (typeof value !== "string" || value.length === 0) return "";
  const capped = value.length > maxChars ? value.slice(0, maxChars) : value;

  return scrubString(redactPemBlocks(capped))
    .replace(URL_USERINFO_PATTERN, "$1[REDACTED]@")
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED_GITHUB_TOKEN]")
    .replace(AWS_KEY_PATTERN, "[REDACTED_AWS_KEY]")
    .replace(SK_API_KEY_PATTERN, "[REDACTED_API_KEY]")
    .replace(GOOGLE_API_KEY_PATTERN, "[REDACTED_API_KEY]")
    .replace(SLACK_TOKEN_PATTERN, "[REDACTED_SLACK_TOKEN]");
}
