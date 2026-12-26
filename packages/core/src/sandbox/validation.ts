import { scrubSecrets } from "./scrub";
import { SandboxError } from "./types";
import type { SandboxExecutionRequest, SandboxExecutionResult, SandboxLimits } from "./types";

export { MAX_SCRUB_INPUT_CHARS, scrubSecrets } from "./scrub";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_MAX_STDOUT_BYTES = 64 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_COMMAND_LENGTH = 4_096;
export const MAX_ARG_COUNT = 128;
export const MAX_ARG_LENGTH = 4_096;
export const MAX_TOTAL_ARGS_LENGTH = 32 * 1024;
export const MAX_ENV_COUNT = 64;
export const MAX_ENV_KEY_LENGTH = 128;
export const MAX_ENV_VALUE_LENGTH = 4_096;
export const MAX_STDIN_BYTES = 256 * 1024;
export const MAX_CWD_LENGTH = 1_024;
export const MAX_METADATA_KEYS = 32;
export const MAX_METADATA_KEY_LENGTH = 64;
export const MAX_METADATA_VALUE_LENGTH = 2_048;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const SAFE_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_METADATA_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SENSITIVE_ENV_KEY_PATTERN =
  /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PASS|DB_PWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_SECRET|CREDENTIAL|CREDENTIALS|AUTH|AUTHORIZATION|COOKIE|SESSION|SIGNING_?KEY|ENCRYPTION_?KEY|DATABASE_URL|CONN(ECTION)?_STRING)(_|$)/i;
const SENSITIVE_ENV_PREFIX_PATTERN =
  /^(GH_|GITHUB_TOKEN|AWS_SECRET|AWS_SESSION|OPENAI_API|ANTHROPIC_API|GEMINI_API|GOOGLE_API|CLOUDFLARE_API|CF_API|NPM_TOKEN|DOCKER_PASSWORD|SLACK_TOKEN)/i;

const DANGEROUS_ENV_KEYS = new Set([
  "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME", "RUBYOPT", "PERL5OPT",
  "BASH_ENV", "ENV", "PROMPT_COMMAND", "IFS", "CDPATH", "PATH", "HOME", "SHELL",
  "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG_GLOBAL", "GIT_EXTERNAL_DIFF",
  "CURL_HOME", "NPM_CONFIG_SCRIPT_SHELL",
]);

export interface ResolvedSandboxLimits {
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  maxMemoryBytes?: number;
  maxModuleBytes?: number;
}

export interface ValidatedSandboxRequest {
  id?: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  stdin?: string;
  cwd?: string;
  limits: ResolvedSandboxLimits;
  metadata: Record<string, string>;
  signal?: AbortSignal;
}

export interface TruncatedOutput {
  value: string;
  truncated: boolean;
  byteLength: number;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasControlChars(value: string, allowWhitespace = false): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x7f) return true;
    if (code < 0x20) {
      if (allowWhitespace && (code === 0x09 || code === 0x0a || code === 0x0d)) continue;
      return true;
    }
  }
  return false;
}

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function truncateUtf8Bytes(value: string, maxBytes: number): TruncatedOutput {
  const bytes = textEncoder.encode(value);
  if (bytes.byteLength <= maxBytes) return { value, truncated: false, byteLength: bytes.byteLength };

  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0b1100_0000) === 0b1000_0000) end -= 1;

  if (end > 0) {
    let leadIndex = end - 1;
    while (leadIndex > 0 && (bytes[leadIndex]! & 0b1100_0000) === 0b1000_0000) leadIndex -= 1;
    const leadByte = bytes[leadIndex]!;
    const expectedLen =
      (leadByte & 0b1000_0000) === 0 ? 1
        : (leadByte & 0b1110_0000) === 0b1100_0000 ? 2
          : (leadByte & 0b1111_0000) === 0b1110_0000 ? 3
            : (leadByte & 0b1111_1000) === 0b1111_0000 ? 4 : 1;
    if (leadIndex + expectedLen > end) end = leadIndex;
  }

  return { value: textDecoder.decode(bytes.subarray(0, end)), truncated: true, byteLength: bytes.byteLength };
}

function splitCamelCase(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
}

export function isSensitiveEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (DANGEROUS_ENV_KEYS.has(upper)) return true;
  if (upper === "PWD") return false;
  const normalized = splitCamelCase(key);
  return (
    SENSITIVE_ENV_KEY_PATTERN.test(normalized) ||
    SENSITIVE_ENV_PREFIX_PATTERN.test(normalized) ||
    /(^|_)PWD($|_)/i.test(normalized)
  );
}

function invalid(message: string): never {
  throw new SandboxError("INVALID_REQUEST", message);
}

function assertIntInRange(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    invalid(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function assertSafeString(
  label: string,
  value: unknown,
  maxLength: number,
  options?: { nonEmpty?: boolean; allowWhitespace?: boolean },
): string {
  if (typeof value !== "string") invalid(`${label} must be a string`);
  if (options?.nonEmpty && value.trim().length === 0) invalid(`${label} must not be empty`);
  if (value.length > maxLength) invalid(`${label} exceeds maximum length of ${maxLength}`);
  if (hasControlChars(value, options?.allowWhitespace)) {
    invalid(`${label} contains disallowed control characters or null bytes`);
  }
  return value;
}

export function resolveLimits(limits?: SandboxLimits, defaultTimeoutMs = DEFAULT_TIMEOUT_MS): ResolvedSandboxLimits {
  const resolved: ResolvedSandboxLimits = {
    timeoutMs:
      limits?.timeoutMs === undefined
        ? defaultTimeoutMs
        : assertIntInRange("limits.timeoutMs", limits.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    maxStdoutBytes:
      limits?.maxStdoutBytes === undefined
        ? DEFAULT_MAX_STDOUT_BYTES
        : assertIntInRange("limits.maxStdoutBytes", limits.maxStdoutBytes, 1, MAX_OUTPUT_BYTES),
    maxStderrBytes:
      limits?.maxStderrBytes === undefined
        ? DEFAULT_MAX_STDERR_BYTES
        : assertIntInRange("limits.maxStderrBytes", limits.maxStderrBytes, 1, MAX_OUTPUT_BYTES),
  };

  if (limits?.maxMemoryBytes !== undefined) {
    resolved.maxMemoryBytes = assertIntInRange("limits.maxMemoryBytes", limits.maxMemoryBytes, 1, 512 * 1024 * 1024);
  }
  if (limits?.maxModuleBytes !== undefined) {
    resolved.maxModuleBytes = assertIntInRange("limits.maxModuleBytes", limits.maxModuleBytes, 1, 32 * 1024 * 1024);
  }
  return resolved;
}

function validateArgs(args?: readonly string[]): string[] {
  if (args === undefined) return [];
  if (!Array.isArray(args)) invalid("args must be an array");
  if (args.length > MAX_ARG_COUNT) invalid(`args exceeds maximum count of ${MAX_ARG_COUNT}`);

  let totalLength = 0;
  return args.map((arg, i) => {
    const validated = assertSafeString(`args[${i}]`, arg, MAX_ARG_LENGTH);
    totalLength += validated.length;
    if (totalLength > MAX_TOTAL_ARGS_LENGTH) invalid(`total args length exceeds maximum of ${MAX_TOTAL_ARGS_LENGTH}`);
    return validated;
  });
}

function validateEnv(
  env: Record<string, string> | undefined,
  allowSensitiveEnv: boolean,
  allowedEnvKeys?: readonly string[],
): Record<string, string> {
  const validated: Record<string, string> = Object.create(null);
  if (env === undefined) return validated;
  if (!isPlainObject(env)) invalid("env must be a plain object");

  const entries = Object.entries(env);
  if (entries.length > MAX_ENV_COUNT) invalid(`env exceeds maximum count of ${MAX_ENV_COUNT}`);

  const allowlist = allowedEnvKeys ? new Set(allowedEnvKeys) : undefined;
  for (const [key, value] of entries) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) invalid(`env key "${key}" is disallowed`);
    if (key.length === 0 || key.length > MAX_ENV_KEY_LENGTH || !SAFE_ENV_KEY_PATTERN.test(key)) {
      invalid(`env key "${scrubSecrets(key)}" is invalid`);
    }
    if (allowlist && !allowlist.has(key)) invalid(`env key "${key}" is not in allowedEnvKeys`);
    if (!allowSensitiveEnv && isSensitiveEnvKey(key)) {
      invalid(`env key "${key}" appears sensitive or unsafe and is blocked by default`);
    }
    validated[key] = assertSafeString(`env value for "${key}"`, value, MAX_ENV_VALUE_LENGTH);
  }
  return validated;
}

function validateCwd(cwd?: string): string | undefined {
  if (cwd === undefined) return undefined;
  const safe = assertSafeString("cwd", cwd, MAX_CWD_LENGTH, { nonEmpty: true });
  if (safe.startsWith("/") || safe.startsWith("\\") || /^[A-Za-z]:/.test(safe) || safe.split(/[/\\]/).includes("..")) {
    invalid("cwd must be a relative path without traversal segments");
  }
  return safe;
}

function validateStdin(stdin?: string): string | undefined {
  if (stdin === undefined) return undefined;
  if (typeof stdin !== "string") invalid("stdin must be a string");
  if (hasControlChars(stdin, true)) invalid("stdin contains disallowed control characters or null bytes");
  if (utf8ByteLength(stdin) > MAX_STDIN_BYTES) invalid(`stdin exceeds maximum size of ${MAX_STDIN_BYTES} bytes`);
  return stdin;
}

function validateMetadata(metadata?: Record<string, string>): Record<string, string> {
  const validated: Record<string, string> = Object.create(null);
  if (metadata === undefined) return validated;
  if (!isPlainObject(metadata)) invalid("metadata must be a plain object");
  const entries = Object.entries(metadata);
  if (entries.length > MAX_METADATA_KEYS) invalid(`metadata exceeds maximum count of ${MAX_METADATA_KEYS}`);

  for (const [key, value] of entries) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) invalid(`metadata key "${key}" is disallowed`);
    if (key.length === 0 || key.length > MAX_METADATA_KEY_LENGTH || !SAFE_METADATA_KEY_PATTERN.test(key)) {
      invalid(`metadata key "${scrubSecrets(key)}" is invalid`);
    }
    validated[key] = assertSafeString(`metadata value for "${key}"`, value, MAX_METADATA_VALUE_LENGTH);
  }
  return validated;
}

export function validateExecutionRequest(
  request: SandboxExecutionRequest,
  options?: { defaultTimeoutMs?: number },
): ValidatedSandboxRequest {
  if (!request || typeof request !== "object") invalid("request must be an object");
  const id = request.id === undefined ? undefined : assertSafeString("request.id", request.id, 128, { nonEmpty: true });

  return {
    id,
    command: assertSafeString("command", request.command, MAX_COMMAND_LENGTH, { nonEmpty: true }),
    args: validateArgs(request.args),
    env: validateEnv(request.env, request.allowSensitiveEnv === true, request.allowedEnvKeys),
    stdin: validateStdin(request.stdin),
    cwd: validateCwd(request.cwd),
    limits: resolveLimits(request.limits, options?.defaultTimeoutMs),
    metadata: validateMetadata(request.metadata),
    signal: request.signal,
  };
}

function scrubAndTruncate(raw: string, maxBytes: number): TruncatedOutput {
  // Pre-cap before multi-pass regex scrubbing and full UTF-8 encoding to bound DoS work.
  const preCap = Math.max(maxBytes * 2, maxBytes + 4_096);
  const preTruncated = raw.length > preCap;
  const scrubbed = scrubSecrets(preTruncated ? raw.slice(0, preCap) : raw, preCap);
  const result = truncateUtf8Bytes(scrubbed, maxBytes);
  return preTruncated ? { ...result, truncated: true } : result;
}

export function boundExecutionResult(
  result: SandboxExecutionResult,
  limits: { maxStdoutBytes: number; maxStderrBytes: number },
): SandboxExecutionResult {
  const stdout = scrubAndTruncate(result.stdout, limits.maxStdoutBytes);
  const stderr = scrubAndTruncate(result.stderr, limits.maxStderrBytes);

  return {
    ...result,
    stdout: stdout.value,
    stderr: stderr.value,
    stdoutTruncated: result.stdoutTruncated || stdout.truncated,
    stderrTruncated: result.stderrTruncated || stderr.truncated,
    externalUrl: result.externalUrl ? scrubSecrets(result.externalUrl) : undefined,
    error: result.error ? scrubSecrets(result.error) : undefined,
  };
}
