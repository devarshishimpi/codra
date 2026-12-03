import { memo, useMemo, type CSSProperties } from "react";
import { CopyButton } from "./copy-button";
import { highlightLine, langForPath, type Lang } from "../lib/highlight";
import { cn } from "../lib/utils";
import {
  normalizeRows,
  parseDiffText,
  tokenize,
  type DiffRowInput,
  type FileDiffRow,
} from "../lib/file-diff-parser";

export { parseDiffText, tokenize, type DiffRowInput, type FileDiffRow };

export interface FileDiffProps {
  file?: string;
  rows?: DiffRowInput[];
  diff?: string;
  copyable?: boolean;
  className?: string;
  style?: CSSProperties;
  maxHeight?: number | string;
}

const DiffRow = memo(function DiffRow({
  row,
  lang,
}: {
  row: FileDiffRow;
  lang: Lang;
}) {
  if (row.type === "hunk") {
    return (
      <div className="aicss-diff-row hunk">
        <span className="aicss-diff-ln old" />
        <span className="aicss-diff-ln new" />
        <span className="aicss-diff-sign" />
        <code>{row.text}</code>
      </div>
    );
  }

  return (
    <div className={cn("aicss-diff-row", row.type)}>
      <span className="aicss-diff-ln old">{row.old ?? ""}</span>
      <span className="aicss-diff-ln new">{row.cur ?? ""}</span>
      <span className="aicss-diff-sign">
        {row.type === "add" ? (
          <>
            <span aria-hidden="true">+</span>
            <span className="aicss-sr-only">Added line: </span>
          </>
        ) : row.type === "del" ? (
          <>
            <span aria-hidden="true">-</span>
            <span className="aicss-sr-only">Removed line: </span>
          </>
        ) : null}
      </span>
      <code>
        {lang ? (
          highlightLine(row.text, lang)
        ) : (
          tokenize(row.text).map((tok, j) => (
            <span
              key={j}
              className={tok.t === "txt" ? undefined : tok.t}
            >
              {tok.v}
            </span>
          ))
        )}
      </code>
    </div>
  );
});

export const FileDiff = memo(function FileDiff({
  file,
  rows: initialRows,
  diff,
  copyable = false,
  className,
  style,
  maxHeight,
}: FileDiffProps) {
  const { file: detectedFile, normalized: rows } = useMemo(
    () => normalizeRows(initialRows, diff),
    [initialRows, diff],
  );

  const displayFile = file || detectedFile || "";
  const lang = useMemo(
    () => (displayFile ? langForPath(displayFile) : undefined),
    [displayFile],
  );

  const added = useMemo(() => rows.filter((r) => r.type === "add").length, [rows]);
  const removed = useMemo(() => rows.filter((r) => r.type === "del").length, [rows]);

  const gutterStyle = useMemo(() => {
    let maxLine = 0;
    for (const r of rows) {
      if (r.old != null && r.old > maxLine) maxLine = r.old;
      if (r.cur != null && r.cur > maxLine) maxLine = r.cur;
    }
    const digits = maxLine > 0 ? String(maxLine).length : 0;
    if (digits < 4) return undefined;
    return { "--aicss-ln-w": `${digits + 2}ch` } as CSSProperties;
  }, [rows]);

  const fullText = useMemo(() => {
    if (diff !== undefined) return diff;
    return rows
      .map((r) => {
        if (r.type === "hunk") return r.text;
        const prefix = r.type === "add" ? "+" : r.type === "del" ? "-" : " ";
        return `${prefix}${r.text}`;
      })
      .join("\n");
  }, [diff, rows]);

  const mergedStyle = gutterStyle ? { ...gutterStyle, ...style } : style;

  return (
    <div className={cn("aicss-diff", className)} style={mergedStyle}>
      <div className="aicss-diff-head">
        <span className="aicss-diff-file-wrap" title={displayFile || undefined}>
          <svg
            className="aicss-diff-icon"
            viewBox="0 0 24 24"
            width="15"
            height="15"
            aria-hidden="true"
          >
            <path
              d="M17.25 6.75 22.5 12l-5.25 5.25m-10.5 0L1.5 12l5.25-5.25m7.5-3-4.5 16.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span className="aicss-diff-file">{displayFile || "Diff"}</span>
        </span>
        <span className="aicss-diff-stat">
          <span className="aicss-diff-add">+{added}</span>
          <span className="aicss-diff-del">-{removed}</span>
        </span>
        {copyable && (
          <span className="aicss-diff-actions">
            <CopyButton value={fullText} label="Copy diff" />
          </span>
        )}
      </div>

      <div
        className="aicss-diff-body"
        role="region"
        aria-label={displayFile ? `Diff for ${displayFile}` : "Code diff"}
        tabIndex={0}
        style={maxHeight ? { maxHeight, overflowY: "auto" } : undefined}
      >
        <div className="aicss-diff-lines">
          {rows.map((r, i) => (
            <DiffRow key={i} row={r} lang={lang} />
          ))}
        </div>
      </div>
    </div>
  );
});
