/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { FileDiff } from "@codraoss/ui";
import { parseDiffText, tokenize } from "@codraoss/ui/file-diff";
import { markdownComponents } from "../apps/dashboard/src/components/features/job-detail/comment-card";

describe("AICSS FileDiff Component", () => {
  it("renders empty state safely without leaking demo auth code or filename", () => {
    const { container } = render(<FileDiff />);
    expect(container.querySelector(".aicss-diff-file")?.textContent).toBe("Diff");
    expect(container.querySelector(".aicss-diff-add")?.textContent).toBe("+0");
    expect(container.querySelector(".aicss-diff-del")?.textContent).toBe("-0");
    expect(container.querySelectorAll(".aicss-diff-row").length).toBe(0);

    const emptyDiff = render(<FileDiff diff="" />);
    expect(emptyDiff.container.querySelectorAll(".aicss-diff-row").length).toBe(0);
    expect(emptyDiff.container.textContent).not.toContain("localStorage.token");
  });

  it("renders custom rows with old and cur line numbers and a11y attributes", () => {
    const rows = [
      { old: 1, cur: 1, type: "ctx" as const, text: "const a = 1;" },
      { old: 2, cur: null, type: "del" as const, text: "const b = 2;" },
      { old: null, cur: 2, type: "add" as const, text: "const b = 3;" },
    ];
    const { container } = render(<FileDiff file="test/sample.ts" rows={rows} />);

    expect(container.querySelector(".aicss-diff-file")?.textContent).toBe("test/sample.ts");
    expect(container.querySelector(".aicss-diff-add")?.textContent).toBe("+1");
    expect(container.querySelector(".aicss-diff-del")?.textContent).toBe("-1");

    const body = container.querySelector(".aicss-diff-body");
    expect(body?.getAttribute("role")).toBe("region");
    expect(body?.getAttribute("tabindex")).toBe("0");

    const lns = container.querySelectorAll(".aicss-diff-ln");
    // Each row has old and new line numbers
    expect(lns[0].textContent).toBe("1"); // row 1 old
    expect(lns[1].textContent).toBe("1"); // row 1 new
    expect(lns[2].textContent).toBe("2"); // row 2 old
    expect(lns[3].textContent).toBe("");  // row 2 new (deleted)
    expect(lns[4].textContent).toBe("");  // row 3 old (added)
    expect(lns[5].textContent).toBe("2"); // row 3 new
  });

  it("parses raw unified diff string automatically including indented context lines", () => {
    const rawDiff = [
      "diff --git a/lib/my math.ts b/lib/my math.ts",
      "index 1234567..89abcdef 100644",
      "--- a/lib/my math.ts",
      "+++ b/lib/my math.ts",
      "@@ -10,4 +10,5 @@",
      "   function add(x, y) {",
      "    - listItem",
      "-    return x - y;",
      "+    // Fix addition",
      "+    return x + y;",
      "   }",
      "\\ No newline at end of file",
    ].join("\r\n");

    const { file, rows } = parseDiffText(rawDiff);
    expect(file).toBe("lib/my math.ts");
    // 1 hunk + 1 indented ctx + 1 indented ctx starting with '-' + 1 del + 2 add + 1 ctx + 1 no-newline
    expect(rows).toEqual([
      { old: null, cur: null, type: "hunk", text: "@@ -10,4 +10,5 @@" },
      { old: 10, cur: 10, type: "ctx", text: "  function add(x, y) {" },
      { old: 11, cur: 11, type: "ctx", text: "   - listItem" },
      { old: 12, cur: null, type: "del", text: "    return x - y;" },
      { old: null, cur: 12, type: "add", text: "    // Fix addition" },
      { old: null, cur: 13, type: "add", text: "    return x + y;" },
      { old: 13, cur: 14, type: "ctx", text: "  }" },
      { old: null, cur: null, type: "hunk", text: "\\ No newline at end of file" },
    ]);

    const { container } = render(<FileDiff diff={rawDiff} copyable />);
    expect(container.querySelector(".aicss-diff-file")?.textContent).toBe("lib/my math.ts");
    expect(container.querySelector(".aicss-diff-add")?.textContent).toBe("+2");
    expect(container.querySelector(".aicss-diff-del")?.textContent).toBe("-1");
    expect(container.querySelector(".aicss-diff-actions button")).toBeTruthy();
  });

  it("ignores git extended headers and binary file notices", () => {
    const rawDiff = [
      "diff --git a/old name.ts b/new name.ts",
      "similarity index 95%",
      "rename from old name.ts",
      "rename to new name.ts",
      "Binary files a/img.png and b/img.png differ",
    ].join("\n");

    const { file, rows } = parseDiffText(rawDiff);
    expect(file).toBe("new name.ts");
    expect(rows).toEqual([]);
  });

  it("parses snippet lines (%4d [+- ]content) with accurate old/cur context line numbers", () => {
    const snippet = `  12   export function getToken() {
  13 -   return localStorage.token;
  13 +   const t = cookies.get("session");
  14 +   return t;
  15   }`;
    const { rows } = parseDiffText(snippet);
    expect(rows.length).toBe(5);
    expect(rows[0]).toEqual({ old: 12, cur: 12, type: "ctx", text: " export function getToken() {" });
    expect(rows[1]).toEqual({ old: 13, cur: null, type: "del", text: "   return localStorage.token;" });
    expect(rows[2]).toEqual({ old: null, cur: 13, type: "add", text: '   const t = cookies.get("session");' });
    expect(rows[4]).toEqual({ old: 14, cur: 15, type: "ctx", text: " }" });
  });

  it("unwraps <pre> around fenced diff blocks in markdownComponents", () => {
    const md = "```diff:src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n```";
    const { container } = render(
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
        {md}
      </ReactMarkdown>,
    );
    expect(container.querySelector(".aicss-diff")).toBeTruthy();
    expect(container.querySelector("pre .aicss-diff")).toBeNull();
  });

  it("tokenizes language keywords, strings, numbers, function calls, and comments", () => {
    const tokens = tokenize('const secret = fn(12.5, "my-token"); /* block */ // comment');
    const kinds = tokens.map((t) => t.t);
    expect(kinds).toContain("kw");
    expect(kinds).toContain("fn");
    expect(kinds).toContain("num");
    expect(kinds).toContain("str");
    expect(kinds).toContain("cm");
    expect(tokenize("x".repeat(1200))).toEqual([{ t: "txt", v: "x".repeat(1200) }]);
  });

  it("handles pathological inputs in linear time without regex backtracking or false padded matches", () => {
    const commentSpam = "/*" + "a/*".repeat(10_000);
    const doubleQuoteSpam = '"' + '\\"'.repeat(10_000);
    const singleQuoteSpam = "'" + "\\'".repeat(10_000);
    const paddedWhitespaceSpam = "  " + "   ".repeat(10_000);
    const snippetWhitespaceSpam = "    \t" + "   ".repeat(10_000);

    expect(tokenize(commentSpam).length).toBe(1);
    expect(tokenize(doubleQuoteSpam).length).toBe(1);
    expect(tokenize(singleQuoteSpam).length).toBe(1);
    expect(parseDiffText(paddedWhitespaceSpam).rows.length).toBe(0);
    expect(parseDiffText(snippetWhitespaceSpam).rows.length).toBe(0);
  });
});
