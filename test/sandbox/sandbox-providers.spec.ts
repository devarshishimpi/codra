import { describe, expect, it, vi } from "vitest";
import {
  GITHUB_ACTIONS_PROVIDER_ID,
  GitHubActionsSandboxProvider,
  MAX_COMMAND_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
  SandboxError,
  SandboxRegistry,
  WASM_PROVIDER_ID,
  WasmSandboxProvider,
  boundExecutionResult,
  createDefaultSandboxRegistry,
  isSensitiveEnvKey,
  scrubSecrets,
  truncateUtf8Bytes,
  validateExecutionRequest,
  validateGitRef,
  validateWorkflowFileName,
} from "../../packages/core/src/sandbox";
import type { GitHubActionsClient, SandboxProvider } from "../../packages/core/src/sandbox";

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

function uleb(value: number): number[] {
  const bytes: number[] = [];
  let v = value;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return bytes;
}

const encStr = (s: string) => { const b = new TextEncoder().encode(s); return [...uleb(b.byteLength), ...b]; };
const sec = (id: number, p: number[]) => [id, ...uleb(p.length), ...p];
const wasm = (...sections: number[][]) => new Uint8Array([...WASM_MAGIC, ...sections.flat()]);

const buildAddWasm = () =>
  wasm(sec(1, [1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]), sec(3, [1, 0]), sec(7, [1, ...encStr("add"), 0, 0]), sec(10, [1, 7, 0, 0x20, 0, 0x20, 1, 0x6a, 0x0b]));

const buildImportWasm = (mod = "env", field = "hostFn") =>
  wasm(
    sec(1, [1, 0x60, 1, 0x7f, 1, 0x7f]),
    sec(2, [1, ...encStr(mod), ...encStr(field), 0, 0]),
    sec(3, [1, 0]),
    sec(7, [1, ...encStr("callHost"), 0, 1]),
    sec(10, [1, 6, 0, 0x20, 0, 0x10, 0, 0x0b]),
  );

const buildTrapWasm = () =>
  wasm(sec(1, [1, 0x60, 0, 0]), sec(3, [1, 0]), sec(7, [1, ...encStr("boom"), 0, 0]), sec(10, [1, 3, 0, 0x00, 0x0b]));

const buildMemoryWasm = (initialPages: number) =>
  wasm(
    sec(1, [1, 0x60, 0, 0]),
    sec(3, [1, 0]),
    sec(5, [1, 0x00, ...uleb(initialPages)]),
    sec(7, [2, ...encStr("noop"), 0, 0, ...encStr("mem"), 2, 0]),
    sec(10, [1, 2, 0, 0x0b]),
  );

function mockGhClient(overrides: Partial<GitHubActionsClient> = {}): GitHubActionsClient {
  return {
    dispatchWorkflow: vi.fn().mockResolvedValue({ runId: 101, htmlUrl: "https://github.com/acme/demo/actions/runs/101" }),
    getWorkflowRun: vi.fn().mockResolvedValue({
      id: 101, status: "completed", conclusion: "success", htmlUrl: "https://github.com/acme/demo/actions/runs/101",
    }),
    cancelWorkflowRun: vi.fn().mockResolvedValue(undefined),
    getRunLogs: vi.fn().mockResolvedValue({ stdout: "all tests passed\n", stderr: "" }),
    ...overrides,
  };
}

describe("sandbox validation & output bounding", () => {
  it("accepts a valid request and clones mutable inputs", () => {
    const args = ["test", "--run"];
    const env = { CI: "true", NODE_ENV: "test" };
    const validated = validateExecutionRequest({
      id: "req-1", command: "npm", args, env, cwd: "packages/core", stdin: "hello\nworld",
      limits: { timeoutMs: 5_000, maxStdoutBytes: 1_024, maxStderrBytes: 512 }, metadata: { repo: "demo" },
    });
    args.push("mutated");
    env.CI = "false";
    expect(validated).toMatchObject({
      command: "npm", args: ["test", "--run"], env: { CI: "true", NODE_ENV: "test" },
      cwd: "packages/core", limits: { timeoutMs: 5_000 },
    });
  });

  it("rejects empty, null-byte, control-char, and oversized commands", () => {
    for (const command of ["", "   ", "ls\0-la", "ls\nwhoami", "a".repeat(MAX_COMMAND_LENGTH + 1)]) {
      expect(() => validateExecutionRequest({ command })).toThrow(SandboxError);
    }
  });

  it("rejects unsafe args, cwd traversal, and out-of-bounds limits", () => {
    expect(() => validateExecutionRequest({ command: "echo", args: ["ok", "bad\0arg"] })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", cwd: "../secrets" })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", cwd: "/etc" })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", limits: { timeoutMs: 10 } })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", limits: { timeoutMs: MAX_TIMEOUT_MS + 1 } })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", limits: { maxStdoutBytes: MAX_OUTPUT_BYTES + 1 } })).toThrow(SandboxError);
  });

  it("blocks secret-looking env vars by default unless explicitly permitted", () => {
    expect(isSensitiveEnvKey("GITHUB_TOKEN")).toBe(true);
    expect(isSensitiveEnvKey("AWS_SECRET_ACCESS_KEY")).toBe(true);
    expect(isSensitiveEnvKey("DATABASE_URL")).toBe(true);
    expect(isSensitiveEnvKey("CI")).toBe(false);

    expect(() => validateExecutionRequest({ command: "npm", env: { GITHUB_TOKEN: "ghp_123456789012345678901234" } })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "npm", env: { "BAD-KEY": "1" } })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "npm", env: { ALLOWED: "1", OTHER: "2" }, allowedEnvKeys: ["ALLOWED"] })).toThrow(SandboxError);

    const allowed = validateExecutionRequest({ command: "npm", env: { API_TOKEN: "custom" }, allowSensitiveEnv: true });
    expect(allowed.env.API_TOKEN).toBe("custom");
  });

  it("truncates multi-byte UTF-8 output cleanly without broken codepoints", () => {
    const truncated = truncateUtf8Bytes("hello 🚀 world", 8);
    expect(truncated).toMatchObject({ truncated: true, value: "hello " });
    expect(truncated.value.includes("\uFFFD")).toBe(false);
    expect(truncateUtf8Bytes("abc", 10)).toMatchObject({ truncated: false, value: "abc" });
  });

  it("scrubs secrets from stdout, stderr, and error fields", () => {
    const fakeGh = `ghp_${"A".repeat(28)}`;
    const fakePat = `github_pat_${"B".repeat(24)}`;
    const fakeAws = `AKIA${"C".repeat(16)}`;
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123";
    const scrubbed = scrubSecrets(`Authorization: Bearer supersecrettoken123 ${fakeGh} ${fakePat} ${fakeAws} ${fakeJwt}`);
    for (const secret of [fakeGh, fakePat, fakeAws, fakeJwt, "supersecrettoken123"]) {
      expect(scrubbed).not.toContain(secret);
    }

    const bounded = boundExecutionResult(
      {
        providerId: "test", status: "succeeded", exitCode: 0,
        stdout: `${"x".repeat(20)} ${fakeGh}`, stderr: "e".repeat(50),
        stdoutTruncated: false, stderrTruncated: false, durationMs: 12, error: `leaked ${fakeGh}`,
      },
      { maxStdoutBytes: 12, maxStderrBytes: 10 },
    );
    expect(bounded).toMatchObject({ stdout: "x".repeat(12), stdoutTruncated: true, stderr: "e".repeat(10), stderrTruncated: true });
    expect(bounded.error).not.toContain(fakeGh);
  });
});

describe("GitHubActionsSandboxProvider", () => {
  it("reports unavailable without an injected client", async () => {
    const provider = new GitHubActionsSandboxProvider({ owner: "acme", repo: "demo" });
    expect(provider.isAvailable()).toBe(false);
    await expect(provider.execute({ command: "npm" })).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
  });

  it("validates workflow filenames and git refs", () => {
    expect(validateWorkflowFileName("codra-sandbox.yml")).toBe("codra-sandbox.yml");
    expect(validateWorkflowFileName("ci.yaml")).toBe("ci.yaml");
    for (const bad of ["../evil.yml", "dir/ci.yml", "script.sh"]) {
      expect(() => validateWorkflowFileName(bad)).toThrow(SandboxError);
    }
    expect(validateGitRef("main")).toBe("main");
    expect(validateGitRef("refs/heads/feat/test")).toBe("refs/heads/feat/test");
    for (const bad of ["", "main..dev", "bad ref", "branch\nname"]) {
      expect(() => validateGitRef(bad)).toThrow(SandboxError);
    }
  });

  it("dispatches, polls until completion, and returns bounded logs", async () => {
    const getWorkflowRun = vi.fn()
      .mockResolvedValueOnce({ id: 42, status: "queued", conclusion: null })
      .mockResolvedValueOnce({ id: 42, status: "in_progress", conclusion: null })
      .mockResolvedValueOnce({ id: 42, status: "completed", conclusion: "success", htmlUrl: "https://github.com/acme/demo/actions/runs/42" });
    const client = mockGhClient({
      dispatchWorkflow: vi.fn().mockResolvedValue({ runId: 42 }),
      getWorkflowRun,
      getRunLogs: vi.fn().mockResolvedValue({ stdout: "0123456789abcdef", stderr: "" }),
    });

    const provider = new GitHubActionsSandboxProvider({
      client, owner: "acme", repo: "demo", workflowFile: "codra-sandbox.yml", ref: "main",
      pollIntervalMs: 1, sleep: vi.fn().mockResolvedValue(undefined),
    });
    const result = await provider.execute({
      id: "corr-42", command: "npm", args: ["test"], cwd: "packages/core", limits: { maxStdoutBytes: 10 },
    });

    expect(provider.isAvailable()).toBe(true);
    expect(client.dispatchWorkflow).toHaveBeenCalledWith({
      owner: "acme", repo: "demo", workflowId: "codra-sandbox.yml", ref: "main",
      inputs: expect.objectContaining({ command: "npm", args_json: JSON.stringify(["test"]), cwd: "packages/core", correlation_id: "corr-42" }),
    });
    expect(getWorkflowRun).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({
      status: "succeeded", exitCode: 0, stdout: "0123456789", stdoutTruncated: true,
      externalUrl: "https://github.com/acme/demo/actions/runs/42",
    });
  });

  it("ignores untrusted metadata overrides for target repo, workflow, and ref", async () => {
    const client = mockGhClient();
    const provider = new GitHubActionsSandboxProvider({
      client, owner: "acme", repo: "demo", workflowFile: "codra-sandbox.yml", ref: "main",
      pollIntervalMs: 0, sleep: vi.fn().mockResolvedValue(undefined),
    });
    await provider.execute({
      command: "npm",
      metadata: { owner: "evil", repo: "pwn", workflowFile: "steal.yml", ref: "attacker" },
    });
    expect(client.dispatchWorkflow).toHaveBeenCalledWith(expect.objectContaining({
      owner: "acme", repo: "demo", workflowId: "codra-sandbox.yml", ref: "main",
    }));
  });

  it("locates dispatched run via findWorkflowRun and maps failures", async () => {
    const client = mockGhClient({
      dispatchWorkflow: vi.fn().mockResolvedValue(undefined),
      findWorkflowRun: vi.fn().mockResolvedValue({ runId: 77, htmlUrl: "https://github.com/acme/demo/actions/runs/77" }),
      getWorkflowRun: vi.fn().mockResolvedValue({ id: 77, status: "completed", conclusion: "failure" }),
    });
    const provider = new GitHubActionsSandboxProvider({
      client, owner: "acme", repo: "demo", pollIntervalMs: 0, sleep: vi.fn().mockResolvedValue(undefined),
    });
    const result = await provider.execute({ command: "npm", args: ["test"] });
    expect(client.findWorkflowRun).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ executionId: "77", status: "failed", exitCode: 1 });
  });

  it("scrubs secrets from dispatch errors and rejects oversized inputs", async () => {
    const leakedToken = `ghp_${"Z".repeat(28)}`;
    const failProvider = new GitHubActionsSandboxProvider({
      client: mockGhClient({ dispatchWorkflow: vi.fn().mockRejectedValue(new Error(`401 Unauthorized for ${leakedToken}`)) }),
      owner: "acme", repo: "demo",
    });
    try {
      await failProvider.execute({ command: "npm" });
      expect.unreachable("expected dispatch to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(SandboxError);
      expect((err as SandboxError).code).toBe("DISPATCH_FAILED");
      expect((err as SandboxError).message).not.toContain(leakedToken);
    }

    const client = mockGhClient();
    const smallInputs = new GitHubActionsSandboxProvider({ client, owner: "acme", repo: "demo", maxInputsBytes: 64 });
    await expect(smallInputs.execute({ command: "echo", stdin: "a".repeat(200) })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(client.dispatchWorkflow).not.toHaveBeenCalled();
  });

  it("cancels workflow run on timeout and AbortSignal", async () => {
    const cancelWorkflowRun = vi.fn().mockResolvedValue(undefined);
    const inProgress = vi.fn().mockResolvedValue({ id: 101, status: "in_progress", conclusion: null });
    const timeoutProvider = new GitHubActionsSandboxProvider({
      client: mockGhClient({ getWorkflowRun: inProgress, cancelWorkflowRun }),
      owner: "acme", repo: "demo", pollIntervalMs: 0, maxPollAttempts: 2, sleep: vi.fn().mockResolvedValue(undefined),
    });
    expect(await timeoutProvider.execute({ command: "sleep" })).toMatchObject({ status: "timed_out", exitCode: null });
    expect(cancelWorkflowRun).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const abortProvider = new GitHubActionsSandboxProvider({
      client: mockGhClient({ getWorkflowRun: inProgress, cancelWorkflowRun }),
      owner: "acme", repo: "demo", pollIntervalMs: 1, sleep: async () => { controller.abort(); },
    });
    expect(await abortProvider.execute({ command: "sleep", signal: controller.signal })).toMatchObject({ status: "cancelled" });
    expect(cancelWorkflowRun).toHaveBeenCalledTimes(2);
  });
});

describe("WasmSandboxProvider", () => {
  it("executes a dependency-free WASM module", async () => {
    const provider = new WasmSandboxProvider();
    expect(provider.isAvailable()).toBe(true);
    const result = await provider.execute({ command: "add", wasm: { module: buildAddWasm(), args: [19, 23] } });
    expect(result).toMatchObject({ providerId: WASM_PROVIDER_ID, status: "succeeded", exitCode: 0, output: 42, stdout: "42" });
  });

  it("denies imports by default and permits only allowlisted host imports", async () => {
    const defaultProvider = new WasmSandboxProvider();
    const moduleBytes = buildImportWasm("env", "hostFn");

    await expect(defaultProvider.execute({ command: "callHost", wasm: { module: moduleBytes, args: [5] } }))
      .rejects.toMatchObject({ code: "IMPORT_REJECTED" });
    await expect(defaultProvider.execute({
      command: "callHost",
      wasm: { module: moduleBytes, args: [5], imports: { env: { hostFn: (x: number) => x * 2 } } },
    })).rejects.toMatchObject({ code: "IMPORT_REJECTED" });

    // Prototype-chain namespaces such as Object.prototype.constructor must never resolve as allowed imports.
    await expect(defaultProvider.execute({
      command: "callHost",
      wasm: { module: buildImportWasm("constructor", "keys"), args: [5] },
    })).rejects.toMatchObject({ code: "IMPORT_REJECTED" });

    const allowlisted = new WasmSandboxProvider({ allowedImports: { env: { hostFn: (x: number) => x * 3 } } });
    expect(await allowlisted.execute({ command: "callHost", wasm: { module: moduleBytes, args: [7] } }))
      .toMatchObject({ status: "succeeded", output: 21 });
  });

  it("rejects oversized modules, invalid bytes, oversized initial memory, and missing exports", async () => {
    const small = new WasmSandboxProvider({ maxModuleBytes: 16, maxMemoryBytes: 65_536 });
    await expect(small.execute({ command: "add", wasm: { module: buildAddWasm(), args: [1, 2] } }))
      .rejects.toMatchObject({ code: "MODULE_TOO_LARGE" });

    const provider = new WasmSandboxProvider({ maxMemoryBytes: 65_536 });
    await expect(provider.execute({ command: "add", wasm: { module: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) } }))
      .rejects.toMatchObject({ code: "MODULE_INVALID" });
    await expect(provider.execute({ command: "noop", wasm: { module: buildMemoryWasm(4) } }))
      .rejects.toMatchObject({ code: "MEMORY_LIMIT_EXCEEDED" });
    await expect(provider.execute({ command: "missingExport", wasm: { module: buildAddWasm(), args: [1, 2] } }))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("handles WASM runtime traps cleanly and respects pre-aborted signals", async () => {
    const provider = new WasmSandboxProvider();
    const trap = await provider.execute({ command: "boom", wasm: { module: buildTrapWasm() } });
    expect(trap).toMatchObject({ status: "failed", exitCode: 1 });
    expect(trap.error).toContain("trapped");

    const controller = new AbortController();
    controller.abort();
    const cancelled = await provider.execute({
      command: "add", signal: controller.signal, wasm: { module: buildAddWasm(), args: [1, 2] },
    });
    expect(cancelled.status).toBe("cancelled");
  });
});

describe("SandboxRegistry", () => {
  it("sets GitHub Actions as default when configured and includes optional WASM", async () => {
    const registry = createDefaultSandboxRegistry({
      githubActions: { client: mockGhClient(), owner: "acme", repo: "demo", pollIntervalMs: 0, sleep: vi.fn().mockResolvedValue(undefined) },
    });
    expect(registry.getDefaultId()).toBe(GITHUB_ACTIONS_PROVIDER_ID);
    expect(registry.findByCapability("wasm").map((p) => p.id)).toEqual([WASM_PROVIDER_ID]);

    expect(await registry.execute({ command: "npm", args: ["test"] }))
      .toMatchObject({ providerId: GITHUB_ACTIONS_PROVIDER_ID, status: "succeeded" });
    expect(await registry.execute(
      { command: "add", wasm: { module: buildAddWasm(), args: [2, 3] } },
      { providerId: WASM_PROVIDER_ID, requiredCapability: "wasm" },
    )).toMatchObject({ output: 5 });
  });

  it("supports custom/paid providers without requiring them by default", async () => {
    const empty = createDefaultSandboxRegistry();
    expect(empty.getDefaultId()).toBeUndefined();
    expect(empty.has(WASM_PROVIDER_ID)).toBe(true);

    const customProvider: SandboxProvider = {
      id: "e2b", name: "E2B Paid Sandbox", capabilities: ["shell", "filesystem", "network"],
      isAvailable: () => true,
      execute: vi.fn().mockResolvedValue({
        providerId: "e2b", status: "succeeded", exitCode: 0, stdout: "from e2b", stderr: "",
        stdoutTruncated: false, stderrTruncated: false, durationMs: 5,
      }),
    };

    const registry = new SandboxRegistry();
    registry.register(customProvider, { setDefault: true });
    expect(() => registry.register(customProvider)).toThrow(SandboxError);
    registry.register(customProvider, { replace: true });

    expect(await registry.execute({ command: "pytest" }, { requiredCapability: "network" }))
      .toMatchObject({ providerId: "e2b", stdout: "from e2b" });
    await expect(registry.execute({ command: "pytest" }, { requiredCapability: "wasm" }))
      .rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });

    expect(registry.unregister("e2b")).toBe(true);
    expect(registry.getDefault()).toBeUndefined();
    expect(() => registry.require("e2b")).toThrow(SandboxError);
  });
});
