import { logger } from "../logger";
import type { ReviewGitProvider } from "../ports";
import {
  DEFAULT_PROMPT_GUIDANCE_FILE_CHARS,
  DEFAULT_PROMPT_GUIDANCE_TOTAL_CHARS,
  renderRepoGuidanceBlock,
} from "../prompts/review-context";

export const GUIDANCE_FILENAMES = ["AGENTS.md", "CODRA.md"] as const;
export type GuidanceFilename = (typeof GUIDANCE_FILENAMES)[number];

export const DEFAULT_MAX_GUIDANCE_FILE_CHARS = DEFAULT_PROMPT_GUIDANCE_FILE_CHARS;
export const DEFAULT_MAX_GUIDANCE_TOTAL_CHARS = DEFAULT_PROMPT_GUIDANCE_TOTAL_CHARS;
export const DEFAULT_MAX_GUIDANCE_REQUESTS = 20;
export const MAX_GUIDANCE_FETCH_CONCURRENCY = 6;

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
  /** True when at least one existing candidate file was skipped due to `maxTotalChars`. */
  budgetExceeded: boolean;
  /** True when candidate paths exceeded `maxRequests` and deeper candidates were not queried. */
  requestsTruncated: boolean;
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
  maxRequests?: number;
}

function extractPathInput(entry: string | { path: string }): string {
  return typeof entry === "string" ? entry : entry.path;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}

function tryNormalizeRepoPath(rawPath: string): string | null {
  const stack: string[] = [];
  for (const segment of rawPath.replace(/\\/g, "/").split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.join("/");
}

/**
 * Canonicalizes a repository-relative path, resolving `.` and `..` segments.
 * Paths that escape above the repository root resolve to `""`.
 */
export function normalizeRepoPath(rawPath: string): string {
  return tryNormalizeRepoPath(rawPath) ?? "";
}

function directoryOfPath(normalizedFilePath: string): string {
  const lastSlash = normalizedFilePath.lastIndexOf("/");
  return lastSlash === -1 ? "" : normalizedFilePath.slice(0, lastSlash);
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
    const normalized = tryNormalizeRepoPath(extractPathInput(entry));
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
 * that folder and any nested descendant folders. Paths escaping repo root never match.
 */
export function isGuidanceInScope(
  guidanceDirectory: string,
  filePath: string,
): boolean {
  const normalizedFile = tryNormalizeRepoPath(filePath);
  if (!normalizedFile) return false;

  const normalizedDir = tryNormalizeRepoPath(guidanceDirectory);
  if (normalizedDir === null) return false;
  if (normalizedDir === "") return true;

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

function compareGuidanceOrder(a: GuidanceFile, b: GuidanceFile): number {
  const depthDiff = a.depth - b.depth;
  if (depthDiff !== 0) return depthDiff;
  const dirDiff = a.directory.localeCompare(b.directory);
  if (dirDiff !== 0) return dirDiff;
  return (
    GUIDANCE_FILENAMES.indexOf(a.filename) -
    GUIDANCE_FILENAMES.indexOf(b.filename)
  );
}

export interface GuidanceBudgetOptions {
  maxFileChars?: number;
  maxTotalChars?: number;
}

function fitGuidanceWithinBudget(
  files: readonly GuidanceFile[],
  options?: GuidanceBudgetOptions,
): GuidanceFile[] {
  const maxFileChars = normalizeLimit(options?.maxFileChars, DEFAULT_MAX_GUIDANCE_FILE_CHARS);
  const maxTotalChars = normalizeLimit(options?.maxTotalChars, DEFAULT_MAX_GUIDANCE_TOTAL_CHARS);
  if (maxFileChars === 0 || maxTotalChars === 0) return [];

  const seen = new Set<string>();
  const fitted: GuidanceFile[] = [];
  let totalChars = 0;
  for (const entry of [...files].sort(compareGuidanceOrder)) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    if (
      entry.content.includes("\0") ||
      entry.content.trim().length === 0 ||
      entry.content.length > maxFileChars ||
      totalChars + entry.content.length > maxTotalChars
    ) {
      continue;
    }
    fitted.push(entry);
    totalChars += entry.content.length;
  }
  return fitted;
}

/** Selects all loaded guidance files in scope for `filePath`, root-to-specific within limits. */
export function selectGuidanceForFile(
  guidance: RepoGuidance | readonly GuidanceFile[],
  filePath: string,
  options?: GuidanceBudgetOptions,
): GuidanceFile[] {
  const scoped = unwrapGuidanceFiles(guidance).filter((e) => isGuidanceInScope(e.directory, filePath));
  return fitGuidanceWithinBudget(scoped, options);
}

/** Selects the deduplicated union of loaded guidance files for `filePaths`, root-to-specific within limits. */
export function selectGuidanceForFiles(
  guidance: RepoGuidance | readonly GuidanceFile[],
  filePaths: ReadonlyArray<string | { path: string }>,
  options?: GuidanceBudgetOptions,
): GuidanceFile[] {
  const targets = filePaths.map(extractPathInput);
  const scoped = unwrapGuidanceFiles(guidance).filter((e) => targets.some((t) => isGuidanceInScope(e.directory, t)));
  return fitGuidanceWithinBudget(scoped, options);
}

function normalizeGuidanceBudget(options?: GuidanceBudgetOptions): {
  maxFileChars: number;
  maxTotalChars: number;
} {
  return {
    maxFileChars: normalizeLimit(options?.maxFileChars, DEFAULT_MAX_GUIDANCE_FILE_CHARS),
    maxTotalChars: normalizeLimit(options?.maxTotalChars, DEFAULT_MAX_GUIDANCE_TOTAL_CHARS),
  };
}

/** Formats selected guidance files within size limits as untrusted repository context. */
export function formatGuidanceFiles(
  files: readonly GuidanceFile[],
  options?: GuidanceBudgetOptions,
): string | null {
  return renderRepoGuidanceBlock(
    fitGuidanceWithinBudget(files, options),
    normalizeGuidanceBudget(options),
  );
}

/** Selects and formats root + ancestor folder guidance applicable to `filePath`. */
export function formatGuidanceForFile(
  guidance: RepoGuidance | readonly GuidanceFile[] | null | undefined,
  filePath: string,
  options?: GuidanceBudgetOptions,
): string | null {
  return guidance
    ? renderRepoGuidanceBlock(
        selectGuidanceForFile(guidance, filePath, options),
        normalizeGuidanceBudget(options),
      )
    : null;
}

/** Selects and formats deduplicated root + ancestor folder guidance applicable to `filePaths`. */
export function formatGuidanceForFiles(
  guidance: RepoGuidance | readonly GuidanceFile[] | null | undefined,
  filePaths: ReadonlyArray<string | { path: string }>,
  options?: GuidanceBudgetOptions,
): string | null {
  return guidance
    ? renderRepoGuidanceBlock(
        selectGuidanceForFiles(guidance, filePaths, options),
        normalizeGuidanceBudget(options),
      )
    : null;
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

function toSkipped(
  candidate: GuidanceCandidate,
  reason: SkippedGuidanceReason,
  extra?: { charCount?: number; error?: string },
): SkippedGuidanceFile {
  return {
    path: candidate.path,
    directory: candidate.directory,
    filename: candidate.filename,
    reason,
    ...extra,
  };
}

/**
 * Discovers and loads `AGENTS.md` and `CODRA.md` files across the changed files'
 * directory hierarchy while enforcing per-file, total-character, and request caps.
 *
 * Uses greedy budget fitting: files are evaluated shallowest-first (`AGENTS.md` then
 * `CODRA.md` within each directory), skipping files that exceed `maxFileChars` or the
 * remaining `maxTotalChars` while still allowing smaller files in remaining budget. Once
 * `totalChars >= maxTotalChars`, deeper directories are not queried to save subrequests.
 * `budgetExceeded` is true only when an existing candidate file is skipped due to
 * `maxTotalChars`. Missing, oversized, empty, or unreadable files never fail the review.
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
    requestsTruncated: false,
  };

  if (!github.getRepoFile) return emptyResult;

  const candidates = listGuidanceCandidatePaths(params.files);
  if (candidates.length === 0) return emptyResult;

  const maxFileChars = normalizeLimit(options?.maxFileChars, DEFAULT_MAX_GUIDANCE_FILE_CHARS);
  const maxTotalChars = normalizeLimit(options?.maxTotalChars, DEFAULT_MAX_GUIDANCE_TOTAL_CHARS);
  const maxRequests = normalizeLimit(options?.maxRequests, DEFAULT_MAX_GUIDANCE_REQUESTS);

  const requestsTruncated = candidates.length > maxRequests;
  if (requestsTruncated) {
    logger.warn(
      `Guidance discovery capped at ${maxRequests} requests (${candidates.length} candidates)`,
      { ref: params.ref },
    );
  }

  if (maxTotalChars === 0 || maxRequests === 0) {
    return { ...emptyResult, requestsTruncated };
  }

  const byDepth = new Map<number, GuidanceCandidate[]>();
  for (const candidate of candidates.slice(0, maxRequests)) {
    const bucket = byDepth.get(candidate.depth);
    if (bucket) bucket.push(candidate);
    else byDepth.set(candidate.depth, [candidate]);
  }

  const loaded: GuidanceFile[] = [];
  const skipped: SkippedGuidanceFile[] = [];
  let totalChars = 0;
  let budgetExceeded = false;

  for (const depth of Array.from(byDepth.keys()).sort((a, b) => a - b)) {
    if (totalChars >= maxTotalChars) break;

    const results = await mapWithConcurrency(
      byDepth.get(depth) ?? [],
      MAX_GUIDANCE_FETCH_CONCURRENCY,
      (candidate) => fetchCandidate(github.getRepoFile!, params.owner, params.repo, params.ref, candidate),
    );

    for (const result of results) {
      const { candidate } = result;
      if (!result.ok) {
        logger.warn(`Could not read guidance file ${candidate.path}; skipping`, { error: result.error, ref: params.ref });
        skipped.push(toSkipped(candidate, "unreadable", { error: result.error }));
        continue;
      }
      if (result.content === null || result.content === undefined) continue;
      if (typeof result.content !== "string" || result.content.includes("\0")) {
        logger.warn(`Guidance file ${candidate.path} is unreadable or binary; skipping`, { ref: params.ref });
        skipped.push(toSkipped(candidate, "unreadable", { error: "Guidance file is binary or non-text" }));
        continue;
      }
      if (result.content.trim().length === 0) {
        skipped.push(toSkipped(candidate, "empty", { charCount: result.content.length }));
        continue;
      }
      if (result.content.length > maxFileChars) {
        logger.warn(`Guidance file ${candidate.path} exceeds per-file limit (${result.content.length} > ${maxFileChars} chars); skipping`, { ref: params.ref });
        skipped.push(toSkipped(candidate, "oversized", { charCount: result.content.length }));
        continue;
      }
      if (totalChars + result.content.length > maxTotalChars) {
        budgetExceeded = true;
        logger.warn(`Guidance file ${candidate.path} exceeds total guidance budget (${totalChars + result.content.length} > ${maxTotalChars} chars); skipping`, { ref: params.ref });
        skipped.push(toSkipped(candidate, "budget_exceeded", { charCount: result.content.length }));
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

  return { files: loaded, skipped, totalChars, budgetExceeded, requestsTruncated };
}
