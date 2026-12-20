export type RevertDetection = {
  revertedPrTitle: string | null;
  revertedCommitSha: string | null;
};

// Anchored at both ends so normal PRs mentioning `Revert "..."` mid-title are not misclassified,
// while greedy `.+` keeps nested `Revert "Revert \"...\""` titles intact.
const REVERT_TITLE_PATTERN = /^Revert\s+"(.+)"$/i;
const REVERT_BODY_COMMIT_PATTERN = /\bThis reverts commit\s+([0-9a-f]{7,40})\b/i;

function stripFencedCodeBlocks(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ");
}

/**
 * Detect whether a pull request represents a GitHub or git revert and extract
 * the original PR title and/or commit SHA for best-effort job outcome linking.
 */
export function detectRevert(
  title: string | null | undefined,
  body?: string | null,
): RevertDetection | null {
  const trimmedTitle = typeof title === "string" ? title.trim() : "";
  const titleMatch = trimmedTitle.match(REVERT_TITLE_PATTERN);
  const extractedTitle = titleMatch?.[1]?.trim() ?? "";
  const revertedPrTitle = extractedTitle.length > 0 ? extractedTitle : null;

  const sanitizedBody =
    typeof body === "string" ? stripFencedCodeBlocks(body) : "";
  const bodyMatch = sanitizedBody.match(REVERT_BODY_COMMIT_PATTERN);
  const revertedCommitSha = bodyMatch?.[1]?.toLowerCase() ?? null;

  if (!revertedPrTitle && !revertedCommitSha) {
    return null;
  }

  return {
    revertedPrTitle,
    revertedCommitSha,
  };
}
