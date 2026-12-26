import { SandboxError } from "./types";
import type {
  SandboxCapability, SandboxExecutionRequest, SandboxExecutionResult, SandboxExecutionStatus, SandboxProvider,
} from "./types";
import {
  DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, boundExecutionResult,
  hasControlChars, scrubSecrets, utf8ByteLength, validateExecutionRequest,
} from "./validation";

export const GITHUB_ACTIONS_PROVIDER_ID = "github-actions";
export const DEFAULT_SANDBOX_WORKFLOW_FILE = "codra-sandbox.yml";
export const DEFAULT_SANDBOX_REF = "main";
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_MAX_INPUTS_BYTES = 65_535;

const SAFE_REPO_PART_PATTERN = /^[A-Za-z0-9._-]+$/;
const SAFE_WORKFLOW_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(yml|yaml)$/;
const INVALID_REF_CHARS_PATTERN = /[ ~^:?*[\\]/;

export interface GitHubActionsRunStatus {
  id: number;
  status: "queued" | "in_progress" | "completed" | "waiting" | "requested" | "pending";
  conclusion:
    | "success" | "failure" | "cancelled" | "timed_out"
    | "action_required" | "neutral" | "skipped" | "stale" | null;
  htmlUrl?: string;
}

export interface GitHubActionsRunLogs {
  stdout?: string;
  stderr?: string;
}

export interface GitHubActionsClient {
  dispatchWorkflow(params: {
    owner: string; repo: string; workflowId: string; ref: string; inputs: Record<string, string>;
  }): Promise<{ runId?: number; htmlUrl?: string } | void>;
  findWorkflowRun?(params: {
    owner: string; repo: string; workflowId: string; ref: string; dispatchedAt: string; correlationId?: string;
  }): Promise<{ runId: number; htmlUrl?: string } | null>;
  getWorkflowRun(params: { owner: string; repo: string; runId: number }): Promise<GitHubActionsRunStatus>;
  cancelWorkflowRun?(params: { owner: string; repo: string; runId: number }): Promise<void>;
  getRunLogs?(params: {
    owner: string; repo: string; runId: number; maxBytes?: number;
  }): Promise<GitHubActionsRunLogs | string | null>;
}

export interface GitHubActionsSandboxConfig {
  id?: string;
  name?: string;
  client?: GitHubActionsClient;
  owner: string;
  repo: string;
  workflowFile?: string;
  ref?: string;
  pollIntervalMs?: number;
  maxInputsBytes?: number;
  maxPollAttempts?: number;
  defaultTimeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function validateRepoPart(label: string, value: string): string {
  if (
    typeof value !== "string" || value.length === 0 || value.length > 100 ||
    value === "." || value === ".." || !SAFE_REPO_PART_PATTERN.test(value)
  ) {
    throw new SandboxError("INVALID_REQUEST", `${label} "${scrubSecrets(String(value))}" is invalid`, {
      providerId: GITHUB_ACTIONS_PROVIDER_ID,
    });
  }
  return value;
}

export function validateWorkflowFileName(workflowFile: string): string {
  if (
    typeof workflowFile !== "string" || workflowFile.length === 0 || workflowFile.length > 128 ||
    !SAFE_WORKFLOW_FILE_PATTERN.test(workflowFile)
  ) {
    throw new SandboxError(
      "INVALID_REQUEST",
      `workflowFile "${scrubSecrets(String(workflowFile))}" must be a safe .yml or .yaml filename without path separators`,
      { providerId: GITHUB_ACTIONS_PROVIDER_ID },
    );
  }
  return workflowFile;
}

export function validateGitRef(ref: string): string {
  if (
    typeof ref !== "string" || ref.length === 0 || ref.length > 256 ||
    hasControlChars(ref) || INVALID_REF_CHARS_PATTERN.test(ref) ||
    ref === "@" || ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/") ||
    ref.endsWith(".") || ref.endsWith(".lock") || ref.includes("..") ||
    ref.includes("//") || ref.includes("@{") || ref.includes("/.") || ref.includes(".lock/")
  ) {
    throw new SandboxError("INVALID_REQUEST", `ref "${scrubSecrets(String(ref))}" is not a valid git ref`, {
      providerId: GITHUB_ACTIONS_PROVIDER_ID,
    });
  }
  return ref;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type RaceOutcome<T> = { kind: "value"; value: T } | { kind: "timed_out" } | { kind: "cancelled" };

async function raceWithDeadline<T>(
  operation: Promise<T>,
  remainingMs: number,
  signal?: AbortSignal,
): Promise<RaceOutcome<T>> {
  if (signal?.aborted) return { kind: "cancelled" };
  if (remainingMs <= 0) return { kind: "timed_out" };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const guard = new Promise<RaceOutcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "timed_out" }), remainingMs);
    if (signal) {
      onAbort = () => resolve({ kind: "cancelled" });
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([
      operation.then((value): RaceOutcome<T> => ({ kind: "value", value })),
      guard,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  }
}

function mapRunConclusion(
  conclusion: GitHubActionsRunStatus["conclusion"],
): { status: SandboxExecutionStatus; exitCode: number | null; error?: string } {
  switch (conclusion) {
    case "success":
      return { status: "succeeded", exitCode: 0 };
    case "cancelled":
      return { status: "cancelled", exitCode: null, error: "Workflow run was cancelled" };
    case "timed_out":
      return { status: "timed_out", exitCode: null, error: "Workflow run timed out on GitHub Actions" };
    case "skipped":
    case "neutral":
    default:
      return { status: "failed", exitCode: 1, error: `Workflow run finished with conclusion: ${conclusion ?? "unknown"}` };
  }
}

function errorMessage(err: unknown): string {
  return scrubSecrets(err instanceof Error ? err.message : String(err));
}

export class GitHubActionsSandboxProvider implements SandboxProvider {
  readonly id: string;
  readonly name: string;
  readonly capabilities: readonly SandboxCapability[] = ["shell", "git", "filesystem", "env", "artifacts"];

  private readonly client?: GitHubActionsClient;
  private readonly owner: string;
  private readonly repo: string;
  private readonly workflowFile: string;
  private readonly ref: string;
  private readonly pollIntervalMs: number;
  private readonly maxInputsBytes: number;
  private readonly maxPollAttempts?: number;
  private readonly defaultTimeoutMs: number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(config: GitHubActionsSandboxConfig) {
    this.id = config.id ?? GITHUB_ACTIONS_PROVIDER_ID;
    this.name = config.name ?? "GitHub Actions Sandbox";
    this.client = config.client;
    this.owner = validateRepoPart("owner", config.owner);
    this.repo = validateRepoPart("repo", config.repo);
    this.workflowFile = validateWorkflowFileName(config.workflowFile ?? DEFAULT_SANDBOX_WORKFLOW_FILE);
    this.ref = validateGitRef(config.ref ?? DEFAULT_SANDBOX_REF);
    this.pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (!Number.isFinite(this.pollIntervalMs) || this.pollIntervalMs < 0) {
      throw new SandboxError("INVALID_REQUEST", "pollIntervalMs must be a non-negative finite number", { providerId: this.id });
    }
    this.maxInputsBytes = config.maxInputsBytes ?? DEFAULT_MAX_INPUTS_BYTES;
    if (!Number.isInteger(this.maxInputsBytes) || this.maxInputsBytes < 1) {
      throw new SandboxError("INVALID_REQUEST", "maxInputsBytes must be a positive integer", { providerId: this.id });
    }
    if (config.maxPollAttempts !== undefined && (!Number.isInteger(config.maxPollAttempts) || config.maxPollAttempts < 1)) {
      throw new SandboxError("INVALID_REQUEST", "maxPollAttempts must be a positive integer", { providerId: this.id });
    }
    this.maxPollAttempts = config.maxPollAttempts;
    const timeout = config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeout) || timeout < MIN_TIMEOUT_MS || timeout > MAX_TIMEOUT_MS) {
      throw new SandboxError(
        "INVALID_REQUEST",
        `defaultTimeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
        { providerId: this.id },
      );
    }
    this.defaultTimeoutMs = timeout;
    this.sleepFn = config.sleep ?? defaultSleep;
  }

  isAvailable(): boolean {
    return this.client !== undefined;
  }

  private terminalResult(
    executionId: string | undefined,
    status: SandboxExecutionStatus,
    exitCode: number | null,
    durationMs: number,
    limits: { maxStdoutBytes: number; maxStderrBytes: number },
    extra: { stdout?: string; stderr?: string; externalUrl?: string; error?: string } = {},
  ): SandboxExecutionResult {
    return boundExecutionResult(
      {
        providerId: this.id, executionId, status, exitCode,
        stdout: extra.stdout ?? "", stderr: extra.stderr ?? "",
        stdoutTruncated: false, stderrTruncated: false,
        durationMs: Math.max(0, durationMs), externalUrl: extra.externalUrl, error: extra.error,
      },
      limits,
    );
  }

  private buildInputs(
    command: string, args: string[], env: Record<string, string>, cwd: string | undefined,
    stdin: string | undefined, timeoutMs: number, correlationId: string | undefined,
  ): Record<string, string> {
    const inputs: Record<string, string> = { command, timeout_ms: String(timeoutMs) };
    if (correlationId) inputs.correlation_id = correlationId;
    if (args.length > 0) inputs.args_json = JSON.stringify(args);
    if (cwd) inputs.cwd = cwd;
    if (Object.keys(env).length > 0) inputs.env_json = JSON.stringify(env);
    if (stdin !== undefined && stdin.length > 0) inputs.stdin = stdin;

    const encodedBytes = utf8ByteLength(JSON.stringify(inputs));
    if (encodedBytes > this.maxInputsBytes) {
      throw new SandboxError(
        "INVALID_REQUEST",
        `workflow_dispatch inputs (${encodedBytes} bytes) exceed limit of ${this.maxInputsBytes} bytes`,
        { providerId: this.id },
      );
    }
    return inputs;
  }

  private async cancelQuietly(client: GitHubActionsClient, runId: number): Promise<void> {
    if (!client.cancelWorkflowRun) return;
    try { await client.cancelWorkflowRun({ owner: this.owner, repo: this.repo, runId }); } catch { /* best-effort */ }
  }

  private async fetchLogsQuietly(
    client: GitHubActionsClient, runId: number, maxBytes: number, remainingMs: number, signal?: AbortSignal,
  ): Promise<GitHubActionsRunLogs> {
    if (!client.getRunLogs) return {};
    try {
      const outcome = await raceWithDeadline(
        client.getRunLogs({ owner: this.owner, repo: this.repo, runId, maxBytes }),
        Math.max(1, remainingMs),
        signal,
      );
      if (outcome.kind !== "value") {
        return { stderr: `[sandbox] warning: log fetch ${outcome.kind === "timed_out" ? "timed out" : "was cancelled"}` };
      }
      const logs = outcome.value;
      if (!logs) return {};
      return typeof logs === "string" ? { stdout: logs } : logs;
    } catch (err) {
      return { stderr: `[sandbox] warning: failed to fetch workflow run logs (${errorMessage(err)})` };
    }
  }

  async execute(request: SandboxExecutionRequest): Promise<SandboxExecutionResult> {
    if (!this.client) {
      throw new SandboxError("UNSUPPORTED_CAPABILITY", "GitHub Actions sandbox client is not configured", {
        providerId: this.id,
      });
    }
    const client = this.client;
    const validated = validateExecutionRequest(request, { defaultTimeoutMs: this.defaultTimeoutMs });
    const inputs = this.buildInputs(
      validated.command, validated.args, validated.env, validated.cwd,
      validated.stdin, validated.limits.timeoutMs, validated.id,
    );

    const startedAt = Date.now();
    const dispatchedAt = new Date(startedAt).toISOString();
    if (validated.signal?.aborted) {
      return this.terminalResult(validated.id, "cancelled", null, 0, validated.limits, {
        error: "Execution cancelled before dispatch",
      });
    }

    let runId: number | undefined;
    let externalUrl: string | undefined;
    try {
      const dispatchResult = await client.dispatchWorkflow({
        owner: this.owner, repo: this.repo, workflowId: this.workflowFile, ref: this.ref, inputs,
      });
      if (dispatchResult) { runId = dispatchResult.runId; externalUrl = dispatchResult.htmlUrl; }
      if (runId === undefined && client.findWorkflowRun) {
        const located = await client.findWorkflowRun({
          owner: this.owner, repo: this.repo, workflowId: this.workflowFile,
          ref: this.ref, dispatchedAt, correlationId: validated.id,
        });
        if (located) { runId = located.runId; externalUrl = located.htmlUrl ?? externalUrl; }
      }
    } catch (err) {
      if (err instanceof SandboxError) throw err;
      throw new SandboxError("DISPATCH_FAILED", `Failed to dispatch GitHub Actions workflow: ${errorMessage(err)}`, {
        providerId: this.id,
      });
    }

    if (runId === undefined) {
      throw new SandboxError("DISPATCH_FAILED", "GitHub Actions workflow was dispatched but no runId could be resolved", {
        providerId: this.id,
      });
    }

    const deadline = startedAt + validated.limits.timeoutMs;
    let attempts = 0;

    while (true) {
      const remainingMs = deadline - Date.now();
      if (validated.signal?.aborted) {
        await this.cancelQuietly(client, runId);
        return this.terminalResult(String(runId), "cancelled", null, Date.now() - startedAt, validated.limits, {
          externalUrl, error: "Execution cancelled while waiting for workflow run",
        });
      }
      if (remainingMs <= 0) {
        await this.cancelQuietly(client, runId);
        return this.terminalResult(String(runId), "timed_out", null, Date.now() - startedAt, validated.limits, {
          externalUrl, error: `Workflow run timed out after ${validated.limits.timeoutMs}ms`,
        });
      }

      attempts += 1;
      let pollOutcome: RaceOutcome<GitHubActionsRunStatus>;
      try {
        pollOutcome = await raceWithDeadline(
          client.getWorkflowRun({ owner: this.owner, repo: this.repo, runId }),
          remainingMs,
          validated.signal,
        );
      } catch (err) {
        await this.cancelQuietly(client, runId);
        throw new SandboxError(
          "EXECUTION_FAILED",
          `Failed to poll GitHub Actions workflow run ${runId}: ${errorMessage(err)}`,
          { providerId: this.id, retryable: true },
        );
      }

      if (pollOutcome.kind !== "value") {
        await this.cancelQuietly(client, runId);
        const isTimeout = pollOutcome.kind === "timed_out";
        return this.terminalResult(
          String(runId), isTimeout ? "timed_out" : "cancelled", null, Date.now() - startedAt, validated.limits,
          { externalUrl, error: isTimeout ? `Workflow run timed out after ${validated.limits.timeoutMs}ms` : "Execution cancelled while polling workflow run" },
        );
      }

      const run = pollOutcome.value;
      externalUrl = run.htmlUrl ?? externalUrl;
      if (run.status === "completed") {
        const mapped = mapRunConclusion(run.conclusion);
        const maxLogBytes = Math.max(validated.limits.maxStdoutBytes, validated.limits.maxStderrBytes);
        const logs = await this.fetchLogsQuietly(client, runId, maxLogBytes, deadline - Date.now(), validated.signal);
        return this.terminalResult(String(runId), mapped.status, mapped.exitCode, Date.now() - startedAt, validated.limits, {
          stdout: logs.stdout, stderr: logs.stderr, externalUrl, error: mapped.error,
        });
      }

      if (this.maxPollAttempts !== undefined && attempts >= this.maxPollAttempts) {
        await this.cancelQuietly(client, runId);
        return this.terminalResult(String(runId), "timed_out", null, Date.now() - startedAt, validated.limits, {
          externalUrl, error: `Workflow run exceeded maxPollAttempts (${this.maxPollAttempts})`,
        });
      }

      await this.sleepFn(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())), validated.signal);
    }
  }
}
