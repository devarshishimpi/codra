/**
 * @vitest-environment jsdom
 */
import { OverviewStats } from "@client/components/features/stats/overview-stats";
import { JobsTable } from "@client/components/shared/jobs-table";
import { JobHeader } from "@client/components/features/job-detail/job-header";
import { JobMetaCards } from "@client/components/features/job-detail/job-meta-cards";
import { defaultRepoConfig, type JobDetail, type JobSummary } from "@codraoss/schema";
import { expect, it, describe, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { LandingPage } from "@client/pages/landing";
import { DashboardPage } from "@client/pages/dashboard";
import { MemoryRouter } from "react-router-dom";
import { api } from "@client/lib/api";
import { ThemeProvider } from "@codraoss/ui/theme";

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
    const stats = {
      totals: {
        jobs: 10,
        inputTokens: 500,
        outputTokens: 250,
        comments: 5,
      },
      trend: [],
      trendBucketDays: 1,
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
  });
  it("displays the dashboard with stats and activity", async () => {
    vi.mocked(api.getStats).mockResolvedValue({
      stats: {
        totals: { jobs: 10, inputTokens: 500, outputTokens: 250, comments: 5 },
        trend: [],
        trendBucketDays: 1,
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
    // Rendered in both mobile and desktop layouts, hence getAllByText.
    expect(screen.getAllByText("test-owner/test-repo").length).toBeGreaterThan(
      0,
    );
    expect(screen.getByRole("link", { name: "Fixing bug" })).toBeDefined();
  });

  describe("Review round display (#214)", () => {
    const baseSummary: JobSummary = {
      id: "00000000-0000-4000-8000-000000000001",
      owner: "acme",
      repo: "web-app",
      installationId: "1001",
      prNumber: 42,
      prTitle: "Update handler",
      prAuthor: "octocat",
      commitSha: "abcdef1234567890abcdef1234567890abcdef12",
      trigger: "auto",
      status: "done",
      verdict: "approve",
      fileCount: 2,
      commentCount: 0,
      totalInputTokens: 1000,
      totalOutputTokens: 300,
      createdAt: "2026-11-18T10:00:00.000Z",
      updatedAt: "2026-11-18T10:05:00.000Z",
      startedAt: "2026-11-18T10:00:00.000Z",
      finishedAt: "2026-11-18T10:05:00.000Z",
      errorMessage: null,
      steps: [],
      configSnapshot: null,
      retryOfJobId: null,
      reviewRound: 1,
    };

    const baseDetail: JobDetail = {
      ...baseSummary,
      baseSha: "1111111111111111111111111111111111111111",
      headRef: "feat/rounds",
      baseRef: "main",
      summaryMarkdown: "Looks good.",
      configSnapshot: null,
      reviewId: 10,
      retryOfJobId: null,
      summaryModel: "gpt-4o-mini",
      files: [],
    };

    it("omits compact round badge for round 1 and shows R{n} for multi-round rows in JobsTable", () => {
      const jobs: JobSummary[] = [
        { ...baseSummary, id: "00000000-0000-4000-8000-000000000001", prNumber: 10, reviewRound: 1 },
        { ...baseSummary, id: "00000000-0000-4000-8000-000000000002", prNumber: 11, reviewRound: 2 },
        { ...baseSummary, id: "00000000-0000-4000-8000-000000000003", prNumber: 12, reviewRound: 4 },
      ];

      render(
        <MemoryRouter>
          <JobsTable jobs={jobs} loading={false} />
        </MemoryRouter>,
      );

      expect(screen.queryByText("R1")).toBeNull();

      const r2Badges = screen.getAllByText("R2");
      expect(r2Badges.length).toBeGreaterThan(0);
      for (const badge of r2Badges) {
        expect(badge.getAttribute("data-convergence-warning")).toBeNull();
      }

      const r4Badges = screen.getAllByText("R4");
      expect(r4Badges.length).toBeGreaterThan(0);
      for (const badge of r4Badges) {
        expect(badge.getAttribute("data-convergence-warning")).toBe("true");
        expect(badge.className).toContain("text-warning");
      }
    });

    it("shows Round {n} in JobHeader and JobMetaCards without warning when within cap", () => {
      render(
        <MemoryRouter>
          <JobHeader
            job={{ ...baseDetail, reviewRound: 1 }}
            isRerunning={false}
            isStopping={false}
            isDeleting={false}
            onRerun={vi.fn()}
            onStop={vi.fn()}
            onDelete={vi.fn()}
          />
          <JobMetaCards job={{ ...baseDetail, reviewRound: 1 }} />
        </MemoryRouter>,
      );

      const badges = screen.getAllByText("Round 1");
      expect(badges).toHaveLength(2);
      for (const textEl of badges) {
        const pill = textEl.closest("span[title]");
        expect(pill?.getAttribute("data-convergence-warning")).toBeNull();
      }
    });

    it("shows Round {n} of {max} when max_review_rounds is configured and warns when past cap", () => {
      const configWithCap = {
        ...defaultRepoConfig,
        review: {
          ...defaultRepoConfig.review,
          max_review_rounds: 2,
        },
      } as JobDetail["configSnapshot"];

      const jobPastCap: JobDetail = {
        ...baseDetail,
        reviewRound: 3,
        configSnapshot: configWithCap,
      };

      render(
        <MemoryRouter>
          <JobHeader
            job={jobPastCap}
            isRerunning={false}
            isStopping={false}
            isDeleting={false}
            onRerun={vi.fn()}
            onStop={vi.fn()}
            onDelete={vi.fn()}
          />
          <JobMetaCards job={jobPastCap} />
        </MemoryRouter>,
      );

      const badges = screen.getAllByText("Round 3 of 2");
      expect(badges).toHaveLength(2);
      for (const textEl of badges) {
        const pill = textEl.closest("span[title]");
        expect(pill?.getAttribute("data-convergence-warning")).toBe("true");
        expect(pill?.className).toContain("bg-warning-bg");
        expect(pill?.className).toContain("text-warning");
      }
    });
  });
});
