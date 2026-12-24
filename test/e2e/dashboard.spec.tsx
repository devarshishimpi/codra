/**
 * @vitest-environment jsdom
 */
import { OverviewStats } from "@client/components/features/stats/overview-stats";
import { JobsTable } from "@client/components/shared/jobs-table";
import { JobHeader } from "@client/components/features/job-detail/job-header";
import { afterEach, expect, it, describe, vi, beforeEach } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { LandingPage } from "@client/pages/landing";
import { DashboardPage } from "@client/pages/dashboard";
import { MemoryRouter } from "react-router-dom";
import { api } from "@client/lib/api";
import { ThemeProvider } from "@codraoss/ui/theme";
import type { JobDetail, JobSummary, StatsPayload } from "@codraoss/schema";

vi.mock("@client/lib/api", () => ({
  api: {
    getSession: vi.fn(),
    getUpdatesEmailStatus: vi.fn(),
    subscribeUpdates: vi.fn(),
    getStats: vi.fn(),
    getJobs: vi.fn(),
    getRepos: vi.fn(),
    getModelConfigs: vi.fn(),
  },
}));

describe("Frontend UI Flows (JSDOM)", () => {
  beforeEach(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });

    vi.clearAllMocks();

    vi.mocked(api.getUpdatesEmailStatus).mockResolvedValue({
      status: "subscribed",
      email: "user@example.com",
      updatedAt: new Date().toISOString(),
    });

    vi.mocked(api.getRepos).mockResolvedValue({ repos: [] });

    vi.mocked(api.getModelConfigs).mockResolvedValue({
      providers: [],
      configs: [],
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the GitHub sign-in flow", async () => {
    render(
      <ThemeProvider>
        <MemoryRouter>
          <LandingPage />
        </MemoryRouter>
      </ThemeProvider>,
    );

    const signInLink = screen.getByRole("link", {
      name: /continue with github/i,
    });
    expect(signInLink.getAttribute("href")).toBe("/auth/github");
  });
  it("renders overview stats when data is provided", () => {
    const stats: StatsPayload = {
      totals: {
        jobs: 10,
        inputTokens: 500,
        outputTokens: 250,
        comments: 5,
      },
      trend: [],
      trendBucketDays: 1,
      reverts: {
        revertedJobs: 2,
        completedJobs: 10,
        revertRate: 0.2,
      },
      verdicts: [],
      models: [],
      topRepos: [],
      statuses: [],
      triggers: [],
      severities: [],
      categories: [],
      performance: {
        avgDurationMs: null,
        p95DurationMs: null,
        avgConfidence: null,
      },
    };

    render(
      <ThemeProvider>
        <OverviewStats stats={stats} />
      </ThemeProvider>,
    );

    expect(screen.getByText(/^(10|\u0661\u0660)$/)).toBeDefined();
    expect(screen.getByText(/^(500|\u0665\u0660\u0660)$/)).toBeDefined();
    expect(screen.getByText("Revert rate")).toBeDefined();
    expect(screen.getByText("20")).toBeDefined();
    expect(screen.getByText("%")).toBeDefined();
    expect(screen.getByText("2 / 10 completed")).toBeDefined();
  });

  it("renders N/A for revert rate when no completed jobs exist", () => {
    const stats: StatsPayload = {
      totals: {
        jobs: 0,
        inputTokens: 0,
        outputTokens: 0,
        comments: 0,
      },
      trend: [],
      trendBucketDays: 1,
      reverts: {
        revertedJobs: 0,
        completedJobs: 0,
        revertRate: null,
      },
      verdicts: [],
      models: [],
      topRepos: [],
      statuses: [],
      triggers: [],
      severities: [],
      categories: [],
      performance: {
        avgDurationMs: null,
        p95DurationMs: null,
        avgConfidence: null,
      },
    };

    render(
      <ThemeProvider>
        <OverviewStats stats={stats} />
      </ThemeProvider>,
    );

    expect(screen.getByText("Revert rate")).toBeDefined();
    expect(screen.getByText("N/A")).toBeDefined();
    expect(screen.getByText("0 / 0 completed")).toBeDefined();
  });

  it("displays the dashboard with stats and activity", async () => {
    vi.mocked(api.getStats).mockResolvedValue({
      stats: {
        totals: { jobs: 10, inputTokens: 500, outputTokens: 250, comments: 5 },
        trend: [],
        trendBucketDays: 1,
        reverts: {
          revertedJobs: 1,
          completedJobs: 5,
          revertRate: 0.2,
        },
        verdicts: [],
        models: [],
        topRepos: [],
        statuses: [],
        triggers: [],
        severities: [],
        categories: [],
        performance: {
          avgDurationMs: null,
          p95DurationMs: null,
          avgConfidence: null,
        },
      },
    });

    vi.mocked(api.getJobs).mockResolvedValue({
      jobs: [
        {
          id: "1",
          owner: "test-owner",
          repo: "test-repo",
          prNumber: 101,
          prTitle: "Fixing bug",
          status: "done",
          trigger: "auto",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          commentCount: 2,
          outcome: "reverted",
          revertedByPrNumber: 202,
        },
      ] as any,
      total: 1,
    });

    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Dashboard")).toBeDefined();

    expect(api.getStats).toHaveBeenCalled();
    expect(api.getJobs).toHaveBeenCalled();

    await waitFor(() => {
      expect(screen.getByText(/^(10|\u0661\u0660)$/)).toBeDefined();
      expect(screen.getByText(/^(500|\u0665\u0660\u0660)$/)).toBeDefined();
    });
    expect(screen.getByText("1 / 5 completed")).toBeDefined();
    // Rendered in both mobile and desktop layouts, hence getAllByText.
    expect(screen.getAllByText("test-owner/test-repo").length).toBeGreaterThan(
      0,
    );
    expect(screen.getByRole("link", { name: "Fixing bug" })).toBeDefined();
    expect(screen.getAllByText("Reverted").length).toBeGreaterThan(0);
    expect(
      screen.getByRole("link", { name: "Reverted" }).getAttribute("href"),
    ).toBe("https://github.com/test-owner/test-repo/pull/202");
  });

  it("renders reverted badges in JobsTable only for reverted jobs", () => {
    const baseJob: JobSummary = {
      id: "11111111-1111-4111-8111-111111111111",
      owner: "acme",
      repo: "api",
      installationId: "1",
      prNumber: 12,
      prTitle: "Reverted PR",
      prAuthor: "octocat",
      commitSha: "abcdef1234567890",
      trigger: "auto",
      status: "done",
      verdict: "approve",
      fileCount: 1,
      commentCount: 0,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      errorMessage: null,
      steps: [],
      reviewRound: 1,
      outcome: "reverted",
      revertedByPrNumber: 42,
      revertedAt: new Date().toISOString(),
    };

    const cleanJob: JobSummary = {
      ...baseJob,
      id: "22222222-2222-4222-8222-222222222222",
      prNumber: 13,
      prTitle: "Clean PR",
      outcome: null,
      revertedByPrNumber: null,
      revertedAt: null,
    };

    render(
      <MemoryRouter>
        <JobsTable jobs={[baseJob, cleanJob]} loading={false} />
      </MemoryRouter>,
    );

    const revertedBadges = screen.getAllByText("Reverted");
    // Rendered once in mobile card and once in desktop table for baseJob only.
    expect(revertedBadges).toHaveLength(2);
    for (const el of revertedBadges) {
      expect(el.closest("[title]")?.getAttribute("title")).toBe(
        "Reverted by PR #42",
      );
    }
    const prLink = screen.getByRole("link", { name: "Reverted" });
    expect(prLink.getAttribute("href")).toBe(
      "https://github.com/acme/api/pull/42",
    );

    cleanup();

    const revertedWithoutPr: JobSummary = {
      ...baseJob,
      id: "33333333-3333-4333-8333-333333333333",
      prNumber: 14,
      prTitle: "Reverted without PR",
      revertedByPrNumber: null,
    };

    render(
      <MemoryRouter>
        <JobsTable jobs={[revertedWithoutPr]} loading={false} />
      </MemoryRouter>,
    );

    const plainBadges = screen.getAllByText("Reverted");
    expect(plainBadges).toHaveLength(2);
    for (const el of plainBadges) {
      expect(el.closest("a[href*='github.com']")).toBeNull();
      expect(el.closest("[title]")?.getAttribute("title")).toBe("Reverted");
    }
    expect(screen.queryByRole("link", { name: "Reverted" })).toBeNull();
  });

  it("renders a Reverted badge with PR link in JobHeader when reverted, and plain badge when revertedByPrNumber is null", async () => {
    const revertedJob: JobDetail = {
      id: "11111111-1111-4111-8111-111111111111",
      owner: "acme",
      repo: "web",
      installationId: "1",
      prNumber: 55,
      prTitle: "Feature PR",
      prAuthor: "octocat",
      commitSha: "abcdef1234567890",
      baseSha: "1234567890abcdef",
      headRef: "feat/x",
      baseRef: "main",
      trigger: "auto",
      status: "done",
      verdict: "approve",
      fileCount: 1,
      commentCount: 0,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      errorMessage: null,
      steps: [],
      reviewRound: 1,
      summaryMarkdown: null,
      configSnapshot: null,
      reviewId: null,
      retryOfJobId: null,
      summaryModel: null,
      files: [],
      outcome: "reverted",
      revertedByPrNumber: 77,
      revertedAt: new Date().toISOString(),
    };

    render(
      <MemoryRouter>
        <JobHeader
          job={revertedJob}
          isRerunning={false}
          isStopping={false}
          isDeleting={false}
          onRerun={vi.fn()}
          onStop={vi.fn()}
          onDelete={vi.fn()}
        />
      </MemoryRouter>,
    );

    const badgeLink = screen.getByRole("link", { name: /Reverted · PR #77/i });
    expect(badgeLink.getAttribute("href")).toBe(
      "https://github.com/acme/web/pull/77",
    );
    expect(badgeLink.getAttribute("title")).toBe("Reverted by PR #77");
    await waitFor(() => {
      expect(api.getUpdatesEmailStatus).toHaveBeenCalled();
    });

    cleanup();

    render(
      <MemoryRouter>
        <JobHeader
          job={{ ...revertedJob, revertedByPrNumber: null }}
          isRerunning={false}
          isStopping={false}
          isDeleting={false}
          onRerun={vi.fn()}
          onStop={vi.fn()}
          onDelete={vi.fn()}
        />
      </MemoryRouter>,
    );

    const plainBadge = screen.getByText("Reverted");
    expect(plainBadge.closest("a")).toBeNull();
    expect(plainBadge.closest("[title]")?.getAttribute("title")).toBe(
      "Reverted",
    );
    await waitFor(() => {
      expect(api.getUpdatesEmailStatus).toHaveBeenCalledTimes(2);
    });
  });
});
