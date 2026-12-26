/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { FileReviewRecord, JobDetail, ParsedReviewComment } from "@codraoss/schema";
import { api } from "@client/lib/api";
import { CommentCard } from "@client/components/features/job-detail/comment-card";
import { JobDiffs } from "@client/components/features/job-detail/job-diffs";
import { JobFindingsList } from "@client/components/features/job-detail/job-findings-list";
import { JobHeader } from "@client/components/features/job-detail/job-header";
import { JobProgress } from "@client/components/features/job-detail/job-progress";
import { JobStatusNotice } from "@client/components/features/job-detail/job-status-notice";
import { JobDetailPage } from "@client/pages/job-detail";

vi.mock("@client/lib/api", () => ({
  api: {
    getJob: vi.fn(),
    getJobDiffs: vi.fn(),
    getUpdatesEmailStatus: vi.fn(),
    subscribeUpdates: vi.fn(),
    rerunJob: vi.fn(),
    stopJob: vi.fn(),
    deleteJob: vi.fn(),
    setFindingLabel: vi.fn(),
    clearFindingLabel: vi.fn(),
  },
}));

const BASE_TIME = "2026-11-18T10:00:00.000Z";

function makeComment(overrides: Partial<ParsedReviewComment> = {}): ParsedReviewComment {
  return {
    path: "src/auth.ts",
    line: 2,
    severity: "P1",
    category: "security",
    title: "Missing authorization check",
    body: "Verify the session role before returning account records.",
    codeSuggestion: null,
    confidenceScore: 0.92,
    evidence: "return accounts;",
    fingerprint: "fp-auth-check",
    anchorHash: "anchor-auth-2",
    posted: true,
    claimType: null,
    contextSnippet: null,
    disposition: null,
    verifyReason: null,
    humanLabel: null,
    fingerprintV2: null,
    source: "llm",
    reviewerModel: null,
    ruleId: null,
    ...overrides,
  };
}

function makeFile(overrides: Partial<FileReviewRecord> = {}): FileReviewRecord {
  return {
    id: "file-1",
    jobId: "job-1",
    filePath: "src/auth.ts",
    fileStatus: "done",
    modelUsed: "gpt-4o-mini",
    modelProvider: "OpenAI",
    diffLineCount: 4,
    diffInput: [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "index 1111111..2222222 100644",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -1,2 +1,3 @@",
      " export function getAccounts() {",
      "+  return accounts;",
      " }",
    ].join("\n"),
    rawAiOutput: null,
    parsedComments: [makeComment()],
    inputTokens: 100,
    outputTokens: 50,
    durationMs: 400,
    verdict: "comment",
    fileSummary: "Found one authorization gap.",
    overallCorrectness: "incorrect",
    confidenceScore: 0.92,
    batchSize: 1,
    withheldCounts: null,
    degraded: null,
    errorMessage: null,
    createdAt: BASE_TIME,
    ...overrides,
  };
}

function makeJob(overrides: Partial<JobDetail> = {}): JobDetail {
  return {
    id: "job-1",
    owner: "acme",
    repo: "web-app",
    installationId: "1001",
    prNumber: 42,
    prTitle: "Harden account access",
    prAuthor: "octocat",
    commitSha: "abcdef1234567890abcdef1234567890abcdef12",
    baseSha: "1234567890abcdef1234567890abcdef12345678",
    headRef: "feat/auth",
    baseRef: "main",
    trigger: "auto",
    status: "done",
    verdict: "comment",
    fileCount: 1,
    commentCount: 1,
    totalInputTokens: 500,
    totalOutputTokens: 200,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    nextRetryAt: null,
    startedAt: BASE_TIME,
    finishedAt: BASE_TIME,
    errorMessage: null,
    overallConfidenceScore: 0.92,
    overallCorrectness: "incorrect",
    steps: [],
    configSnapshot: null,
    reviewId: 101,
    retryOfJobId: null,
    reviewRound: 1,
    summaryModel: "gpt-4o-mini",
    summaryMarkdown: "One authorization issue requires attention.",
    files: [makeFile()],
    ...overrides,
  };
}

describe("Job detail UI interactions (JSDOM)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
    vi.mocked(api.getUpdatesEmailStatus).mockResolvedValue({ status: "subscribed", email: "user@example.com", updatedAt: BASE_TIME });
    vi.mocked(api.getJobDiffs).mockResolvedValue({ diffs: {} });
    vi.mocked(api.setFindingLabel).mockResolvedValue({ ok: true } as any);
    vi.mocked(api.clearFindingLabel).mockResolvedValue({ ok: true } as any);
  });

  afterEach(cleanup);

  it("switches JobDetailPage tabs between Overview and Files changed", async () => {
    const job = makeJob();
    vi.mocked(api.getJob).mockResolvedValue({ notModified: false, data: { job }, etag: '"job-1"' } as any);
    vi.mocked(api.getJobDiffs).mockResolvedValue({ diffs: { "src/auth.ts": job.files[0].diffInput! } });

    const { container } = render(
      <MemoryRouter initialEntries={["/jobs/job-1"]}>
        <Routes>
          <Route path="/jobs/:id" element={<JobDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Harden account access")).toBeDefined();
    const overviewTab = screen.getByRole("tab", { name: "Overview" });
    const filesTab = screen.getByRole("tab", { name: "Files changed" });
    expect(overviewTab.getAttribute("aria-selected")).toBe("true");
    expect(filesTab.getAttribute("aria-selected")).toBe("false");

    fireEvent.click(filesTab);
    expect(filesTab.getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByText("0 / 1 viewed")).toBeDefined();
    expect(container.textContent).toContain("return accounts;");

    fireEvent.click(overviewTab);
    expect(overviewTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: "Findings" })).toBeDefined();
  });

  it("expands file findings, switches between Files and Severity views, and shows failed files and empty state", () => {
    const job = makeJob({
      files: [
        makeFile({
          id: "file-a",
          filePath: "src/auth.ts",
          parsedComments: [
            makeComment({ title: "Missing authorization check", severity: "P1", posted: true }),
            makeComment({ title: "Minor naming suggestion", severity: "P2", fingerprint: "fp-naming", posted: false, disposition: "confidence" }),
          ],
        }),
        makeFile({ id: "file-b", filePath: "src/broken.ts", fileStatus: "failed", errorMessage: "Model timeout", parsedComments: [] }),
      ],
    });

    const { container } = render(<JobFindingsList job={job} />);
    expect(screen.getByText("· 1 posted")).toBeDefined();

    const details = container.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(screen.getByText("Found one authorization gap.")).toBeDefined();
    expect(screen.getByText("Inline comments (2)")).toBeDefined();

    fireEvent.click(screen.getByRole("tab", { name: "Severity" }));
    expect(screen.getByText("Failed files")).toBeDefined();
    expect(screen.getAllByText("P1")).toHaveLength(2);
    expect(screen.getAllByText("P2")).toHaveLength(2);
    expect(screen.getByText("Missing authorization check")).toBeDefined();
    expect(screen.getByText("Minor naming suggestion")).toBeDefined();

    cleanup();
    render(<JobFindingsList job={makeJob({ files: [makeFile({ parsedComments: [] })] })} />);
    expect(screen.getByText("No findings")).toBeDefined();
  });

  it("toggles CommentCard human feedback labels, rolls back on API failure, and expands diff context", async () => {
    const comment = makeComment({
      posted: false,
      disposition: "confidence",
      verifyReason: "Unclear caller guard",
      contextSnippet: "@@ -1,1 +1,2 @@\n+return accounts;",
    });

    render(<CommentCard comment={comment} filePath="src/auth.ts" jobId="job-1" />);
    expect(screen.getByText("not posted · confidence")).toBeDefined();
    expect(screen.getByText("Verifier: Unclear caller guard")).toBeDefined();

    const correctBtn = screen.getByRole("button", { name: "Correct" });
    const wrongBtn = screen.getByRole("button", { name: "Wrong" });

    fireEvent.click(correctBtn);
    await waitFor(() => {
      expect(api.setFindingLabel).toHaveBeenCalledWith("job-1", "fp-auth-check", "right");
      expect(correctBtn.getAttribute("aria-pressed")).toBe("true");
    });

    fireEvent.click(correctBtn);
    await waitFor(() => {
      expect(api.clearFindingLabel).toHaveBeenCalledWith("job-1", "fp-auth-check");
      expect(correctBtn.getAttribute("aria-pressed")).toBe("false");
    });

    vi.mocked(api.setFindingLabel).mockRejectedValueOnce(new Error("boom"));
    fireEvent.click(wrongBtn);
    await waitFor(() => {
      expect(api.setFindingLabel).toHaveBeenCalledWith("job-1", "fp-auth-check", "wrong");
      expect(wrongBtn.getAttribute("aria-pressed")).toBe("false");
    });

    const details = screen.getByText("Diff context").closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(screen.getByRole("region", { name: "Diff for src/auth.ts" }).textContent).toContain("return accounts;");
  });

  it("supports JobDiffs viewed progress, collapse/expand all, directory toggle, and single-file mode on large PRs", async () => {
    const largeFiles = Array.from({ length: 9 }, (_, i) =>
      makeFile({ id: `file-${i}`, filePath: `src/mod-${i}.ts`, parsedComments: i === 0 ? [makeComment({ path: `src/mod-${i}.ts` })] : [] }),
    );
    render(<JobDiffs job={makeJob({ fileCount: largeFiles.length, files: largeFiles })} />);

    expect(await screen.findByText(/optimized for large pull requests/i)).toBeDefined();
    expect(screen.getByText("0 / 9 viewed")).toBeDefined();
    expect(screen.getByRole("button", { name: "Collapse diff for src/mod-0.ts" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Expand diff for src/mod-1.ts" })).toBeDefined();

    const dirButton = screen.getByRole("button", { name: "src" });
    expect(dirButton.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(dirButton);
    expect(dirButton.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    expect(screen.getByRole("button", { name: "Collapse diff for src/mod-1.ts" })).toBeDefined();

    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    expect(screen.getByText("1 / 9 viewed")).toBeDefined();
    expect(screen.getByRole("progressbar", { name: "Files marked viewed" }).getAttribute("aria-valuenow")).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Switch to single file mode" }));
    expect(screen.getByText("File 1 of 9")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Next file" }));
    expect(screen.getByText("File 2 of 9")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Previous file" }));
    expect(screen.getByText("File 1 of 9")).toBeDefined();

    cleanup();
    render(<JobDiffs job={makeJob({ files: [] })} />);
    expect(await screen.findByText("No file diffs yet")).toBeDefined();
  });

  it("renders JobStatusNotice and JobProgress states accurately", () => {
    for (const tc of [
      { job: { status: "done" as const, errorMessage: "Partial review: 2 files timed out" }, title: "Partial review", role: "status", detail: "2 files timed out" },
      { job: { status: "superseded" as const }, title: "Superseded", role: "status" },
      { job: { status: "stopped" as const, errorMessage: "Stopped by operator" }, title: "Review stopped", role: "status", detail: "Stopped by operator" },
      { job: { status: "failed" as const, errorMessage: "Provider 503" }, title: "Review failed", role: "alert", detail: "Provider 503" },
    ]) {
      render(<JobStatusNotice job={makeJob(tc.job)} />);
      expect(screen.getByRole(tc.role)).toBeDefined();
      expect(screen.getByText(tc.title)).toBeDefined();
      if (tc.detail) expect(screen.getByText(tc.detail)).toBeDefined();
      cleanup();
    }

    const { container } = render(<JobStatusNotice job={makeJob({ status: "done" })} />);
    expect(container.innerHTML).toBe("");

    cleanup();
    render(<JobProgress job={makeJob({ status: "queued", fileCount: 3 })} />);
    expect(screen.getByText("Waiting in queue")).toBeDefined();
    expect(screen.getByRole("progressbar", { name: "Review waiting in queue" })).toBeDefined();

    cleanup();
    render(
      <JobProgress
        job={makeJob({
          status: "running",
          fileCount: 2,
          files: [
            makeFile({ id: "f1", filePath: "src/a.ts", fileStatus: "done" }),
            makeFile({ id: "f2", filePath: "src/b.ts", fileStatus: "pending" }),
          ],
        })}
      />,
    );
    expect(screen.getByText("Reviewing files")).toBeDefined();
    expect(screen.getByText("1 / 2")).toBeDefined();
    expect(screen.getByText("50%")).toBeDefined();
  });

  it("handles JobHeader stop, delete, and rerun/retry confirmation flows", async () => {
    const onStop = vi.fn();
    const onDelete = vi.fn();
    const onRerun = vi.fn();

    render(
      <MemoryRouter>
        <JobHeader job={makeJob({ status: "running" })} isRerunning={false} isStopping={false} isDeleting={false} onRerun={onRerun} onStop={onStop} onDelete={onDelete} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop review" }));
    const stopDialog = screen.getByRole("dialog");
    expect(within(stopDialog).getByText("Stop this review?")).toBeDefined();
    fireEvent.click(within(stopDialog).getByRole("button", { name: "Stop review" }));
    expect(onStop).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Delete job" }));
    const deleteDialog = screen.getByRole("dialog");
    expect(within(deleteDialog).getByText("Delete this job?")).toBeDefined();
    fireEvent.click(within(deleteDialog).getByRole("button", { name: "Delete job" }));
    expect(onDelete).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Re-run job" }));
    expect(onRerun).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.getUpdatesEmailStatus).toHaveBeenCalled());

    cleanup();
    render(
      <MemoryRouter>
        <JobHeader job={makeJob({ status: "failed" })} isRerunning={false} isStopping={false} isDeleting={false} onRerun={onRerun} onStop={onStop} onDelete={onDelete} />
      </MemoryRouter>,
    );
    expect((screen.getByRole("button", { name: "Stop review" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry job" }));
    expect(onRerun).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(api.getUpdatesEmailStatus).toHaveBeenCalledTimes(2));
  });
});
