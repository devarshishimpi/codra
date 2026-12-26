import { expect, test, type Page, type Route } from "@playwright/test";
import {
  defaultRepoConfig,
  type JobDetail,
  type RepoConfigRecord,
} from "@codraoss/schema";
import {
  detailJob,
  detailJobId,
  globalModelFixture,
  jobDiffFixture,
  jobSummaries,
  modelsFixture,
  repoFixture,
  statsFixture,
} from "./fixtures";

const e2eCode = "codra-e2e-code";
const runningJobId = "00000000-0000-4000-8000-000000000102";
const multiFileJobId = "00000000-0000-4000-8000-000000000103";

const firstSummaryJob: JobDetail = {
  ...detailJob,
  id: jobSummaries[0].id,
  owner: jobSummaries[0].owner,
  repo: jobSummaries[0].repo,
  prNumber: jobSummaries[0].prNumber,
  prTitle: jobSummaries[0].prTitle,
  prAuthor: jobSummaries[0].prAuthor,
  commitSha: jobSummaries[0].commitSha,
};

const runningJob: JobDetail = {
  ...detailJob,
  id: runningJobId,
  prNumber: 143,
  prTitle: "Refactor webhook signature verification",
  status: "running",
  verdict: null,
  fileCount: 2,
  commentCount: 0,
  finishedAt: null,
  summaryMarkdown: null,
  overallCorrectness: null,
  overallConfidenceScore: null,
  files: [
    { ...detailJob.files[0], id: "00000000-0000-4000-8000-000000000302", jobId: runningJobId, filePath: "src/lib/webhook.ts", fileStatus: "done", parsedComments: [] },
    { ...detailJob.files[0], id: "00000000-0000-4000-8000-000000000303", jobId: runningJobId, filePath: "src/lib/signature.ts", fileStatus: "pending", parsedComments: [], verdict: null, fileSummary: null },
  ],
};

const multiFileJob: JobDetail = {
  ...detailJob,
  id: multiFileJobId,
  prNumber: 144,
  prTitle: "Add multi-file diff navigation",
  fileCount: 2,
  commentCount: 1,
  files: [
    { ...detailJob.files[0], id: "00000000-0000-4000-8000-000000000304", jobId: multiFileJobId, filePath: "src/components/AccountMenu.tsx" },
    { ...detailJob.files[0], id: "00000000-0000-4000-8000-000000000305", jobId: multiFileJobId, filePath: "src/utils/permissions.ts", parsedComments: [], verdict: "approve", fileSummary: "Permission helper looks correct." },
  ],
};

const multiFileDiffsFixture = {
  diffs: {
    ...jobDiffFixture.diffs,
    "src/utils/permissions.ts": [
      "diff --git a/src/utils/permissions.ts b/src/utils/permissions.ts",
      "index 3333333..4444444 100644",
      "--- a/src/utils/permissions.ts",
      "+++ b/src/utils/permissions.ts",
      "@@ -1,3 +1,5 @@",
      " export function hasPermission(perms: string[], key: string) {",
      "+  if (!key) return false;",
      "   return perms.includes(key);",
      " }",
    ].join("\n"),
  },
};

const secondaryRepoFixture: RepoConfigRecord = {
  installationId: "1001",
  owner: "acme",
  repo: "api-service",
  parsedJson: defaultRepoConfig,
  updatedAt: "2026-11-18T10:05:00.000Z",
  lastJobCreatedAt: "2026-11-18T09:00:00.000Z",
  lastJobVerdict: "comment",
  mainModel: "gpt-4.1-mini",
  fallbackModels: [],
  sizeOverrides: [],
  enabled: false,
};

interface MockOptions {
  failJobsOnce?: boolean;
  failReposOnce?: boolean;
  failStatsOnce?: boolean;
  multipleRepos?: boolean;
}

function fulfillJson(route: Route, body: unknown, headers?: Record<string, string>, status = 200) {
  return route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(body) });
}

// Note: auth/mock setup intentionally mirrors dashboard-flows.spec.ts to avoid modifying
// existing specs in this PR; both can share a helper module in a follow-up.
async function installApiMocks(page: Page, options: MockOptions = {}) {
  const repos = options.multipleRepos
    ? [structuredClone(repoFixture), structuredClone(secondaryRepoFixture)]
    : [structuredClone(repoFixture)];
  const jobsById: Record<string, JobDetail> = {
    [detailJobId]: detailJob,
    [jobSummaries[0].id]: firstSummaryJob,
    [runningJobId]: runningJob,
    [multiFileJobId]: multiFileJob,
  };
  const diffsById: Record<string, { diffs: Record<string, string> }> = {
    [detailJobId]: jobDiffFixture,
    [multiFileJobId]: multiFileDiffsFixture,
  };
  let jobsFail = options.failJobsOnce ? 1 : 0;
  let reposFail = options.failReposOnce ? 1 : 0;
  let statsFail = options.failStatsOnce ? 1 : 0;

  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const { pathname, searchParams } = new URL(req.url());
    const method = req.method();
    if (pathname === "/api/auth/session") return route.continue();

    if (pathname === "/api/jobs" && method === "GET") {
      if (jobsFail-- > 0) return fulfillJson(route, { error: "Temporary jobs outage" }, undefined, 500);
      let jobs = [...jobSummaries];
      const search = searchParams.get("search")?.toLowerCase();
      const status = searchParams.get("status");
      const verdict = searchParams.get("verdict");
      if (search) jobs = jobs.filter((j) => `${j.prTitle ?? ""} ${j.owner}/${j.repo} #${j.prNumber}`.toLowerCase().includes(search));
      if (status) jobs = jobs.filter((j) => j.status === status);
      if (verdict) jobs = jobs.filter((j) => j.verdict === verdict);
      const offset = Number(searchParams.get("offset") ?? 0);
      const limit = Number(searchParams.get("limit") ?? 20);
      return fulfillJson(route, { jobs: jobs.slice(offset, offset + limit), total: jobs.length });
    }

    const detailMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (detailMatch && method === "GET") {
      const target = jobsById[detailMatch[1]];
      if (!target) return fulfillJson(route, { error: "Job not found" }, undefined, 404);
      return fulfillJson(route, { job: target }, { etag: `"e2e-${target.id}"` });
    }
    const diffsMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/diffs$/);
    if (diffsMatch && method === "GET") return fulfillJson(route, diffsById[diffsMatch[1]] ?? { diffs: {} });
    const stopMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/stop$/);
    if (stopMatch && method === "POST") {
      if (jobsById[stopMatch[1]]) jobsById[stopMatch[1]] = { ...jobsById[stopMatch[1]], status: "stopped" };
      return fulfillJson(route, { ok: true });
    }
    if (/^\/api\/jobs\/[^/]+\/rerun$/.test(pathname) && method === "POST") return fulfillJson(route, { job: detailJob }, undefined, 202);
    if (/^\/api\/jobs\/[^/]+$/.test(pathname) && method === "DELETE") return fulfillJson(route, { ok: true });

    if (pathname === "/api/stats" && method === "GET") {
      if (statsFail-- > 0) return fulfillJson(route, { error: "Temporary stats outage" }, undefined, 500);
      return fulfillJson(route, { stats: statsFixture });
    }
    if (pathname === "/api/auth/updates-email" && method === "GET") {
      return fulfillJson(route, { status: "subscribed", email: "codra-e2e@example.invalid", updatedAt: "2026-11-18T10:00:00.000Z" });
    }
    if (pathname === "/api/repos" && method === "GET") {
      if (reposFail-- > 0) return fulfillJson(route, { error: "Temporary repos outage" }, undefined, 500);
      return fulfillJson(route, { repos });
    }
    if (pathname === "/api/models" && method === "GET") return fulfillJson(route, modelsFixture);
    if (pathname === "/api/models/global" && method === "GET") return fulfillJson(route, globalModelFixture);
    if (pathname.includes("/recurring-findings") && method === "GET") return fulfillJson(route, { findings: [], total: 0 });
    if (/^\/api\/repos\/[^/]+\/[^/]+\/config$/.test(pathname) && method === "PATCH") return fulfillJson(route, { ok: true });

    return fulfillJson(route, { error: `Unmocked E2E endpoint: ${method} ${pathname}` }, undefined, 501);
  });
}

async function openAuthenticatedPage(page: Page, path: string, options?: MockOptions) {
  await installApiMocks(page, options);
  await page.goto("/");
  const authStart = await page.request.get(new URL("/auth/github", page.url()).toString(), { maxRedirects: 0 });
  expect(authStart.status()).toBe(302);
  const state = new URL(authStart.headers().location!).searchParams.get("state");
  expect(state).toBeTruthy();
  await page.goto(`/auth/github/callback?code=${e2eCode}&state=${encodeURIComponent(state!)}`);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto(path);
}

test.describe("Codra UI interactions", () => {
  test("navigates from dashboard to jobs list, into job detail, and back via breadcrumb", async ({ page }) => {
    await openAuthenticatedPage(page, "/dashboard");
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await page.getByRole("link", { name: "View all" }).click();
    await expect(page).toHaveURL(/\/jobs$/);

    await page.getByRole("link", { name: "Harden dashboard authorization" }).click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${jobSummaries[0].id}$`));
    await expect(page.getByRole("heading", { name: "Harden dashboard authorization" })).toBeVisible();

    await page.getByRole("link", { name: "Jobs", exact: true }).click();
    await expect(page).toHaveURL(/\/jobs$/);
  });

  test("filters jobs by verdict, changes rows per page, and renders empty state for unmatched search", async ({ page }) => {
    await openAuthenticatedPage(page, "/jobs");

    const commentReq = page.waitForRequest((r) => {
      const u = new URL(r.url());
      return u.pathname === "/api/jobs" && u.searchParams.get("verdict") === "comment";
    });
    await page.getByRole("button", { name: "Filter by verdict" }).click();
    await page.getByRole("option", { name: "Comment" }).click();
    await commentReq;
    await expect(page.getByRole("link", { name: "Update dashboard module 3" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Harden dashboard authorization" })).toHaveCount(0);

    const resetReq = page.waitForRequest((r) => {
      const u = new URL(r.url());
      return u.pathname === "/api/jobs" && !u.searchParams.has("verdict");
    });
    await page.getByRole("button", { name: "Filter by verdict" }).click();
    await page.getByRole("option", { name: "All verdicts" }).click();
    await resetReq;

    const sizeReq = page.waitForRequest((r) => {
      const u = new URL(r.url());
      return u.pathname === "/api/jobs" && u.searchParams.get("limit") === "20" && u.searchParams.get("offset") === "0";
    });
    await page.getByRole("button", { name: "Rows per page" }).click();
    await page.getByRole("option", { name: "20" }).click();
    await sizeReq;
    await expect(page.getByText("1-12")).toBeVisible();
    await expect(page.getByText("1 / 1")).toBeVisible();

    const emptyReq = page.waitForRequest((r) => {
      const u = new URL(r.url());
      return u.pathname === "/api/jobs" && u.searchParams.get("search") === "no-such-pr-xyz";
    });
    await page.getByRole("textbox", { name: "Search jobs by title or number" }).fill("no-such-pr-xyz");
    await emptyReq;
    await expect(page.getByText("No jobs yet")).toBeVisible();
  });

  test("interacts with job detail tabs, findings grouping, and multi-file diff viewer controls", async ({ page }) => {
    await openAuthenticatedPage(page, `/jobs/${multiFileJobId}`);
    const overviewTab = page.getByRole("tab", { name: "Overview" });
    const filesTab = page.getByRole("tab", { name: "Files changed" });
    await expect(overviewTab).toHaveAttribute("aria-selected", "true");
    await expect(filesTab).toHaveAttribute("aria-selected", "false");

    await page.locator("details > summary").filter({ hasText: "src/components/AccountMenu.tsx" }).click();
    await expect(page.getByText("Inline comments (1)")).toBeVisible();
    await page.getByRole("tab", { name: "Severity" }).click();
    await expect(
      page.getByRole("article").filter({ hasText: "Check authorization before opening the menu" }).locator(".severity-tag", { hasText: "P1" }),
    ).toBeVisible();

    await filesTab.click();
    await expect(filesTab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("0 / 2 viewed")).toBeVisible();
    await expect(page.getByText("if (!canOpen) return null;")).toBeVisible();
    await expect(page.getByText("if (!key) return false;")).toBeVisible();

    const accountMenuPanel = page.locator("div.ui-panel").filter({
      has: page.getByRole("button", { name: "Collapse diff for src/components/AccountMenu.tsx" }),
    });
    await accountMenuPanel.locator("label", { hasText: "Viewed" }).click();
    await expect(page.getByText("1 / 2 viewed")).toBeVisible();
    await expect(page.getByRole("progressbar", { name: "Files marked viewed" })).toHaveAttribute("aria-valuenow", "1");

    await page.getByRole("button", { name: "Collapse all" }).click();
    await expect(page.getByRole("button", { name: "Expand diff for src/utils/permissions.ts" })).toBeVisible();
    await page.getByRole("button", { name: "Expand all" }).click();
    await expect(page.getByRole("button", { name: "Collapse diff for src/utils/permissions.ts" })).toBeVisible();
  });

  test("handles running job progress bar, stop confirmation dialog, and delete dialog cancel", async ({ page }) => {
    await openAuthenticatedPage(page, `/jobs/${runningJobId}`);
    await expect(page.getByText("Reviewing files")).toBeVisible();
    await expect(page.getByText("1 / 2")).toBeVisible();
    await expect(page.getByRole("progressbar", { name: "File review progress" })).toHaveAttribute("aria-valuenow", "50");

    let deleteCalled = false;
    page.on("request", (req) => {
      if (req.method() === "DELETE" && req.url().includes(runningJobId)) deleteCalled = true;
    });
    await page.getByRole("button", { name: "Delete job" }).click();
    const deleteDialog = page.getByRole("dialog");
    await expect(deleteDialog.getByText("Delete this job?")).toBeVisible();
    await deleteDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(deleteDialog).toHaveCount(0);
    expect(deleteCalled).toBe(false);

    const stopRes = page.waitForResponse((res) => res.request().method() === "POST" && new URL(res.url()).pathname === `/api/jobs/${runningJobId}/stop`);
    await page.getByRole("button", { name: "Stop review" }).click();
    const stopDialog = page.getByRole("dialog");
    await expect(stopDialog.getByText("Stop this review?")).toBeVisible();
    await stopDialog.getByRole("button", { name: "Stop review" }).click();
    expect((await stopRes).status()).toBe(200);
    await expect(stopDialog).toHaveCount(0);
    await expect(page.getByRole("status").getByText("Review stopped")).toBeVisible();
  });

  test("searches repositories and switches to Recurring Findings tab", async ({ page }) => {
    await openAuthenticatedPage(page, "/repos", { multipleRepos: true });
    await expect(page.getByText("acme/web-app")).toBeVisible();
    await expect(page.getByText("acme/api-service")).toBeVisible();

    const search = page.getByRole("textbox", { name: "Search repositories" });
    await search.fill("api-service");
    await expect(page.getByText("acme/api-service")).toBeVisible();
    await expect(page.getByText("acme/web-app")).toHaveCount(0);

    await search.fill("");
    await expect(page.getByText("acme/web-app")).toBeVisible();
    const recurringTab = page.getByRole("tab", { name: "Recurring Findings" });
    await recurringTab.click();
    await expect(recurringTab).toHaveAttribute("aria-selected", "true");
  });

  test("surfaces API errors and recovers cleanly via retry on jobs, repos, and stats pages", async ({ page }) => {
    await openAuthenticatedPage(page, "/jobs", { failJobsOnce: true, failReposOnce: true, failStatsOnce: true });
    await expect(page.getByText("Couldn't load jobs")).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByRole("link", { name: "Harden dashboard authorization" })).toBeVisible();

    await page.goto("/repos");
    await expect(page.getByText("Couldn't load repositories")).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByText("acme/web-app")).toBeVisible();

    await page.goto("/stats");
    await expect(page.getByText("Couldn't load stats")).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByText("Review Flow")).toBeVisible();
  });

  test("refreshes dashboard data and toggles theme with persistence", async ({ page }) => {
    await openAuthenticatedPage(page, "/dashboard");
    await expect(page.getByText("Total reviews")).toBeVisible();
    await expect(page.getByRole("link", { name: "Harden dashboard authorization" })).toBeVisible();

    const statsRefresh = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/stats");
    const jobsRefresh = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/jobs");
    await page.getByRole("button", { name: "Refresh" }).click();
    const [statsRes, jobsRes] = await Promise.all([statsRefresh, jobsRefresh]);
    expect(statsRes.status()).toBe(200);
    expect(jobsRes.status()).toBe(200);

    const root = page.locator("html");
    const initialTheme = await root.getAttribute("data-theme");
    await page.locator("aside").getByRole("button", { name: "Toggle theme" }).click();
    await expect.poll(() => root.getAttribute("data-theme")).not.toBe(initialTheme);
    const toggledTheme = await root.getAttribute("data-theme");
    expect(["light", "dark"]).toContain(toggledTheme);
    expect(await page.evaluate(() => localStorage.getItem("codra-theme"))).toBe(toggledTheme);

    await page.reload();
    await expect(root).toHaveAttribute("data-theme", toggledTheme!);
  });
});
