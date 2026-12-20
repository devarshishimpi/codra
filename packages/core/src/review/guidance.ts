import { logger } from "../logger";
import type { ReviewGitProvider } from "../ports";

export const GUIDANCE_FILENAMES = ["AGENTS.md", "CODRA.md"] as const;
export type GuidanceFilename = (typeof GUIDANCE_FILENAMES)[number];

export const DEFAULT_MAX_GUIDANCE_FILE_CHARS = 8_000;
export const DEFAULT_MAX_GUIDANCE_TOTAL_CHARS = 16_000;
const MAX_GUIDANCE_FETCH_CONCURRENCY = 6;

export interface GuidanceCandidate {
  path: string;
  directory: string;
  depth: number;
  filename: GuidanceFilename;
}

export interface GuidanceFile {
  /** Repo-relative path, e.g. "AGENTS.md" or "packages/core/CODRA.md". */
  path: string;
  /** Repo-relative directory scope; "" denotes the repository root. */
  directory: string;
  /** Directory depth: 0 for repository root, 1 for top-level folders, etc. */
  depth: number;
  /** Matched guidance filename. */
  filename: GuidanceFilename;
  /** Loaded guidance file contents. */
  content: string;
  /** Character count of `content`. */
  charCount: number;
}

export type SkippedGuidanceReason =
  | "empty"
  | "oversized"
  | "budget_exceeded"
  | "unreadable";

export interface SkippedGuidanceFile {
  path: string;
  directory: string;
  filename: GuidanceFilename;
  reason: SkippedGuidanceReason;
  charCount?: number;
  error?: string;
}

export interface RepoGuidance {
  /** Loaded guidance files, ordered from repository root down to specific subfolders. */
  files: GuidanceFile[];
  /** Discovered or attempted guidance files that were not loaded. */
  skipped: SkippedGuidanceFile[];
  /** Total characters across all loaded guidance files. */
  totalChars: number;
  /** True when the total guidance character limit prevented loading additional files. */
  budgetExceeded: boolean;
}

export interface LoadRepoGuidanceParams {
  owner: string;
  repo: string;
  ref?: string;
  files: ReadonlyArray<string | { path: string }>;
}

export interface LoadRepoGuidanceOptions {
  maxFileChars?: number;
  maxTotalChars?: number;
}

function extractPathInput(entry: string | { path: string }): string {
  return typeof entry === "string" ? entry : entry.path;
}

export function normalizeRepoPath(rawPath: string): string {
  const segments = rawPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  return segments.join("/");
}

function directoryOfPath(filePath: string): string {
  const normalized = normalizeRepoPath(filePath);
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash === -1 ? "" : normalized.slice(0, lastSlash);
}

function directoryDepth(directory: string): number {
  return directory === "" ? 0 : directory.split("/").length;
}

/**
 * Lists all unique directories (from repository root down to each changed file's folder)
 * that may contain guidance files, ordered shallowest-first and lexicographically within a depth.
 */
export function listGuidanceDirectories(
  files: ReadonlyArray<string | { path: string }>,
): string[] {
  const dirs = new Set<string>();

  for (const entry of files) {
    const normalized = normalizeRepoPath(extractPathInput(entry));
    if (!normalized) continue;

    dirs.add("");
    const dir = directoryOfPath(normalized);
    if (!dir) continue;

    const parts = dir.split("/");
    for (let i = 1; i <= parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }

  return Array.from(dirs).sort((a, b) => {
    const depthDiff = directoryDepth(a) - directoryDepth(b);
    return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
  });
}

/**
 * Lists all candidate `AGENTS.md` and `CODRA.md` paths for the changed files' directory hierarchy.
 */
export function listGuidanceCandidatePaths(
  files: ReadonlyArray<string | { path: string }>,
): GuidanceCandidate[] {
  const candidates: GuidanceCandidate[] = [];
  for (const directory of listGuidanceDirectories(files)) {
    const depth = directoryDepth(directory);
    for (const filename of GUIDANCE_FILENAMES) {
      candidates.push({
        path: directory ? `${directory}/${filename}` : filename,
        directory,
        depth,
        filename,
      });
    }
  }
  return candidates;
}

/**
 * Returns true when guidance placed in `guidanceDirectory` applies to `filePath`.
 * Root guidance (`""`) applies to all files; subfolder guidance applies to files in
 * that folder and any nested descendant folders.
 */
export function isGuidanceInScope(
  guidanceDirectory: string,
  filePath: string,
): boolean {
  const normalizedFile = normalizeRepoPath(filePath);
  if (!normalizedFile) return false;

  const normalizedDir = normalizeRepoPath(guidanceDirectory);
  if (!normalizedDir) return true;

  const fileDir = directoryOfPath(normalizedFile);
  return (
    fileDir === normalizedDir || fileDir.startsWith(`${normalizedDir}/`)
  );
}

function unwrapGuidanceFiles(
  guidance: RepoGuidance | readonly GuidanceFile[],
): readonly GuidanceFile[] {
  return "files" in guidance ? guidance.files : guidance;
}

/**
 * Selects all loaded guidance files that apply to `filePath`, preserving root-to-specific order.
 */
export function selectGuidanceForFile(
  guidance: RepoGuidance | readonly GuidanceFile[],
  filePath: string,
): GuidanceFile[] {
  return unwrapGuidanceFiles(guidance).filter((entry) =>
    isGuidanceInScope(entry.directory, filePath),
  );
}

/**
 * Selects the deduplicated union of loaded guidance files applicable to any file in `filePaths`,
 * preserving root-to-specific order.
 */
export function selectGuidanceForFiles(
  guidance: RepoGuidance | readonly GuidanceFile[],
  filePaths: ReadonlyArray<string | { path: string }>,
): GuidanceFile[] {
  const targets = filePaths.map(extractPathInput);
  return unwrapGuidanceFiles(guidance).filter((entry) =>
    targets.some((target) => isGuidanceInScope(entry.directory, target)),
  );
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await fn(items[current]);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

type CandidateFetchResult =
  | { candidate: GuidanceCandidate; ok: true; content: string | null | undefined }
  | { candidate: GuidanceCandidate; ok: false; error: string };

async function fetchCandidate(
  getRepoFile: NonNullable<ReviewGitProvider["getRepoFile"]>,
  owner: string,
  repo: string,
  ref: string | undefined,
  candidate: GuidanceCandidate,
): Promise<CandidateFetchResult> {
  try {
    const content = await getRepoFile(owner, repo, candidate.path, ref);
    return { candidate, ok: true, content };
  } catch (error) {
    return {
      candidate,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Discovers and loads `AGENTS.md` and `CODRA.md` files across the changed files'
 * directory hierarchy while enforcing per-file and total character limits.
 * Missing, oversized, empty, or unreadable files never fail the review.
 */
export async function loadRepoGuidance(
  github: Pick<ReviewGitProvider, "getRepoFile">,
  params: LoadRepoGuidanceParams,
  options?: LoadRepoGuidanceOptions,
): Promise<RepoGuidance> {
  const emptyResult: RepoGuidance = {
    files: [],
    skipped: [],
    totalChars: 0,
    budgetExceeded: false,
  };

  if (!github.getRepoFile) return emptyResult;

  const candidates = listGuidanceCandidatePaths(params.files);
  if (candidates.length === 0) return emptyResult;

  const maxFileChars = Math.max(
    0,
    options?.maxFileChars ?? DEFAULT_MAX_GUIDANCE_FILE_CHARS,
  );
  const maxTotalChars = Math.max(
    0,
    options?.maxTotalChars ?? DEFAULT_MAX_GUIDANCE_TOTAL_CHARS,
  );

  if (maxTotalChars === 0) {
    return { ...emptyResult, budgetExceeded: true };
  }

  const byDepth = new Map<number, GuidanceCandidate[]>();
  for (const candidate of candidates) {
    const bucket = byDepth.get(candidate.depth);
    if (bucket) {
      bucket.push(candidate);
    } else {
      byDepth.set(candidate.depth, [candidate]);
    }
  }

  const loaded: GuidanceFile[] = [];
  const skipped: SkippedGuidanceFile[] = [];
  let totalChars = 0;
  let budgetExceeded = false;

  const depths = Array.from(byDepth.keys()).sort((a, b) => a - b);

  for (const depth of depths) {
    if (totalChars >= maxTotalChars) {
      budgetExceeded = true;
      break;
    }

    const depthCandidates = byDepth.get(depth) ?? [];
    const results = await mapWithConcurrency(
      depthCandidates,
      MAX_GUIDANCE_FETCH_CONCURRENCY,
      (candidate) =>
        fetchCandidate(
          github.getRepoFile!,
          params.owner,
          params.repo,
          params.ref,
          candidate,
        ),
    );

    for (const result of results) {
      const { candidate } = result;

      if (!result.ok) {
        logger.warn(
          `Could not read guidance file ${candidate.path}; skipping`,
          { error: result.error, ref: params.ref },
        );
        skipped.push({
          path: candidate.path,
          directory: candidate.directory,
          filename: candidate.filename,
          reason: "unreadable",
          error: result.error,
        });
        continue;
      }

      if (result.content === null || result.content === undefined) {
        continue;
      }

      if (
        typeof result.content !== "string" ||
        result.content.includes("\0")
      ) {
        logger.warn(
          `Guidance file ${candidate.path} is unreadable or binary; skipping`,
          { ref: params.ref },
        );
        skipped.push({
          path: candidate.path,
          directory: candidate.directory,
          filename: candidate.filename,
          reason: "unreadable",
          error: "Guidance file is binary or non-text",
        });
        continue;
      }

      if (result.content.trim().length === 0) {
        skipped.push({
          path: candidate.path,
          directory: candidate.directory,
          filename: candidate.filename,
          reason: "empty",
          charCount: result.content.length,
        });
        continue;
      }

      if (result.content.length > maxFileChars) {
        logger.warn(
          `Guidance file ${candidate.path} exceeds per-file limit (${result.content.length} > ${maxFileChars} chars); skipping`,
          { ref: params.ref },
        );
        skipped.push({
          path: candidate.path,
          directory: candidate.directory,
          filename: candidate.filename,
          reason: "oversized",
          charCount: result.content.length,
        });
        continue;
      }

      if (totalChars + result.content.length > maxTotalChars) {
        budgetExceeded = true;
        logger.warn(
          `Guidance file ${candidate.path} exceeds total guidance budget (${totalChars + result.content.length} > ${maxTotalChars} chars); skipping`,
          { ref: params.ref },
        );
        skipped.push({
          path: candidate.path,
          directory: candidate.directory,
          filename: candidate.filename,
          reason: "budget_exceeded",
          charCount: result.content.length,
        });
        continue;
      }

      loaded.push({
        path: candidate.path,
        directory: candidate.directory,
        depth: candidate.depth,
        filename: candidate.filename,
        content: result.content,
        charCount: result.content.length,
      });
      totalChars += result.content.length;
    }
  }

  return {
    files: loaded,
    skipped,
    totalChars,
    budgetExceeded,
  };
}
