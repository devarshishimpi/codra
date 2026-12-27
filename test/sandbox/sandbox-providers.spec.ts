import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  GITHUB_ACTIONS_PROVIDER_ID, GitHubActionsSandboxProvider, MAX_COMMAND_LENGTH, MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS, SandboxError, WASM_PROVIDER_ID, WasmSandboxProvider,
  boundExecutionResult, createDefaultSandboxRegistry, isSensitiveEnvKey, scrubSecrets,
  truncateUtf8Bytes, validateExecutionRequest, validateGitRef, validateWorkflowFileName,
} from "../../packages/core/src/sandbox";
import type { GitHubActionsClient, SandboxProvider } from "../../packages/core/src/sandbox";

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const uleb = (n: number): number[] => {
  const out: number[] = [];
  let v = n;
  do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v);
  return out;
};
const encStr = (s: string) => { const b = new TextEncoder().encode(s); return [...uleb(b.byteLength), ...b]; };
const sec = (id: number, p: number[]) => [id, ...uleb(p.length), ...p];
const wasm = (...sections: number[][]) => new Uint8Array([...WASM_MAGIC, ...sections.flat()]);

const buildAddWasm = () =>
  wasm(sec(1, [1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]), sec(3, [1, 0]), sec(7, [1, ...encStr("add"), 0, 0]), sec(10, [1, 7, 0, 0x20, 0, 0x20, 1, 0x6a, 0x0b]));
const buildI64Wasm = () =>
  wasm(sec(1, [1, 0x60, 0, 1, 0x7e]), sec(3, [1, 0]), sec(7, [1, ...encStr("big"), 0, 0]), sec(10, [1, 4, 0, 0x42, 0x2a, 0x0b]));
const buildImportWasm = (mod = "env", field = "hostFn") =>
  wasm(sec(1, [1, 0x60, 1, 0x7f, 1, 0x7f]), sec(2, [1, ...encStr(mod), ...encStr(field), 0, 0]), sec(3, [1, 0]), sec(7, [1, ...encStr("callHost"), 0, 1]), sec(10, [1, 6, 0, 0x20, 0, 0x10, 0, 0x0b]));
const buildTrapWasm = () =>
  wasm(sec(1, [1, 0x60, 0, 0]), sec(3, [1, 0]), sec(7, [1, ...encStr("boom"), 0, 0]), sec(10, [1, 3, 0, 0x00, 0x0b]));
const buildMemWasm = (flags: number, minPages: number, maxPages?: number) =>
  wasm(sec(1, [1, 0x60, 0, 0]), sec(3, [1, 0]), sec(5, [1, flags, ...uleb(minPages), ...(maxPages !== undefined ? uleb(maxPages) : [])]), sec(7, [2, ...encStr("noop"), 0, 0, ...encStr("mem"), 2, 0]), sec(10, [1, 2, 0, 0x0b]));
const buildImportedMemGrowWasm = () =>
  wasm(sec(1, [1, 0x60, 0, 1, 0x7f]), sec(2, [1, ...encStr("env"), ...encStr("mem"), 2, 0, 1]), sec(3, [1, 0]), sec(7, [1, ...encStr("growMem"), 0, 0]), sec(10, [1, 6, 0, 0x41, 2, 0x40, 0, 0x0b]));

function mockGhClient(overrides: Partial<GitHubActionsClient> = {}): GitHubActionsClient {
  return {
    dispatchWorkflow: vi.fn().mockResolvedValue({ runId: 101, htmlUrl: "https://github.com/acme/demo/actions/runs/101" }),
    getWorkflowRun: vi.fn().mockResolvedValue({ id: 101, status: "completed", conclusion: "success", htmlUrl: "https://github.com/acme/demo/actions/runs/101" }),
    cancelWorkflowRun: vi.fn().mockResolvedValue(undefined),
    getRunLogs: vi.fn().mockResolvedValue({ stdout: "all tests passed\n", stderr: "" }),
    ...overrides,
  };
}

describe("sandbox validation, scrubbing & exports", () => {
  it("exports ./sandbox cleanly in packages/core/package.json", () => {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../packages/core/package.json"), "utf8"));
    expect(pkg.exports["./sandbox"]).toBe("./src/sandbox/index.ts");
    expect(pkg.publishConfig.exports["./sandbox"]).toEqual({
      types: "./dist/sandbox/index.d.ts",
      import: "./dist/sandbox/index.js",
    });
  });

  it("validates requests, uses null-prototype maps, and rejects prototype keys", () => {
    const args = ["test"];
    const validated = validateExecutionRequest({
      id: "req-1", command: "npm", args, env: { CI: "true", PWD: "/app" },
      cwd: "packages/core", stdin: "hello\nworld", limits: { timeoutMs: 5_000, maxStdoutBytes: 1_024 },
      metadata: { repo: "demo" },
    });
    args.push("mutated");
    expect(Object.getPrototypeOf(validated.env)).toBeNull();
    expect(Object.getPrototypeOf(validated.metadata)).toBeNull();
    expect(validated.args).toEqual(["test"]);
    expect(validated.env.PWD).toBe("/app");

    const protoEnv = Object.create(null) as Record<string, string>;
    Object.defineProperty(protoEnv, "__proto__", { value: "x", enumerable: true });
    expect(() => validateExecutionRequest({ command: "npm", env: protoEnv })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "npm", env: new Map() as unknown as Record<string, string> })).toThrow(SandboxError);
    for (const command of ["", "   ", "ls\0-la", "ls\nwhoami", "a".repeat(MAX_COMMAND_LENGTH + 1)]) {
      expect(() => validateExecutionRequest({ command })).toThrow(SandboxError);
    }
    expect(() => validateExecutionRequest({ command: "echo", args: ["ok", "bad\0arg"] })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", cwd: "../secrets" })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", cwd: "/etc" })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", limits: { timeoutMs: 10 } })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", limits: { timeoutMs: MAX_TIMEOUT_MS + 1 } })).toThrow(SandboxError);
    expect(() => validateExecutionRequest({ command: "echo", limits: { maxStdoutBytes: MAX_OUTPUT_BYTES + 1 } })).toThrow(SandboxError);
  });

  it("blocks sensitive, camelCase, and hijack env vars while allowing POSIX PWD", () => {
    for (const key of ["GITHUB_TOKEN", "githubToken", "apiKey", "AWS_SECRET_ACCESS_KEY", "DB_PWD", "DATABASE_URL", "LD_PRELOAD", "NODE_OPTIONS", "PATH", "HOME", "BASH_ENV", "GIT_SSH_COMMAND"]) {
      expect(isSensitiveEnvKey(key), key).toBe(true);
      expect(() => validateExecutionRequest({ command: "npm", env: { [key]: "val" } })).toThrow(SandboxError);
    }
    expect(isSensitiveEnvKey("PWD")).toBe(false);
    expect(isSensitiveEnvKey("CI")).toBe(false);
    expect(validateExecutionRequest({ command: "npm", env: { API_TOKEN: "ok" }, allowSensitiveEnv: true }).env.API_TOKEN).toBe("ok");
  });

  it("scrubs tokens, API keys, URL creds, unclosed PEMs, and SandboxError causes", () => {
    const fakeGh = `ghp_${"A".repeat(28)}`;
    const fakeAsia = `ASIA${"B".repeat(16)}`;
    const fakeSk = `sk-ant-${"C".repeat(20)}`;
    const fakeGoogle = `AIza${"D".repeat(24)}`;
    const fakeSlack = `xoxb-${"E".repeat(16)}`;
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123";
    const unclosedPem = `prefix -----BEGIN RSA PRIVATE KEY-----\nMIIE${"x".repeat(64)}`;

    const scrubbed = scrubSecrets(`https://admin:s3cr3t@host ${fakeGh} ${fakeAsia} ${fakeSk} ${fakeGoogle} ${fakeSlack} ${fakeJwt}`);
    for (const s of ["s3cr3t", fakeGh, fakeAsia, fakeSk, fakeGoogle, fakeSlack, fakeJwt]) {
      expect(scrubbed).not.toContain(s);
    }
    expect(scrubSecrets(unclosedPem)).toBe("prefix [REDACTED_PRIVATE_KEY]");

    const err = new SandboxError("EXECUTION_FAILED", `boom ${fakeGh}`, { cause: new Error(`inner ${fakeAsia}`) });
    expect(err.message).not.toContain(fakeGh);
    expect(JSON.stringify(err.cause)).not.toContain(fakeAsia);

    const truncated = truncateUtf8Bytes("hello 🚀 world", 8);
    expect(truncated).toMatchObject({ truncated: true, value: "hello " });
    const bounded = boundExecutionResult(
      {
        providerId: "t", status: "succeeded", exitCode: 0, stdout: `${"x".repeat(20)} ${fakeGh}`,
        stderr: "e".repeat(50), stdoutTruncated: false, stderrTruncated: false, durationMs: 1, error: `err ${fakeGh}`,
      },
      { maxStdoutBytes: 12, maxStderrBytes: 10 },
    );
    expect(bounded).toMatchObject({ stdout: "x".repeat(12), stdoutTruncated: true, stderr: "e".repeat(10), stderrTruncated: true });
    expect(bounded.error).not.toContain(fakeGh);
  });
});

describe("GitHubActionsSandboxProvider", () => {
  it("validates constructor config, workflow filenames, and tightened git refs", () => {
    expect(() => new GitHubActionsSandboxProvider({ owner: "acme", repo: "demo", maxPollAttempts: 0 })).toThrow(SandboxError);
    expect(() => new GitHubActionsSandboxProvider({ owner: "acme", repo: "demo", defaultTimeoutMs: 10 })).toThrow(SandboxError);
    expect(validateWorkflowFileName("codra-sandbox.yml")).toBe("codra-sandbox.yml");
    for (const bad of ["../evil.yml", "dir/ci.yml", "script.sh"]) expect(() => validateWorkflowFileName(bad)).toThrow(SandboxError);
    expect(validateGitRef("refs/heads/feat/test")).toBe("refs/heads/feat/test");
    for (const bad of ["", "@", "-bad", "refs/.hidden", "a.lock/b", "main..dev", "bad ref"]) {
      expect(() => validateGitRef(bad), bad).toThrow(SandboxError);
    }
  });

  it("dispatches, polls, bounds logs, ignores metadata overrides, and fails skipped/neutral", async () => {
    const getWorkflowRun = vi.fn()
      .mockResolvedValueOnce({ id: 42, status: "queued", conclusion: null })
      .mockResolvedValueOnce({ id: 42, status: "completed", conclusion: "success", htmlUrl: "https://github.com/acme/demo/actions/runs/42" });
    const getRunLogs = vi.fn().mockResolvedValue({ stdout: "0123456789abcdef", stderr: "" });
    const client = mockGhClient({ dispatchWorkflow: vi.fn().mockResolvedValue({ runId: 42 }), getWorkflowRun, getRunLogs });
    const provider = new GitHubActionsSandboxProvider({ client, owner: "acme", repo: "demo", pollIntervalMs: 0, sleep: vi.fn().mockResolvedValue(undefined) });

    const res = await provider.execute({
      id: "c1", command: "npm", args: ["test"], limits: { maxStdoutBytes: 10 },
      metadata: { owner: "evil", repo: "pwn", workflowFile: "steal.yml", ref: "attacker" },
    });
    expect(client.dispatchWorkflow).toHaveBeenCalledWith(expect.objectContaining({ owner: "acme", repo: "demo", workflowId: "codra-sandbox.yml", ref: "main" }));
    expect(getRunLogs).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: expect.any(Number) }));
    expect(res).toMatchObject({ status: "succeeded", exitCode: 0, stdout: "0123456789", stdoutTruncated: true });

    const skipped = new GitHubActionsSandboxProvider({
      client: mockGhClient({ getWorkflowRun: vi.fn().mockResolvedValue({ id: 101, status: "completed", conclusion: "skipped" }) }),
      owner: "acme", repo: "demo", pollIntervalMs: 0, sleep: vi.fn().mockResolvedValue(undefined),
    });
    expect(await skipped.execute({ command: "npm" })).toMatchObject({ status: "failed", exitCode: 1 });
  });

  it("handles hung getWorkflowRun timeout, transient poll errors, log warnings, and dispatch scrubbing", async () => {
    const cancelWorkflowRun = vi.fn().mockResolvedValue(undefined);
    const hung = new GitHubActionsSandboxProvider({
      client: mockGhClient({ getWorkflowRun: vi.fn(() => new Promise(() => {})), cancelWorkflowRun }),
      owner: "acme", repo: "demo", pollIntervalMs: 0,
    });
    expect(await hung.execute({ command: "sleep", limits: { timeoutMs: 100 } })).toMatchObject({ status: "timed_out" });
    expect(cancelWorkflowRun).toHaveBeenCalledTimes(1);

    const pollErr = new GitHubActionsSandboxProvider({
      client: mockGhClient({ getWorkflowRun: vi.fn().mockRejectedValue(new Error("502 Bad Gateway")), cancelWorkflowRun }),
      owner: "acme", repo: "demo", pollIntervalMs: 0,
    });
    await expect(pollErr.execute({ command: "npm" })).rejects.toMatchObject({ code: "EXECUTION_FAILED", retryable: true });
    expect(cancelWorkflowRun).toHaveBeenCalledTimes(2);

    const logFail = new GitHubActionsSandboxProvider({
      client: mockGhClient({ getRunLogs: vi.fn().mockRejectedValue(new Error("log down")) }),
      owner: "acme", repo: "demo", pollIntervalMs: 0,
    });
    expect((await logFail.execute({ command: "npm" })).stderr).toContain("failed to fetch workflow run logs");

    const leaked = `ghp_${"Z".repeat(28)}`;
    const dispatchFail = new GitHubActionsSandboxProvider({
      client: mockGhClient({ dispatchWorkflow: vi.fn().mockRejectedValue(new Error(`401 ${leaked}`)) }),
      owner: "acme", repo: "demo",
    });
    try { await dispatchFail.execute({ command: "npm" }); expect.unreachable(); } catch (err) {
      expect((err as SandboxError).code).toBe("DISPATCH_FAILED");
      expect((err as SandboxError).message).not.toContain(leaked);
    }
  });
});

describe("WasmSandboxProvider", () => {
  it("executes raw bytes, precompiled WebAssembly.Module, and bigint outputs", async () => {
    const provider = new WasmSandboxProvider();
    expect(await provider.execute({ command: "add", wasm: { module: buildAddWasm(), args: [19, 23] } }))
      .toMatchObject({ providerId: WASM_PROVIDER_ID, status: "succeeded", output: 42, stdout: "42" });

    const precompiled = await WebAssembly.compile(buildAddWasm());
    expect(await provider.execute({ command: "add", wasm: { module: precompiled, args: [5, 7] } }))
      .toMatchObject({ status: "succeeded", output: 12 });

    expect(await provider.execute({ command: "big", wasm: { module: buildI64Wasm() } }))
      .toMatchObject({ status: "succeeded", output: "42", stdout: "42" });
  });

  it("maps embedder disallowed codegen CompileError to UNSUPPORTED_CAPABILITY", async () => {
    const spy = vi.spyOn(WebAssembly, "compile").mockRejectedValueOnce(new WebAssembly.CompileError("Wasm code generation disallowed by embedder"));
    try {
      await expect(new WasmSandboxProvider().execute({ command: "add", wasm: { module: buildAddWasm() } }))
        .rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    } finally {
      spy.mockRestore();
    }
  });

  it("denies imports, prototype keys, and null namespaces safely", async () => {
    const provider = new WasmSandboxProvider();
    const mod = buildImportWasm("env", "hostFn");
    await expect(provider.execute({ command: "callHost", wasm: { module: mod, args: [5] } })).rejects.toMatchObject({ code: "IMPORT_REJECTED" });
    await expect(provider.execute({ command: "callHost", wasm: { module: buildImportWasm("constructor", "keys"), args: [5] } })).rejects.toMatchObject({ code: "IMPORT_REJECTED" });
    await expect(provider.execute({ command: "callHost", wasm: { module: mod, imports: { env: null as unknown as WebAssembly.ModuleImports } } })).rejects.toMatchObject({ code: "IMPORT_REJECTED" });

    const allow = new WasmSandboxProvider({ allowedImports: { env: { hostFn: (x: number) => x * 3 } } });
    expect(await allow.execute({ command: "callHost", wasm: { module: mod, args: [7] } })).toMatchObject({ status: "succeeded", output: 21 });
  });

  it("enforces module size, header, shared/max memory, and post-call imported memory checks", async () => {
    await expect(new WasmSandboxProvider({ maxModuleBytes: 16 }).execute({ command: "add", wasm: { module: buildAddWasm() } }))
      .rejects.toMatchObject({ code: "MODULE_TOO_LARGE" });
    const provider = new WasmSandboxProvider({ maxMemoryBytes: 65_536 });
    await expect(provider.execute({ command: "add", wasm: { module: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) } }))
      .rejects.toMatchObject({ code: "MODULE_INVALID" });
    await expect(provider.execute({ command: "noop", wasm: { module: buildMemWasm(0x00, 4) } }))
      .rejects.toMatchObject({ code: "MEMORY_LIMIT_EXCEEDED" });
    await expect(provider.execute({ command: "noop", wasm: { module: buildMemWasm(0x01, 1, 4) } }))
      .rejects.toMatchObject({ code: "MEMORY_LIMIT_EXCEEDED" });
    await expect(provider.execute({ command: "noop", wasm: { module: buildMemWasm(0x03, 1, 1) } }))
      .rejects.toMatchObject({ code: "MEMORY_LIMIT_EXCEEDED" });

    const sharedMem = new WebAssembly.Memory({ initial: 1 });
    const growProvider = new WasmSandboxProvider({ maxMemoryBytes: 65_536 * 2, allowedImports: { env: { mem: sharedMem } } });
    await expect(growProvider.execute({ command: "growMem", wasm: { module: buildImportedMemGrowWasm() } }))
      .rejects.toMatchObject({ code: "MEMORY_LIMIT_EXCEEDED" });
  });

  it("handles traps and pre-aborted signals", async () => {
    const provider = new WasmSandboxProvider();
    expect(await provider.execute({ command: "boom", wasm: { module: buildTrapWasm() } })).toMatchObject({ status: "failed", exitCode: 1 });
    const controller = new AbortController();
    controller.abort();
    expect((await provider.execute({ command: "add", signal: controller.signal, wasm: { module: buildAddWasm() } })).status).toBe("cancelled");
  });
});

describe("SandboxRegistry", () => {
  it("validates registered providers, scrubs uncaught errors, and supports default/custom selection", async () => {
    const registry = createDefaultSandboxRegistry({
      githubActions: { client: mockGhClient(), owner: "acme", repo: "demo", pollIntervalMs: 0, sleep: vi.fn().mockResolvedValue(undefined) },
    });
    expect(registry.getDefaultId()).toBe(GITHUB_ACTIONS_PROVIDER_ID);
    expect(registry.findByCapability("wasm").map((p) => p.id)).toEqual([WASM_PROVIDER_ID]);
    expect(() => registry.register({ id: "bad", name: "bad" } as SandboxProvider)).toThrow(SandboxError);

    const leaked = `ghp_${"Q".repeat(28)}`;
    const broken: SandboxProvider = {
      id: "broken", name: "Broken", capabilities: ["custom"], isAvailable: () => true,
      execute: vi.fn().mockRejectedValue(new Error(`crash ${leaked}`)),
    };
    registry.register(broken);
    try { await registry.execute({ command: "x" }, { providerId: "broken" }); expect.unreachable(); } catch (err) {
      expect(err).toBeInstanceOf(SandboxError);
      expect((err as SandboxError).message).not.toContain(leaked);
    }
  });
});
