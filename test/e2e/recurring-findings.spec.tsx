/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { RepoConfigRecord } from "@codraoss/schema";
import type { AgentsMdSuggestion } from "@codraoss/schema/api";
import { RecurringFindingsPanel } from "@client/components/features/repos/recurring-findings-panel";
import { ReposPage } from "@client/pages/repos";
import { api } from "@client/lib/api";
import * as useCanModule from "@client/hooks/use-can";

vi.mock("@client/lib/api", () => ({
  api: {
    getSession: vi.fn(),
    getUpdatesEmailStatus: vi.fn(),
    subscribeUpdates: vi.fn(),
    getRepos: vi.fn(),
    getGlobalConfig: vi.fn(),
    getModelConfigs: vi.fn(),
    syncRepos: vi.fn(),
    updateRepoConfig: vi.fn(),
    getRecurringFindings: vi.fn(),
    dismissRecurringFinding: vi.fn(),
  },
}));

function makeRepo(overrides: Partial<RepoConfigRecord> = {}): RepoConfigRecord {
  return {
    installationId: "123",
    owner: "acme",
    repo: "web",
    parsedJson: {
      review: { enabled: true },
      model: { main: null, fallbacks: [], size_overrides: [] },
    } as any,
    updatedAt: "2026-12-20T00:00:00.000Z",
    lastJobCreatedAt: "2026-12-20T00:00:00.000Z",
    lastJobVerdict: "approve",
    mainModel: null,
    fallbackModels: null,
    sizeOverrides: null,
    enabled: true,
    ...overrides,
  };
}

function makeSuggestion(
  overrides: Partial<AgentsMdSuggestion> = {},
): AgentsMdSuggestion {
  return {
    clusterKey: "missing_await:missing await on fetch",
    claimType: "missing_await",
    normalizedTitle: "missing await on fetch",
    exampleTitles: ["Missing await on fetch"],
    examplePaths: ["packages/api/src/a.ts", "packages/api/src/b.ts"],
    occurrenceCount: 6,
    distinctPrCount: 4,
    markedRightCount: 1,
    markedWrongCount: 3,
    falsePositiveRate: 0.75,
    firstSeenAt: "2026-12-01T00:00:00.000Z",
    lastSeenAt: "2026-12-20T00:00:00.000Z",
    suggestionKind: "suppress_convention",
    targetDirectory: "packages/api/src",
    suggestedMarkdown:
      "- In `packages/api/src/`: Do not flag unawaited promises when fire-and-forget execution is intentional.",
    ...overrides,
  };
}

describe("Recurring findings UI flow", () => {
  const writeTextMock = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    vi.clearAllMocks();
    writeTextMock.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    vi.mocked(api.getUpdatesEmailStatus).mockResolvedValue({
      status: "subscribed",
      email: "user@example.com",
      updatedAt: new Date().toISOString(),
    });
    vi.mocked(api.getRepos).mockResolvedValue({ repos: [makeRepo()] });
    vi.mocked(api.getGlobalConfig).mockResolvedValue({
      config: { main: null, fallbacks: [], size_overrides: [] } as any,
    });
    vi.mocked(api.getModelConfigs).mockResolvedValue({
      providers: [],
      configs: [],
    });
    vi.mocked(api.dismissRecurringFinding).mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders recurring findings with stats, false-positive rate, AGENTS.md path hint, and copy state", async () => {
    const suggestion = makeSuggestion();
    vi.mocked(api.getRecurringFindings).mockResolvedValue({
      suggestions: [suggestion],
    });

    render(<RecurringFindingsPanel repos={[makeRepo()]} />);

    expect(await screen.findByText("Missing await on fetch")).toBeDefined();
    expect(screen.getByText("missing_await")).toBeDefined();
    expect(screen.getByText("Suppress convention")).toBeDefined();
    expect(screen.getByText("6 times across 4 PRs")).toBeDefined();
    expect(screen.getByText("75% false positive")).toBeDefined();
    expect(screen.getByText("3 wrong · 1 right")).toBeDefined();
    expect(screen.getByText("packages/api/src/AGENTS.md")).toBeDefined();
    expect(screen.getByText(suggestion.suggestedMarkdown)).toBeDefined();

    fireEvent.click(
      screen.getByRole("button", { name: /copy for agents\.md/i }),
    );

    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(suggestion.suggestedMarkdown);
    });
    expect(await screen.findByText("Copied")).toBeDefined();
  });

  it("optimistically dismisses a card and restores it with error alert on failure", async () => {
    const s1 = makeSuggestion();
    const s2 = makeSuggestion({
      clusterKey: "swallowed_error:swallowed catch block",
      claimType: "swallowed_error",
      normalizedTitle: "swallowed catch block",
      exampleTitles: ["Swallowed catch block"],
      falsePositiveRate: null,
      markedRightCount: 0,
      markedWrongCount: 0,
      suggestionKind: "prevent_bug",
      targetDirectory: null,
      suggestedMarkdown: "- Do not silently swallow errors in `catch` blocks.",
    });

    vi.mocked(api.getRecurringFindings).mockResolvedValue({
      suggestions: [s1, s2],
    });
    vi.mocked(api.dismissRecurringFinding)
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error("Permission denied"));

    render(<RecurringFindingsPanel repos={[makeRepo()]} />);

    expect(await screen.findByText("Missing await on fetch")).toBeDefined();
    expect(screen.getByText("Swallowed catch block")).toBeDefined();
    expect(screen.getByText("AGENTS.md")).toBeDefined();

    const dismissButtons = screen.getAllByRole("button", { name: /dismiss/i });
    fireEvent.click(dismissButtons[0]);

    await waitFor(() => {
      expect(api.dismissRecurringFinding).toHaveBeenCalledWith(
        "acme",
        "web",
        s1.clusterKey,
      );
    });
    expect(screen.queryByText("Missing await on fetch")).toBeNull();
    expect(screen.getByText("Swallowed catch block")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /dismiss/i }));

    expect(await screen.findByText("Permission denied")).toBeDefined();
    expect(screen.getByText("Swallowed catch block")).toBeDefined();
  });

  it("disables dismiss when user lacks repos.config.write", async () => {
    vi.spyOn(useCanModule, "useCan").mockReturnValue(false);
    vi.mocked(api.getRecurringFindings).mockResolvedValue({
      suggestions: [makeSuggestion()],
    });

    render(<RecurringFindingsPanel repos={[makeRepo()]} />);

    expect(await screen.findByText("Missing await on fetch")).toBeDefined();
    const dismissButton = screen.getByRole("button", {
      name: /dismiss/i,
    }) as HTMLButtonElement;
    expect(dismissButton.disabled).toBe(true);
    fireEvent.click(dismissButton);
    expect(api.dismissRecurringFinding).not.toHaveBeenCalled();
  });

  it("renders empty and error states cleanly and allows retrying", async () => {
    vi.mocked(api.getRecurringFindings)
      .mockRejectedValueOnce(new Error("Database unavailable"))
      .mockResolvedValueOnce({ suggestions: [] });

    render(<RecurringFindingsPanel repos={[makeRepo()]} />);

    expect(
      await screen.findByText("Couldn't load recurring findings"),
    ).toBeDefined();
    expect(screen.getByText("Database unavailable")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("No recurring findings")).toBeDefined();
    expect(api.getRecurringFindings).toHaveBeenCalledTimes(2);
  });

  it("opens the Recurring Findings tab from ReposPage", async () => {
    vi.mocked(api.getRecurringFindings).mockResolvedValue({
      suggestions: [makeSuggestion()],
    });

    render(
      <MemoryRouter>
        <ReposPage />
      </MemoryRouter>,
    );

    const insightsTab = await screen.findByRole("tab", {
      name: /recurring findings/i,
    });
    fireEvent.click(insightsTab);

    expect(await screen.findByText("Missing await on fetch")).toBeDefined();
    expect(api.getRecurringFindings).toHaveBeenCalledWith("acme", "web", {
      days: 30,
      minOccurrences: 3,
      minPrs: 2,
    });
  });

  it("calls recurring findings API client helpers with encoded segments and CSRF header", async () => {
    const actualApi = await vi.importActual<typeof import("@client/lib/api")>(
      "@client/lib/api",
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ suggestions: [makeSuggestion()] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const listRes = await actualApi.api.getRecurringFindings("acme", "web", {
      days: 14,
      minOccurrences: 4,
      minPrs: 2,
    });
    expect(listRes.suggestions).toHaveLength(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/api/repos/acme/web/recurring-findings?days=14&minOccurrences=4&minPrs=2",
    );

    const dismissRes = await actualApi.api.dismissRecurringFinding(
      "acme",
      "web",
      "missing_await:missing await on fetch",
    );
    expect(dismissRes).toEqual({ ok: true });
    const [dismissUrl, dismissInit] = fetchMock.mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect(dismissUrl).toBe(
      "/api/repos/acme/web/recurring-findings/missing_await%3Amissing%20await%20on%20fetch/dismiss",
    );
    expect(dismissInit.method).toBe("POST");
    expect(new Headers(dismissInit.headers).get("x-requested-with")).toBe(
      "XMLHttpRequest",
    );
  });
});
