import { scrubString } from "../logger";

export type SandboxCapability =
  | "shell"
  | "git"
  | "network"
  | "filesystem"
  | "wasm"
  | "env"
  | "artifacts"
  | "custom";

export type SandboxErrorCode =
  | "INVALID_REQUEST"
  | "UNSUPPORTED_CAPABILITY"
  | "PROVIDER_NOT_FOUND"
  | "TIMEOUT"
  | "CANCELLED"
  | "DISPATCH_FAILED"
  | "EXECUTION_FAILED"
  | "MODULE_INVALID"
  | "MODULE_TOO_LARGE"
  | "IMPORT_REJECTED"
  | "MEMORY_LIMIT_EXCEEDED"
  | "OUTPUT_TRUNCATED"
  | "INTERNAL_ERROR";

export interface SandboxErrorOptions {
  providerId?: string;
  retryable?: boolean;
  cause?: unknown;
}

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  readonly providerId?: string;
  readonly retryable: boolean;
  readonly cause?: unknown;

  constructor(
    code: SandboxErrorCode,
    message: string,
    options: SandboxErrorOptions = {},
  ) {
    super(scrubString(message));
    this.name = "SandboxError";
    this.code = code;
    this.providerId = options.providerId;
    this.retryable = options.retryable ?? false;
    this.cause = options.cause;
  }
}

export interface SandboxLimits {
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  maxMemoryBytes?: number;
  maxModuleBytes?: number;
}

export interface SandboxWasmInput {
  module: Uint8Array;
  args?: readonly number[];
  imports?: WebAssembly.Imports;
}

export interface SandboxExecutionRequest {
  id?: string;
  /**
   * Command to execute (shell/workflow providers) or exported function name (WASM providers).
   */
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  /**
   * Secret-looking environment variable names are rejected unless explicitly opted in.
   */
  allowSensitiveEnv?: boolean;
  /**
   * Optional strict allowlist of permitted environment variable keys.
   */
  allowedEnvKeys?: readonly string[];
  stdin?: string;
  cwd?: string;
  limits?: SandboxLimits;
  signal?: AbortSignal;
  metadata?: Record<string, string>;
  wasm?: SandboxWasmInput;
}

export type SandboxExecutionStatus =
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled";

export interface SandboxExecutionResult {
  providerId: string;
  executionId?: string;
  status: SandboxExecutionStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  output?: unknown;
  externalUrl?: string;
  error?: string;
}

export interface SandboxProvider {
  readonly id: string;
  readonly name: string;
  readonly capabilities: readonly SandboxCapability[];
  isAvailable(): boolean | Promise<boolean>;
  execute(request: SandboxExecutionRequest): Promise<SandboxExecutionResult>;
}
