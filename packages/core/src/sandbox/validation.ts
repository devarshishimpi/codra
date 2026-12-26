import { scrubString } from "../logger";
import { SandboxError } from "./types";
import type { SandboxExecutionRequest, SandboxExecutionResult, SandboxLimits } from "./types";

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

const SENSITIVE_ENV_KEY_PATTERN =
  /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_SECRET|CREDENTIAL|CREDENTIALS|AUTH|AUTHORIZATION|COOKIE|SESSION|SIGNING_?KEY|ENCRYPTION_?KEY|DATABASE_URL|CONN(ECTION)?_STRING)(_|$)/i;
const SENSITIVE_ENV_PREFIX_PATTERN =
  /^(GH_|GITHUB_TOKEN|AWS_SECRET|AWS_SESSION|OPENAI_API|ANTHROPIC_API|GEMINI_API|GOOGLE_API|CLOUDFLARE_API|CF_API|NPM_TOKEN|DOCKER_PASSWORD)/i;

const GITHUB_TOKEN_PATTERN = /\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const AWS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
const PRIVATE_KEY_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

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

export function scrubSecrets(value: string): string {
  return scrubString(value)
    .replace(PRIVATE_KEY_BLOCK_PATTERN, "[REDACTED_PRIVATE_KEY]")
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED_GITHUB_TOKEN]")
    .replace(AWS_KEY_PATTERN, "[REDACTED_AWS_KEY]");
}

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function truncateUtf8Bytes(value: string, maxBytes: number): TruncatedOutput {
  const bytes = textEncoder.encode(value);
  if (bytes.byteLength <= maxBytes) {
    return { value, truncated: false, byteLength: bytes.byteLength };
  }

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

  return {
    value: textDecoder.decode(bytes.subarray(0, end)),
    truncated: true,
    byteLength: bytes.byteLength,
  };
}

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_ENV_KEY_PATTERN.test(key) || SENSITIVE_ENV_PREFIX_PATTERN.test(key);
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

export function resolveLimits(
  limits?: SandboxLimits,
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
): ResolvedSandboxLimits {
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
    if (totalLength > MAX_TOTAL_ARGS_LENGTH) {
      invalid(`total args length exceeds maximum of ${MAX_TOTAL_ARGS_LENGTH}`);
    }
    return validated;
  });
}

function validateEnv(
  env: Record<string, string> | undefined,
  allowSensitiveEnv: boolean,
  allowedEnvKeys?: readonly string[],
): Record<string, string> {
  if (env === undefined) return {};
  if (typeof env !== "object" || env === null || Array.isArray(env)) invalid("env must be a plain object");

  const entries = Object.entries(env);
  if (entries.length > MAX_ENV_COUNT) invalid(`env exceeds maximum count of ${MAX_ENV_COUNT}`);

  const allowlist = allowedEnvKeys ? new Set(allowedEnvKeys) : undefined;
  const validated: Record<string, string> = {};

  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > MAX_ENV_KEY_LENGTH || !SAFE_ENV_KEY_PATTERN.test(key)) {
      invalid(`env key "${scrubSecrets(key)}" is invalid`);
    }
    if (allowlist && !allowlist.has(key)) invalid(`env key "${key}" is not in allowedEnvKeys`);
    if (!allowSensitiveEnv && isSensitiveEnvKey(key)) {
      invalid(`env key "${key}" appears sensitive and is blocked by default`);
    }
    validated[key] = assertSafeString(`env value for "${key}"`, value, MAX_ENV_VALUE_LENGTH);
  }
  return validated;
}

function validateCwd(cwd?: string): string | undefined {
  if (cwd === undefined) return undefined;
  const safe = assertSafeString("cwd", cwd, MAX_CWD_LENGTH, { nonEmpty: true });
  if (
    safe.startsWith("/") ||
    safe.startsWith("\\") ||
    /^[A-Za-z]:/.test(safe) ||
    safe.split(/[/\\]/).includes("..")
  ) {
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
  if (metadata === undefined) return {};
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    invalid("metadata must be a plain object");
  }
  const entries = Object.entries(metadata);
  if (entries.length > MAX_METADATA_KEYS) invalid(`metadata exceeds maximum count of ${MAX_METADATA_KEYS}`);

  const validated: Record<string, string> = {};
  for (const [key, value] of entries) {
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

export function boundExecutionResult(
  result: SandboxExecutionResult,
  limits: { maxStdoutBytes: number; maxStderrBytes: number },
): SandboxExecutionResult {
  const stdout = truncateUtf8Bytes(scrubSecrets(result.stdout), limits.maxStdoutBytes);
  const stderr = truncateUtf8Bytes(scrubSecrets(result.stderr), limits.maxStderrBytes);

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
