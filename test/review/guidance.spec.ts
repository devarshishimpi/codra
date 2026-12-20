import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_GUIDANCE_FILE_CHARS,
  DEFAULT_MAX_GUIDANCE_REQUESTS,
  DEFAULT_MAX_GUIDANCE_TOTAL_CHARS,
  MAX_GUIDANCE_FETCH_CONCURRENCY,
  isGuidanceInScope,
  listGuidanceCandidatePaths,
  listGuidanceDirectories,
  loadRepoGuidance,
  normalizeRepoPath,
  selectGuidanceForFile,
  selectGuidanceForFiles,
  type GuidanceFile,
} from "../../packages/core/src/review/guidance";
import { consoleLogger, setLoggerSink } from "../../packages/core/src/logger";
import type { ReviewGitProvider } from "@codraoss/core/ports";

const BASE_PARAMS = { owner: "acme", repo: "widget", ref: "abc123" };

function makeProvider(files: Record<string, string | Error | null>) {
  const calls: string[] = [];
  const github: Pick<ReviewGitProvider, "getRepoFile"> = {
    getRepoFile: vi.fn(async (_owner, _repo, path) => {
      calls.push(path);
      const entry = files[path];
      if (entry instanceof Error) throw entry;
      return entry ?? null;
    }),
  };
  return { github, calls };
}

describe("repo guidance discovery and scoping", () => {
  const warnings: Array<{ message: string; data?: unknown }> = [];

  beforeEach(() => {
    warnings.length = 0;
    setLoggerSink({
      info: () => {},
      warn: (message, data) => warnings.push({ message, data }),
      error: () => {},
      debug: () => {},
    });
  });

  afterEach(() => {
    setLoggerSink(consoleLogger);
  });

  it("canonicalizes .. traversal paths and rejects escapes past repository root", () => {
    expect(normalizeRepoPath("packages/core/../api/index.ts")).toBe(
      "packages/api/index.ts",
    );
    expect(normalizeRepoPath("./a/b/../../c/file.ts")).toBe("c/file.ts");
    expect(normalizeRepoPath("../../etc/passwd")).toBe("");
    expect(normalizeRepoPath("packages/../../secret.txt")).toBe("");

    expect(
      listGuidanceDirectories([
        "packages/core/../api/index.ts",
        "../../etc/passwd",
        "packages/../../secret.txt",
      ]),
    ).toEqual(["", "packages", "packages/api"]);

    expect(isGuidanceInScope("packages/core", "packages/core/../api/index.ts")).toBe(false);
    expect(isGuidanceInScope("packages/api", "packages/core/../api/index.ts")).toBe(true);
    expect(isGuidanceInScope("packages/core/../api", "packages/api/index.ts")).toBe(true);
    expect(isGuidanceInScope("", "../../etc/passwd")).toBe(false);
    expect(isGuidanceInScope("../../etc", "src/a.ts")).toBe(false);
  });

  it("computes deduplicated directory hierarchy and candidate paths for changed files", () => {
    const dirs = listGuidanceDirectories([
      "README.md",
      "./packages/core/src/review/guidance.ts",
      "packages\\core\\src\\review\\phase.ts",
      "apps/worker/src/index.ts",
    ]);

    expect(dirs).toEqual([
      "",
      "apps",
      "packages",
      "apps/worker",
      "packages/core",
      "apps/worker/src",
      "packages/core/src",
      "packages/core/src/review",
    ]);

    const candidates = listGuidanceCandidatePaths(["packages/core/a.ts"]);
    expect(candidates.map((c) => c.path)).toEqual([
      "AGENTS.md",
      "CODRA.md",
      "packages/AGENTS.md",
      "packages/CODRA.md",
      "packages/core/AGENTS.md",
      "packages/core/CODRA.md",
    ]);
  });

  it("discovers AGENTS.md and CODRA.md once per unique directory with owner, repo, and ref", async () => {
    const { github, calls } = makeProvider({
      "AGENTS.md": "Root agents rules",
      "CODRA.md": "Root codra rules",
      "packages/core/CODRA.md": "Core codra rules",
      "packages/core/src/AGENTS.md": "Core src agents rules",
    });

    const result = await loadRepoGuidance(github, {
      ...BASE_PARAMS,
      files: ["packages/core/src/a.ts", "packages/core/src/b.ts"],
    });

    expect(result.files.map((f) => f.path)).toEqual([
      "AGENTS.md",
      "CODRA.md",
      "packages/core/CODRA.md",
      "packages/core/src/AGENTS.md",
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.budgetExceeded).toBe(false);
    expect(result.requestsTruncated).toBe(false);
    expect(result.totalChars).toBe(
      "Root agents rules".length +
        "Root codra rules".length +
        "Core codra rules".length +
        "Core src agents rules".length,
    );
    expect(new Set(calls).size).toBe(calls.length);
    expect(github.getRepoFile).toHaveBeenCalledWith("acme", "widget", "AGENTS.md", "abc123");
  });

  it("applies root and subfolder scoping, excludes sibling prefixes, and sorts defensively", async () => {
    const { github } = makeProvider({
      "AGENTS.md": "Root rules",
      "packages/AGENTS.md": "Workspace rules",
      "packages/core/CODRA.md": "Core rules",
      "packages/core/src/AGENTS.md": "Core src rules",
      "packages/core-extra/AGENTS.md": "Sibling prefix rules",
      "apps/worker/CODRA.md": "Worker rules",
    });

    const loaded = await loadRepoGuidance(github, {
      ...BASE_PARAMS,
      files: [
        "README.md",
        "packages/package.json",
        "packages/core/package.json",
        "packages/core/src/review/guidance.ts",
        "packages/core-extra/index.ts",
        "apps/worker/src/index.ts",
      ],
    });

    expect(selectGuidanceForFile(loaded, "README.md").map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect(selectGuidanceForFile(loaded, "packages/package.json").map((f) => f.path)).toEqual([
      "AGENTS.md",
      "packages/AGENTS.md",
    ]);
    expect(selectGuidanceForFile(loaded, "packages/core/package.json").map((f) => f.path)).toEqual([
      "AGENTS.md",
      "packages/AGENTS.md",
      "packages/core/CODRA.md",
    ]);
    expect(
      selectGuidanceForFile(loaded, "packages/core/src/review/guidance.ts").map((f) => f.path),
    ).toEqual([
      "AGENTS.md",
      "packages/AGENTS.md",
      "packages/core/CODRA.md",
      "packages/core/src/AGENTS.md",
    ]);
    expect(isGuidanceInScope("packages/core", "packages/core-extra/index.ts")).toBe(false);
    expect(
      selectGuidanceForFiles(loaded, [
        "packages/core/src/review/guidance.ts",
        "apps/worker/src/index.ts",
      ]).map((f) => f.path),
    ).toEqual([
      "AGENTS.md",
      "packages/AGENTS.md",
      "apps/worker/CODRA.md",
      "packages/core/CODRA.md",
      "packages/core/src/AGENTS.md",
    ]);

    const unordered: GuidanceFile[] = [
      { path: "packages/core/CODRA.md", directory: "packages/core", depth: 2, filename: "CODRA.md", content: "c", charCount: 1 },
      { path: "CODRA.md", directory: "", depth: 0, filename: "CODRA.md", content: "b", charCount: 1 },
      { path: "AGENTS.md", directory: "", depth: 0, filename: "AGENTS.md", content: "a", charCount: 1 },
    ];
    expect(selectGuidanceForFile(unordered, "packages/core/a.ts").map((f) => f.path)).toEqual([
      "AGENTS.md",
      "CODRA.md",
      "packages/core/CODRA.md",
    ]);
    expect(selectGuidanceForFiles(unordered, ["packages/core/a.ts"]).map((f) => f.path)).toEqual([
      "AGENTS.md",
      "CODRA.md",
      "packages/core/CODRA.md",
    ]);
  });

  it("enforces per-file and total guidance size limits without failing", async () => {
    const oversized = "x".repeat(DEFAULT_MAX_GUIDANCE_FILE_CHARS + 1);
    const { github } = makeProvider({
      "AGENTS.md": "a".repeat(60),
      "CODRA.md": oversized,
      "packages/AGENTS.md": "b".repeat(50),
      "packages/core/AGENTS.md": "c".repeat(45),
      "packages/core/CODRA.md": "d".repeat(40),
    });

    const result = await loadRepoGuidance(
      github,
      { ...BASE_PARAMS, files: ["packages/core/index.ts"] },
      { maxTotalChars: 100 },
    );

    expect(result.files.map((f) => f.path)).toEqual(["AGENTS.md", "packages/core/CODRA.md"]);
    expect(result.totalChars).toBe(100);
    expect(result.budgetExceeded).toBe(true);
    expect(result.skipped).toEqual([
      { path: "CODRA.md", directory: "", filename: "CODRA.md", reason: "oversized", charCount: DEFAULT_MAX_GUIDANCE_FILE_CHARS + 1 },
      { path: "packages/AGENTS.md", directory: "packages", filename: "AGENTS.md", reason: "budget_exceeded", charCount: 50 },
      { path: "packages/core/AGENTS.md", directory: "packages/core", filename: "AGENTS.md", reason: "budget_exceeded", charCount: 45 },
    ]);
  });

  it("stops querying deeper directories when budget is full and keeps budgetExceeded false if no file was skipped", async () => {
    const { github, calls } = makeProvider({
      "AGENTS.md": "r".repeat(100),
      "packages/core/AGENTS.md": "should not be fetched",
    });

    const result = await loadRepoGuidance(
      github,
      { ...BASE_PARAMS, files: ["packages/core/index.ts"] },
      { maxTotalChars: 100 },
    );

    expect(result.files.map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect(result.totalChars).toBe(100);
    expect(result.budgetExceeded).toBe(false);
    expect(calls).toEqual(["AGENTS.md", "CODRA.md"]);
  });

  it("normalizes NaN, non-finite, negative, and zero limits safely", async () => {
    const huge = "x".repeat(DEFAULT_MAX_GUIDANCE_FILE_CHARS + 5);
    const { github, calls } = makeProvider({
      "AGENTS.md": huge,
      "CODRA.md": "ok",
    });

    // NaN / Infinity fall back to defaults instead of disabling caps.
    const fallbackResult = await loadRepoGuidance(
      github,
      { ...BASE_PARAMS, files: ["src/a.ts"] },
      { maxFileChars: Number.NaN, maxTotalChars: Number.POSITIVE_INFINITY, maxRequests: Number.NaN },
    );
    expect(fallbackResult.files.map((f) => f.path)).toEqual(["CODRA.md"]);
    expect(fallbackResult.skipped.map((s) => s.reason)).toEqual(["oversized"]);

    // Negative maxFileChars clamps to 0 (rejects non-empty files as oversized).
    const negFile = await loadRepoGuidance(
      github,
      { ...BASE_PARAMS, files: ["a.ts"] },
      { maxFileChars: -5 },
    );
    expect(negFile.files).toEqual([]);
    expect(negFile.skipped.find((s) => s.path === "CODRA.md")?.reason).toBe("oversized");

    // Zero or negative maxTotalChars / maxRequests makes zero remote calls.
    calls.length = 0;
    const zeroBudget = await loadRepoGuidance(
      github,
      { ...BASE_PARAMS, files: ["src/a.ts"] },
      { maxTotalChars: -1 },
    );
    const zeroReqs = await loadRepoGuidance(
      github,
      { ...BASE_PARAMS, files: ["src/a.ts"] },
      { maxRequests: 0 },
    );
    expect(calls).toEqual([]);
    expect(zeroBudget).toEqual({
      files: [],
      skipped: [],
      totalChars: 0,
      budgetExceeded: false,
      requestsTruncated: false,
    });
    expect(zeroReqs.requestsTruncated).toBe(true);
  });

  it("caps candidate requests with maxRequests, bounds concurrency, and handles partial depth failures", async () => {
    const manyFiles = Array.from({ length: 12 }, (_, i) => `pkg-${String(i).padStart(2, "0")}/file.ts`);
    const result = await loadRepoGuidance(makeProvider({ "AGENTS.md": "root" }).github, {
      ...BASE_PARAMS,
      files: manyFiles,
    });
    expect(result.requestsTruncated).toBe(true);
    expect(result.files.map((f) => f.path)).toEqual(["AGENTS.md"]);

    // Verify bounded concurrency (MAX_GUIDANCE_FETCH_CONCURRENCY) and partial rejection at same depth.
    let active = 0;
    let maxObserved = 0;
    const partialGithub: Pick<ReviewGitProvider, "getRepoFile"> = {
      getRepoFile: vi.fn(async (_owner, _repo, path) => {
        active++;
        maxObserved = Math.max(maxObserved, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        if (path === "d0/AGENTS.md") throw new Error("timeout");
        if (path === "d0/CODRA.md") return "survived partial failure";
        return null;
      }),
    };

    const depthFiles = Array.from({ length: 5 }, (_, i) => `d${i}/file.ts`);
    const partialResult = await loadRepoGuidance(
      partialGithub,
      { ...BASE_PARAMS, files: depthFiles },
      { maxRequests: DEFAULT_MAX_GUIDANCE_REQUESTS },
    );

    expect(maxObserved).toBeLessThanOrEqual(MAX_GUIDANCE_FETCH_CONCURRENCY);
    expect(maxObserved).toBeGreaterThan(1);
    expect(partialResult.files.map((f) => f.path)).toEqual(["d0/CODRA.md"]);
    expect(partialResult.skipped).toEqual([
      { path: "d0/AGENTS.md", directory: "d0", filename: "AGENTS.md", reason: "unreadable", error: "timeout" },
    ]);
  });

  it("uses sensible default total budget and handles missing, empty, binary, and unreadable files", async () => {
    const budgetTest = await loadRepoGuidance(
      makeProvider({
        "AGENTS.md": "a".repeat(DEFAULT_MAX_GUIDANCE_FILE_CHARS),
        "CODRA.md": "b".repeat(DEFAULT_MAX_GUIDANCE_FILE_CHARS - 1),
        "src/AGENTS.md": "exceeds by 9",
      }).github,
      { ...BASE_PARAMS, files: ["src/index.ts"] },
    );
    expect(budgetTest.totalChars).toBe(DEFAULT_MAX_GUIDANCE_TOTAL_CHARS - 1);
    expect(budgetTest.budgetExceeded).toBe(true);
    expect(budgetTest.skipped.map((s) => s.reason)).toEqual(["budget_exceeded"]);

    warnings.length = 0;
    const { github } = makeProvider({
      "AGENTS.md": new Error("502 Bad Gateway"),
      "CODRA.md": "   \n\t  ",
      "packages/AGENTS.md": "binary\0content",
      "packages/CODRA.md": null,
      "packages/core/AGENTS.md": "Valid core guidance",
    });
    const resilient = await loadRepoGuidance(github, {
      ...BASE_PARAMS,
      files: ["packages/core/index.ts"],
    });
    expect(resilient.files.map((f) => f.path)).toEqual(["packages/core/AGENTS.md"]);
    expect(resilient.skipped).toHaveLength(3);
    expect(warnings).toHaveLength(2);
  });

  it("returns empty guidance when getRepoFile is unsupported or file list is empty", async () => {
    await expect(
      loadRepoGuidance({}, { ...BASE_PARAMS, files: ["src/index.ts"] }),
    ).resolves.toEqual({
      files: [],
      skipped: [],
      totalChars: 0,
      budgetExceeded: false,
      requestsTruncated: false,
    });

    const { github, calls } = makeProvider({});
    await expect(
      loadRepoGuidance(github, { ...BASE_PARAMS, files: [] }),
    ).resolves.toEqual({
      files: [],
      skipped: [],
      totalChars: 0,
      budgetExceeded: false,
      requestsTruncated: false,
    });
    expect(calls).toEqual([]);
  });
});
