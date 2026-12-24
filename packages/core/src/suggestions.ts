import type { ClaimType, RecurringFinding } from "@codraoss/schema";

export type AgentsMdSuggestionKind = "suppress_convention" | "prevent_bug";

export type AgentsMdSuggestion = RecurringFinding & {
  suggestionKind: AgentsMdSuggestionKind;
  targetDirectory: string | null;
  suggestedMarkdown: string;
};

type KnownSuggestionClaimType = Exclude<ClaimType, "other">;

type ClaimTypeInstruction = {
  preventBug: string;
  suppressConvention: string;
};

const CLAIM_TYPE_INSTRUCTIONS: Record<
  KnownSuggestionClaimType,
  ClaimTypeInstruction
> = {
  react_hook_missing_deps: {
    preventBug:
      "Include all referenced reactive values in React hook dependency arrays, or stabilize callbacks and values intentionally.",
    suppressConvention:
      "Do not flag omitted React hook dependencies when they are intentionally excluded by local convention.",
  },
  react_missing_cleanup: {
    preventBug:
      "Return cleanup functions from React effects that register subscriptions, timers, or event listeners.",
    suppressConvention:
      "Do not flag React effects without explicit cleanup returns when lifecycle cleanup is handled elsewhere or unnecessary.",
  },
  missing_await: {
    preventBug:
      "Always `await` promises when sequential execution, error handling, or return values depend on completion.",
    suppressConvention:
      "Do not flag unawaited promises when fire-and-forget execution is intentional.",
  },
  unhandled_promise_rejection: {
    preventBug:
      "Attach error handling (`try/catch` or `.catch()`) to async calls and background promises so rejections do not go unhandled.",
    suppressConvention:
      "Do not flag promise calls without local `.catch()` or `try/catch` when rejections are handled by an outer boundary.",
  },
  resource_leak: {
    preventBug:
      "Close or release acquired resources (streams, connections, file handles, timers) in `finally` or cleanup blocks.",
    suppressConvention:
      "Do not flag resource lifecycles managed by framework hooks, pools, or process-level cleanup.",
  },
  null_or_undefined_deref: {
    preventBug:
      "Guard against `null` and `undefined` values before dereferencing properties or calling methods on optional data.",
    suppressConvention:
      "Do not flag non-null property access when prior validation or domain invariants guarantee the value is defined.",
  },
  sql_injection: {
    preventBug:
      "Use parameterized queries and bound placeholders instead of string interpolation in SQL statements.",
    suppressConvention:
      "Do not flag dynamic SQL query construction that uses validated identifiers or safe parameterization helpers.",
  },
  unsafe_dom_sink: {
    preventBug:
      "Sanitize or escape untrusted input before writing to HTML or DOM sinks such as `innerHTML` or `dangerouslySetInnerHTML`.",
    suppressConvention:
      "Do not flag DOM or HTML sink usage when inputs are statically trusted or sanitized upstream.",
  },
  unsafe_dynamic_code: {
    preventBug:
      "Avoid dynamic code execution (`eval`, `new Function`, or dynamic script evaluation) with untrusted or variable input.",
    suppressConvention:
      "Do not flag controlled dynamic evaluation patterns intentionally used here.",
  },
  insecure_randomness: {
    preventBug:
      "Use a cryptographically secure random generator (`crypto.getRandomValues` or `crypto.randomUUID`) for tokens, IDs, or security-sensitive values.",
    suppressConvention:
      "Do not flag `Math.random()` or non-cryptographic randomness used solely for non-security purposes.",
  },
  hardcoded_secret: {
    preventBug:
      "Never hardcode API keys, tokens, or credentials in source files; load them from environment bindings or secret stores.",
    suppressConvention:
      "Do not flag non-secret test fixtures, placeholder constants, or public identifiers that resemble credentials.",
  },
  redos_regex: {
    preventBug:
      "Avoid regular expressions with nested quantifiers or catastrophic backtracking on untrusted input.",
    suppressConvention:
      "Do not flag existing regular expressions run only on bounded or trusted internal strings.",
  },
  swallowed_error: {
    preventBug:
      "Do not silently swallow errors in `catch` blocks; log, rethrow, or explicitly document why the error is safe to ignore.",
    suppressConvention:
      "Do not flag empty or minimal `catch` blocks when ignoring errors on best-effort paths is intentional.",
  },
  mutable_default_arg: {
    preventBug:
      "Avoid shared mutable default arguments or module-level mutable defaults that can leak state across calls.",
    suppressConvention:
      "Do not flag default argument or shared reference patterns that are intentionally reused or read-only.",
  },
  destructive_migration: {
    preventBug:
      "Verify destructive database migrations (drops, truncations, irreversible column changes) are safe, guarded, and backwards-compatible.",
    suppressConvention:
      "Do not flag schema migration statements that intentionally drop or alter legacy structures as part of planned cleanup.",
  },
  external_version_claim: {
    preventBug:
      "Verify external package versions, APIs, and action pins against lockfiles or repository config rather than assuming latest versions.",
    suppressConvention:
      "Do not flag pinned dependency versions, action SHAs, or external API references as outdated or non-existent.",
  },
};

function toDirectorySegments(rawPath: string): string[] | null {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  const endsWithSlash = normalized.endsWith("/");
  const parts: string[] = [];
  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (endsWithSlash) return parts;
  if (parts.length <= 1) return [];
  return parts.slice(0, -1);
}

/**
 * Computes the shared repository-relative directory prefix for `examplePaths`
 * when all valid paths live under a common folder, or `null` otherwise.
 */
export function resolveSharedDirectoryPrefix(
  examplePaths: readonly string[],
): string | null {
  const dirLists: string[][] = [];
  for (const rawPath of examplePaths) {
    if (!rawPath || !rawPath.trim()) continue;
    const dirs = toDirectorySegments(rawPath);
    if (dirs === null) return null;
    dirLists.push(dirs);
  }

  if (dirLists.length === 0) return null;

  let prefix = dirLists[0];
  for (let idx = 1; idx < dirLists.length; idx += 1) {
    const current = dirLists[idx];
    const limit = Math.min(prefix.length, current.length);
    let matchLen = 0;
    while (matchLen < limit && prefix[matchLen] === current[matchLen]) {
      matchLen += 1;
    }
    prefix = prefix.slice(0, matchLen);
    if (prefix.length === 0) return null;
  }

  return prefix.length > 0 ? prefix.join("/") : null;
}

function sanitizeInlineSubject(raw: string | undefined): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-*+]\s+/, "")
    .replace(/"/g, "'");

  let end = cleaned.length;
  while (end > 0 && ".!?:;".includes(cleaned[end - 1]!)) {
    end -= 1;
  }
  return cleaned.slice(0, end).trim();
}

function buildInstructionBody(
  finding: RecurringFinding,
  suggestionKind: AgentsMdSuggestionKind,
): string {
  if (Object.hasOwn(CLAIM_TYPE_INSTRUCTIONS, finding.claimType)) {
    const entry =
      CLAIM_TYPE_INSTRUCTIONS[finding.claimType as KnownSuggestionClaimType];
    return suggestionKind === "suppress_convention"
      ? entry.suppressConvention
      : entry.preventBug;
  }

  const subject =
    sanitizeInlineSubject(finding.exampleTitles[0]) ||
    sanitizeInlineSubject(finding.normalizedTitle) ||
    "this recurring pattern";

  return suggestionKind === "suppress_convention"
    ? `Do not flag "${subject}" as an issue when it follows intentional project conventions.`
    : `Prevent recurring issues related to "${subject}".`;
}

/**
 * Generates an `AGENTS.md` instruction suggestion from a recurring finding cluster,
 * classifying high-false-positive patterns as convention suppressions and others as
 * preventative engineering rules.
 */
export function generateAgentsMdSuggestion(
  finding: RecurringFinding,
): AgentsMdSuggestion {
  const suggestionKind: AgentsMdSuggestionKind =
    finding.falsePositiveRate !== null &&
    finding.falsePositiveRate >= 0.5 &&
    finding.markedWrongCount >= 2 &&
    finding.markedWrongCount > finding.markedRightCount
      ? "suppress_convention"
      : "prevent_bug";

  const targetDirectory = resolveSharedDirectoryPrefix(finding.examplePaths);
  const instruction = buildInstructionBody(finding, suggestionKind);
  const suggestedMarkdown = targetDirectory
    ? `- In \`${targetDirectory}/\`: ${instruction}`
    : `- ${instruction}`;

  return {
    ...finding,
    suggestionKind,
    targetDirectory,
    suggestedMarkdown,
  };
}
