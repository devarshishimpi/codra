import { isDigitChar, tokenize } from "./file-diff-tokenizer";

export { tokenize };

export interface FileDiffRow {
  old?: number | null;
  cur?: number | null;
  type: "add" | "del" | "ctx" | "hunk";
  text: string;
}

export type DiffRowInput =
  | FileDiffRow
  | {
      oldNo?: number | null;
      newNo?: number | null;
      kind?: "add" | "del" | "ctx" | "hunk";
      text: string;
    };

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseGitDiffHeaderPath(line: string): string | undefined {
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return undefined;

  // Handle quoted paths like "a/foo bar.ts" "b/foo bar.ts"
  if (rest.startsWith('"')) {
    const secondQuoteStart = rest.indexOf(' "b/', 1);
    if (secondQuoteStart !== -1) {
      const rawB = rest.slice(secondQuoteStart + 2).replace(/^"|"$/g, "");
      return rawB.startsWith("b/") ? rawB.slice(2) : rawB;
    }
  }

  if (rest.startsWith("a/")) {
    const n = (rest.length - 5) / 2;
    if (
      Number.isInteger(n) &&
      n > 0 &&
      rest[2 + n] === " " &&
      rest.startsWith("b/", 3 + n)
    ) {
      const a = rest.slice(2, 2 + n);
      if (a === rest.slice(5 + n)) return a;
    }
  }

  const bStart = rest.indexOf(" b/", rest.startsWith("a/") ? 2 : 0);
  const bPath =
    bStart === -1
      ? rest.slice(rest.lastIndexOf(" ") + 1)
      : rest.slice(bStart + 3);
  return bPath.startsWith("b/") ? bPath.slice(2) : bPath;
}

function isGitExtendedHeader(line: string): boolean {
  return (
    line.startsWith("index ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("copy from ") ||
    line.startsWith("copy to ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("dissimilarity index ") ||
    line.startsWith("Binary files ") ||
    line.startsWith("GIT binary patch")
  );
}

function parseSnippetLine(
  line: string,
): { lineNum: number | null; prefix: string; text: string } | null {
  let i = 0;
  const len = line.length;
  while (i < len && (line[i] === " " || line[i] === "\t")) {
    i++;
  }
  const digitStart = i;
  while (i < len && isDigitChar(line[i])) {
    i++;
  }
  if (i > digitStart) {
    if (i + 1 >= len || line[i] !== " ") return null;
    const prefix = line[i + 1];
    if (prefix !== "+" && prefix !== "-" && prefix !== " ") return null;
    return {
      lineNum: Number(line.slice(digitStart, i)),
      prefix,
      text: line.slice(i + 2),
    };
  }
  if (i < len && (line[i] === "+" || line[i] === "-")) {
    if (i < 1 || line[i - 1] !== " ") return null;
    return {
      lineNum: null,
      prefix: line[i],
      text: line.slice(i + 1),
    };
  }
  if (i >= 2 && i < len && line[i - 2] === " " && line[i - 1] === " ") {
    return {
      lineNum: null,
      prefix: " ",
      text: line.slice(i),
    };
  }
  return null;
}

function parsePaddedLine(line: string) {
  if (line.length < 11 || line[4] !== " " || line[9] !== " ") return null;
  const prefix = line[10];
  if (prefix !== "+" && prefix !== "-" && prefix !== " ") return null;
  const oldNo = line.slice(0, 4).trim();
  const newNo = line.slice(5, 9).trim();
  if (!oldNo && !newNo) return null;
  if (oldNo && !/^\d+$/.test(oldNo)) return null;
  if (newNo && !/^\d+$/.test(newNo)) return null;
  return { prefix, oldNo, newNo, content: line.slice(11) };
}

/**
 * Parses unified diff or finding context-snippet text into structured FileDiff rows.
 */
export function parseDiffText(rawDiff: string): { file?: string; rows: FileDiffRow[] } {
  const rows: FileDiffRow[] = [];
  let detectedFile: string | undefined;
  let oldNo = 0;
  let curNo = 0;
  let inUnifiedHunk = false;
  let snippetDelta = 0;

  const normalizedDiff = rawDiff.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  for (const line of normalizedDiff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inUnifiedHunk = false;
      const parsed = parseGitDiffHeaderPath(line);
      if (parsed) detectedFile = parsed;
      continue;
    }
    if (line.startsWith("+++ ")) {
      inUnifiedHunk = false;
      const match = line.slice(4).trim().replace(/^"|"$/g, "").replace(/^b\//, "");
      if (match && match !== "/dev/null") detectedFile = match;
      continue;
    }
    if (line.startsWith("--- ")) {
      inUnifiedHunk = false;
      const match = line.slice(4).trim().replace(/^"|"$/g, "").replace(/^a\//, "");
      if (match && match !== "/dev/null" && !detectedFile) detectedFile = match;
      continue;
    }

    if (!inUnifiedHunk && isGitExtendedHeader(line)) {
      if (line.startsWith("rename to ")) {
        const renamed = line.slice(10).trim().replace(/^b\//, "");
        if (renamed) detectedFile = renamed;
      }
      continue;
    }

    const hunk = HUNK_RE.exec(line);
    if (hunk) {
      inUnifiedHunk = true;
      oldNo = Number(hunk[1]);
      curNo = Number(hunk[2]);
      rows.push({ old: null, cur: null, type: "hunk", text: line });
      continue;
    }

    if (line.startsWith("[NOTE")) continue;
    if (line.startsWith("\\ No newline")) {
      rows.push({ old: null, cur: null, type: "hunk", text: line });
      continue;
    }
    if (line.startsWith("\\")) continue;

    if (!inUnifiedHunk) {
      if (line.trim().length === 0) continue;

      const padded = parsePaddedLine(line);
      if (padded) {
        if (padded.prefix === "+") {
          rows.push({
            old: null,
            cur: padded.newNo ? Number(padded.newNo) : null,
            type: "add",
            text: padded.content,
          });
        } else if (padded.prefix === "-") {
          rows.push({
            old: padded.oldNo ? Number(padded.oldNo) : null,
            cur: null,
            type: "del",
            text: padded.content,
          });
        } else {
          rows.push({
            old: padded.oldNo ? Number(padded.oldNo) : null,
            cur: padded.newNo ? Number(padded.newNo) : null,
            type: "ctx",
            text: padded.content,
          });
        }
        continue;
      }

      const snippet = parseSnippetLine(line);
      if (snippet) {
        const { lineNum, prefix, text } = snippet;
        if (prefix === "+") {
          snippetDelta += 1;
          rows.push({ old: null, cur: lineNum, type: "add", text });
        } else if (prefix === "-") {
          snippetDelta -= 1;
          rows.push({ old: lineNum, cur: null, type: "del", text });
        } else {
          const oldLine = lineNum !== null ? lineNum - snippetDelta : null;
          rows.push({ old: oldLine, cur: lineNum, type: "ctx", text });
        }
        continue;
      }
    }

    const prefix = line[0];
    if (prefix === "+") {
      rows.push({
        old: null,
        cur: curNo > 0 ? curNo++ : null,
        type: "add",
        text: line.slice(1),
      });
    } else if (prefix === "-") {
      rows.push({
        old: oldNo > 0 ? oldNo++ : null,
        cur: null,
        type: "del",
        text: line.slice(1),
      });
    } else if (prefix === " ") {
      rows.push({
        old: oldNo > 0 ? oldNo++ : null,
        cur: curNo > 0 ? curNo++ : null,
        type: "ctx",
        text: line.slice(1),
      });
    } else if (line.trim().length > 0) {
      rows.push({
        old: oldNo > 0 ? oldNo++ : null,
        cur: curNo > 0 ? curNo++ : null,
        type: "ctx",
        text: line,
      });
    }
  }

  const last = rows[rows.length - 1];
  if (last && last.type === "ctx" && last.text === "") rows.pop();

  return { file: detectedFile, rows };
}

/**
 * Normalizes raw diff text or input rows into FileDiffRow objects.
 */
export function normalizeRows(
  rows?: DiffRowInput[],
  diff?: string,
): { file?: string; normalized: FileDiffRow[] } {
  if (diff !== undefined) {
    const parsed = parseDiffText(diff);
    return { file: parsed.file, normalized: parsed.rows };
  }
  if (!rows || rows.length === 0) {
    return { normalized: [] };
  }
  return {
    normalized: rows.map((r) => {
      if ("type" in r && r.type) {
        return {
          old: r.old ?? null,
          cur: r.cur ?? null,
          type: r.type,
          text: r.text,
        };
      }
      const kind = (r as { kind?: "add" | "del" | "ctx" | "hunk" }).kind ?? "ctx";
      return {
        old: (r as { oldNo?: number | null }).oldNo ?? null,
        cur: (r as { newNo?: number | null }).newNo ?? null,
        type: kind,
        text: r.text,
      };
    }),
  };
}
