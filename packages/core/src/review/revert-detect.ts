export type RevertDetection = {
  revertedPrTitle: string | null;
  revertedCommitSha: string | null;
};

// Anchored at both ends so normal PRs mentioning `Revert "..."` mid-title are not misclassified,
// while greedy `.+` keeps nested `Revert "Revert \"...\""` titles intact.
const REVERT_TITLE_PATTERN = /^Revert\s+"(.+)"$/i;
const REVERT_BODY_COMMIT_PATTERN = /\bThis reverts commit\s+([0-9a-f]{7,40})\b/i;

/** Strip inline CommonMark backtick code spans in O(n) without polynomial regex backtracking. */
function stripInlineCodeSpans(line: string): string {
  const firstTick = line.indexOf("`");
  if (firstTick === -1) return line;

  const runs: Array<{ start: number; end: number; len: number }> = [];
  const runsByLen = new Map<number, number[]>();
  let idx = firstTick;
  while (idx < line.length) {
    if (line.charCodeAt(idx) !== 96) {
      idx = line.indexOf("`", idx + 1);
      if (idx === -1) break;
      continue;
    }
    let end = idx + 1;
    while (end < line.length && line.charCodeAt(end) === 96) end += 1;
    const len = end - idx;
    const runIdx = runs.length;
    runs.push({ start: idx, end, len });
    const list = runsByLen.get(len);
    if (list) list.push(runIdx);
    else runsByLen.set(len, [runIdx]);
    idx = end;
  }

  const cursorByLen = new Map<number, number>();
  const out: string[] = [];
  let textPos = 0;

  for (let r = 0; r < runs.length; r += 1) {
    const run = runs[r];
    out.push(line.slice(textPos, run.start));

    const indices = runsByLen.get(run.len)!;
    let cursor = cursorByLen.get(run.len) ?? 0;
    while (cursor < indices.length && indices[cursor] <= r) {
      cursor += 1;
    }
    cursorByLen.set(run.len, cursor);

    if (cursor < indices.length) {
      const closeIdx = indices[cursor];
      cursorByLen.set(run.len, cursor + 1);
      out.push(" ");
      textPos = runs[closeIdx].end;
      r = closeIdx;
    } else {
      out.push(line.slice(run.start, run.end));
      textPos = run.end;
    }
  }

  out.push(line.slice(textPos));
  return out.join("");
}

function stripMarkdownCode(body: string): string {
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const openMatch = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const char = marker[0] as "`" | "~";
        const info = openMatch[2];
        // CommonMark: backtick fence info strings cannot contain backticks (those are inline code spans).
        if (char === "~" || !info.includes("`")) {
          fenceChar = char;
          fenceLen = marker.length;
          continue;
        }
      }
      kept.push(stripInlineCodeSpans(line));
    } else {
      const closeMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLen
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  return kept.join("\n");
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
    typeof body === "string" ? stripMarkdownCode(body) : "";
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
