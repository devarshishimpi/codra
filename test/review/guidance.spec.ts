import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAX_GUIDANCE_FILE_CHARS,
  DEFAULT_MAX_GUIDANCE_TOTAL_CHARS,
  isGuidanceInScope,
  listGuidanceCandidatePaths,
  listGuidanceDirectories,
  loadRepoGuidance,
  selectGuidanceForFile,
  selectGuidanceForFiles,
} from "../../packages/core/src/review/guidance";
import { consoleLogger, setLoggerSink } from "../../packages/core/src/logger";
import type { ReviewGitProvider } from "@codraoss/core/ports";

const BASE_PARAMS = {
  owner: "acme",
  repo: "widget",
  ref: "abc123",
};

function makeProvider(
  files: Record<string, string | Error | null>,
): {
  github: Pick<ReviewGitProvider, "getRepoFile">;
  calls: string[];
} {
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
      files: [
        "packages/core/src/a.ts",
        "packages/core/src/b.ts",
      ],
    });

    expect(result.files.map((f) => f.path)).toEqual([
      "AGENTS.md",
      "CODRA.md",
      "packages/core/CODRA.md",
      "packages/core/src/AGENTS.md",
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.budgetExceeded).toBe(false);
    expect(result.totalChars).toBe(
      "Root agents rules".length +
        "Root codra rules".length +
        "Core codra rules".length +
        "Core src agents rules".length,
    );

    // Every candidate path queried exactly once even though 2 files share the folder.
    expect(new Set(calls).size).toBe(calls.length);
    expect(github.getRepoFile).toHaveBeenCalledWith(
      "acme",
      "widget",
      "AGENTS.md",
      "abc123",
    );
  });

  it("applies root guidance to all files and subfolder guidance to folder and descendants only", async () => {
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

    expect(
      selectGuidanceForFile(loaded, "README.md").map((f) => f.path),
    ).toEqual(["AGENTS.md"]);

    expect(
      selectGuidanceForFile(loaded, "packages/package.json").map((f) => f.path),
    ).toEqual(["AGENTS.md", "packages/AGENTS.md"]);

    expect(
      selectGuidanceForFile(loaded, "packages/core/package.json").map(
        (f) => f.path,
      ),
    ).toEqual(["AGENTS.md", "packages/AGENTS.md", "packages/core/CODRA.md"]);

    expect(
      selectGuidanceForFile(loaded, "packages/core/src/review/guidance.ts").map(
        (f) => f.path,
      ),
    ).toEqual([
      "AGENTS.md",
      "packages/AGENTS.md",
      "packages/core/CODRA.md",
      "packages/core/src/AGENTS.md",
    ]);

    // Sibling prefix directory must not match `packages/core`.
    expect(isGuidanceInScope("packages/core", "packages/core-extra/index.ts")).toBe(
      false,
    );
    expect(
      selectGuidanceForFile(loaded, "packages/core-extra/index.ts").map(
        (f) => f.path,
      ),
    ).toEqual(["AGENTS.md", "packages/AGENTS.md", "packages/core-extra/AGENTS.md"]);

    // Union helper for batched multi-file units deduplicates shared parent guidance.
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

    expect(result.files.map((f) => f.path)).toEqual([
      "AGENTS.md",
      "packages/core/CODRA.md",
    ]);
    expect(result.totalChars).toBe(100);
    expect(result.budgetExceeded).toBe(true);
    expect(result.skipped).toEqual([
      {
        path: "CODRA.md",
        directory: "",
        filename: "CODRA.md",
        reason: "oversized",
        charCount: DEFAULT_MAX_GUIDANCE_FILE_CHARS + 1,
      },
      {
        path: "packages/AGENTS.md",
        directory: "packages",
        filename: "AGENTS.md",
        reason: "budget_exceeded",
        charCount: 50,
      },
      {
        path: "packages/core/AGENTS.md",
        directory: "packages/core",
        filename: "AGENTS.md",
        reason: "budget_exceeded",
        charCount: 45,
      },
    ]);
  });

  it("stops querying deeper directories once total budget is completely exhausted", async () => {
    const exactFill = "r".repeat(100);
    const { github, calls } = makeProvider({
      "AGENTS.md": exactFill,
      "packages/core/AGENTS.md": "should not be fetched",
    });

    const result = await loadRepoGuidance(
      github,
      { ...BASE_PARAMS, files: ["packages/core/index.ts"] },
      { maxTotalChars: 100 },
    );

    expect(result.files.map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect(result.budgetExceeded).toBe(true);
    expect(calls).toEqual(["AGENTS.md", "CODRA.md"]);
  });

  it("uses sensible default size limits when options are omitted", async () => {
    const atLimit = "x".repeat(DEFAULT_MAX_GUIDANCE_FILE_CHARS);
    const secondAtLimit = "y".repeat(DEFAULT_MAX_GUIDANCE_FILE_CHARS);
    const thirdTiny = "z";
    const { github } = makeProvider({
      "AGENTS.md": atLimit,
      "CODRA.md": secondAtLimit,
      "src/AGENTS.md": thirdTiny,
    });

    const result = await loadRepoGuidance(github, {
      ...BASE_PARAMS,
      files: ["src/index.ts"],
    });

    expect(result.totalChars).toBe(DEFAULT_MAX_GUIDANCE_TOTAL_CHARS);
    expect(result.files.map((f) => f.path)).toEqual(["AGENTS.md", "CODRA.md"]);
    expect(result.budgetExceeded).toBe(true);
  });

  it("handles missing, empty, binary, and unreadable files gracefully", async () => {
    const { github } = makeProvider({
      "AGENTS.md": new Error("502 Bad Gateway"),
      "CODRA.md": "   \n\t  ",
      "packages/AGENTS.md": "binary\0content",
      "packages/CODRA.md": null,
      "packages/core/AGENTS.md": "Valid core guidance",
    });

    const result = await loadRepoGuidance(github, {
      ...BASE_PARAMS,
      files: ["packages/core/index.ts"],
    });

    expect(result.files.map((f) => f.path)).toEqual([
      "packages/core/AGENTS.md",
    ]);
    expect(result.skipped).toEqual([
      {
        path: "AGENTS.md",
        directory: "",
        filename: "AGENTS.md",
        reason: "unreadable",
        error: "502 Bad Gateway",
      },
      {
        path: "CODRA.md",
        directory: "",
        filename: "CODRA.md",
        reason: "empty",
        charCount: 7,
      },
      {
        path: "packages/AGENTS.md",
        directory: "packages",
        filename: "AGENTS.md",
        reason: "unreadable",
        error: "Guidance file is binary or non-text",
      },
    ]);
    expect(warnings).toHaveLength(2);
  });

  it("returns empty guidance when getRepoFile is unsupported or file list is empty", async () => {
    const noGetRepoFile: Pick<ReviewGitProvider, "getRepoFile"> = {};
    await expect(
      loadRepoGuidance(noGetRepoFile, {
        ...BASE_PARAMS,
        files: ["src/index.ts"],
      }),
    ).resolves.toEqual({
      files: [],
      skipped: [],
      totalChars: 0,
      budgetExceeded: false,
    });

    const { github, calls } = makeProvider({});
    await expect(
      loadRepoGuidance(github, { ...BASE_PARAMS, files: [] }),
    ).resolves.toEqual({
      files: [],
      skipped: [],
      totalChars: 0,
      budgetExceeded: false,
    });
    expect(calls).toEqual([]);
  });
});
