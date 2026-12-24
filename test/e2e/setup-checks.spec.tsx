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
import type { SetupChecksResponse } from "@codraoss/schema/api";
import {
  redactSensitiveText,
  SetupChecksSection,
} from "@client/components/features/settings/setup-checks-section";
import { SettingsPage } from "@client/pages/settings";
import { api } from "@client/lib/api";
import * as useCanModule from "@client/hooks/use-can";

vi.mock("@client/lib/api", () => ({
  api: {
    getSession: vi.fn(),
    getUpdatesEmailStatus: vi.fn(),
    subscribeUpdates: vi.fn(),
    getModelConfigs: vi.fn(),
    getGlobalConfig: vi.fn(),
    getReviewSettings: vi.fn(),
    refreshModelCatalog: vi.fn(),
    runSetupChecks: vi.fn(),
  },
}));

function makeResponse(overrides: Partial<SetupChecksResponse> = {}): SetupChecksResponse {
  const ts = "2026-12-21T20:00:00.000Z";
  return {
    runtime: "node",
    checkedAt: ts,
    overallStatus: "passed",
    checks: [
      { id: "github_app", label: "GitHub App", status: "passed", explanation: "GitHub App credentials verified with GitHub API (2 installation(s) accessible).", nextStep: "No action needed.", checkedAt: ts, durationMs: 42 },
      { id: "webhook", label: "Webhook Delivery", status: "passed", explanation: "Webhook secret is configured and 3 webhook delivery(s) found.", nextStep: "No action needed.", checkedAt: ts, durationMs: 18 },
      { id: "model_providers", label: "Model Providers", status: "passed", explanation: "Verified credentials for enabled model provider(s): OpenAI.", nextStep: "No action needed.", checkedAt: ts, durationMs: 95 },
      { id: "queue_worker", label: "Queue & Worker", status: "passed", explanation: "Redis and BullMQ worker are active.", nextStep: "No action needed.", checkedAt: ts, durationMs: 12 },
      { id: "postgres", label: "PostgreSQL", status: "passed", explanation: "PostgreSQL connection succeeded (9ms).", nextStep: "No action needed.", checkedAt: ts, durationMs: 9 },
    ],
    ...overrides,
  };
}

describe("Setup checks UI flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("__APP_VERSION__", "0.10.0");

    vi.mocked(api.getUpdatesEmailStatus).mockResolvedValue({
      status: "subscribed",
      email: "user@example.com",
      updatedAt: new Date().toISOString(),
    });
    vi.mocked(api.getModelConfigs).mockResolvedValue({
      providers: [],
      configs: [],
    });
    vi.mocked(api.getGlobalConfig).mockResolvedValue({
      config: { strategy: "single", primary: null, fallbacks: [] } as any,
    });
    vi.mocked(api.getReviewSettings).mockResolvedValue({
      settings: {
        concurrencyLevel: "medium",
        maxComments: 20,
        maxFiles: 50,
      },
    });
    vi.mocked(api.refreshModelCatalog).mockResolvedValue({
      providers: [],
      configs: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("renders in Settings without auto-running or polling, and runs only on user click", async () => {
    vi.mocked(api.runSetupChecks).mockResolvedValue(makeResponse());

    render(
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Setup checks")).toBeDefined();
    expect(
      screen.getByText(/PostgreSQL is checked only when started by the operator/i),
    ).toBeDefined();
    expect(screen.getAllByText("Not run")).toHaveLength(5);
    expect(api.runSetupChecks).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /run setup checks/i }));

    await waitFor(() => {
      expect(api.runSetupChecks).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("All setup checks passed")).toBeDefined();
  });

  it("shows loading state while checks are running and ignores duplicate clicks", async () => {
    let resolveRun!: (value: SetupChecksResponse) => void;
    const pending = new Promise<SetupChecksResponse>((resolve) => {
      resolveRun = resolve;
    });
    vi.mocked(api.runSetupChecks).mockReturnValue(pending);

    render(<SetupChecksSection />);

    const button = screen.getByRole("button", { name: /run setup checks/i });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(api.runSetupChecks).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toBeDefined();
    expect(screen.getAllByText("Running setup checks…").length).toBeGreaterThan(
      0,
    );
    expect((button as HTMLButtonElement).disabled).toBe(true);

    resolveRun(makeResponse());

    expect(await screen.findByText("All setup checks passed")).toBeDefined();
    expect(
      (
        screen.getByRole("button", {
          name: /re-run setup checks/i,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it("displays passed, failed, and unavailable checks with explanations and next steps", async () => {
    vi.mocked(api.runSetupChecks).mockResolvedValue(
      makeResponse({
        overallStatus: "failed",
        checks: [
          {
            id: "github_app",
            label: "GitHub App",
            status: "passed",
            explanation: "GitHub App credentials verified with GitHub API.",
            nextStep: "No action needed.",
            checkedAt: "2026-12-21T20:00:00.000Z",
            durationMs: 25,
          },
          {
            id: "webhook",
            label: "Webhook Delivery",
            status: "unavailable",
            explanation:
              "Webhook secret is configured, but no webhook deliveries have been recorded yet.",
            nextStep:
              "Confirm your GitHub App webhook URL is set to https://codra.example/webhook.",
            checkedAt: "2026-12-21T20:00:00.000Z",
            durationMs: 14,
          },
          {
            id: "model_providers",
            label: "Model Providers",
            status: "failed",
            explanation:
              "Model provider check failed for: OpenAI (authentication failed (HTTP 401)).",
            nextStep:
              "Update the failing provider API key in Model Settings or verify LLM_CONFIG_ENCRYPTION_KEY.",
            checkedAt: "2026-12-21T20:00:00.000Z",
            durationMs: 88,
          },
          {
            id: "queue_worker",
            label: "Queue & Worker",
            status: "unavailable",
            explanation:
              "Queue and worker verification is unavailable in this runtime.",
            nextStep:
              "Run Codra with a Cloudflare Worker or Node/BullMQ adapter to inspect queue and worker status.",
            checkedAt: "2026-12-21T20:00:00.000Z",
            durationMs: 0,
          },
          {
            id: "postgres",
            label: "PostgreSQL",
            status: "failed",
            explanation: "PostgreSQL connection check failed (57P03).",
            nextStep:
              "Wait a few seconds for the database to finish starting and run the check again.",
            checkedAt: "2026-12-21T20:00:00.000Z",
            durationMs: 502,
          },
        ],
      }),
    );

    render(<SetupChecksSection />);
    fireEvent.click(screen.getByRole("button", { name: /run setup checks/i }));

    expect(
      await screen.findByText("One or more setup checks failed"),
    ).toBeDefined();
    expect(screen.getByText(/1 passed · 2 failed · 2 unavailable/)).toBeDefined();
    expect(screen.getByText("Passed")).toBeDefined();
    expect(screen.getAllByText("Failed")).toHaveLength(2);
    expect(screen.getAllByText("Unavailable")).toHaveLength(2);

    expect(
      screen.getByText(
        "Update the failing provider API key in Model Settings or verify LLM_CONFIG_ENCRYPTION_KEY.",
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        "Wait a few seconds for the database to finish starting and run the check again.",
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        "Confirm your GitHub App webhook URL is set to https://codra.example/webhook.",
      ),
    ).toBeDefined();
    expect(screen.queryByText("No action needed.")).toBeNull();
  });

  it("displays an unavailable overall summary when no checks fail but some are unavailable", async () => {
    vi.mocked(api.runSetupChecks).mockResolvedValue(
      makeResponse({
        runtime: "cloudflare-worker",
        overallStatus: "unavailable",
        checks: [
          {
            id: "github_app",
            label: "GitHub App",
            status: "passed",
            explanation: "GitHub App credentials verified.",
            nextStep: "No action needed.",
            checkedAt: "2026-12-21T20:00:00.000Z",
            durationMs: 31,
          },
          {
            id: "queue_worker",
            label: "Queue & Worker",
            status: "unavailable",
            explanation: "Queue binding probe is unavailable.",
            nextStep: "Verify REVIEW_QUEUE binding in wrangler.jsonc.",
            checkedAt: "2026-12-21T20:00:00.000Z",
            durationMs: 1,
          },
        ],
      }),
    );

    render(<SetupChecksSection />);
    fireEvent.click(screen.getByRole("button", { name: /run setup checks/i }));

    expect(
      await screen.findByText("Some setup checks are unavailable"),
    ).toBeDefined();
    expect(screen.getByText(/Runtime: Cloudflare Worker/)).toBeDefined();
    expect(screen.getByText("Unavailable")).toBeDefined();
  });

  it("handles API errors cleanly and allows manual retry without background polling", async () => {
    vi.mocked(api.runSetupChecks)
      .mockRejectedValueOnce(new Error("Rate limit exceeded; retry later."))
      .mockResolvedValueOnce(makeResponse());

    render(<SetupChecksSection />);
    fireEvent.click(screen.getByRole("button", { name: /run setup checks/i }));

    expect(await screen.findByText("Couldn't run setup checks")).toBeDefined();
    expect(screen.getByText("Rate limit exceeded; retry later.")).toBeDefined();
    expect(api.runSetupChecks).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("All setup checks passed")).toBeDefined();
    expect(api.runSetupChecks).toHaveBeenCalledTimes(2);
  });

  it("never renders credentials or secret values from details or error strings", async () => {
    vi.mocked(api.runSetupChecks).mockResolvedValue(
      makeResponse({
        overallStatus: "failed",
        checks: [
          {
            id: "postgres",
            label: "PostgreSQL",
            status: "failed",
            explanation:
              "Connection failed for postgres://dbuser:super-secret-pw@db.internal:5432/codra with token sk-supersecret1234567890",
            nextStep: "Verify DATABASE_URL without pasting secrets.",
            checkedAt: "2026-12-21T20:00:00.000Z",
            durationMs: 12,
            details: {
              apiKey: "sk-hidden-detail-key",
              databaseUrl: "postgres://user:hiddenpass@host/db",
            },
          },
        ],
      }),
    );

    const { container } = render(<SetupChecksSection />);
    fireEvent.click(screen.getByRole("button", { name: /run setup checks/i }));

    expect(
      await screen.findByText("One or more setup checks failed"),
    ).toBeDefined();

    const text = container.textContent ?? "";
    expect(text).not.toContain("super-secret-pw");
    expect(text).not.toContain("sk-supersecret1234567890");
    expect(text).not.toContain("sk-hidden-detail-key");
    expect(text).not.toContain("hiddenpass");
    expect(text).toContain("[redacted]");
  });

  it("calls POST /api/setup-checks in the real API client without exposing secrets", async () => {
    const actualApi = await vi.importActual<typeof import("@client/lib/api")>(
      "@client/lib/api",
    );
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeResponse()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await actualApi.api.runSetupChecks(["postgres"]);

    expect(response.overallStatus).toBe("passed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/setup-checks");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ checks: ["postgres"] }));
    const headers = new Headers(init.headers);
    expect(headers.get("x-requested-with")).toBe("XMLHttpRequest");
  });

  it("disables setup checks when permission is denied and renders empty-checks and invalid-timestamp fallbacks", async () => {
    const canSpy = vi.spyOn(useCanModule, "useCan").mockReturnValue(false);

    const { unmount } = render(<SetupChecksSection />);
    expect(
      screen.getByText(
        "Your account does not have permission to run setup checks.",
      ),
    ).toBeDefined();
    const disabledBtn = screen.getByRole("button", {
      name: /run setup checks/i,
    }) as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
    fireEvent.click(disabledBtn);
    expect(api.runSetupChecks).not.toHaveBeenCalled();

    unmount();
    canSpy.mockReturnValue(true);

    vi.mocked(api.runSetupChecks).mockResolvedValue(
      makeResponse({
        checkedAt: "not-a-timestamp",
        checks: [],
      }),
    );

    render(<SetupChecksSection />);
    fireEvent.click(screen.getByRole("button", { name: /run setup checks/i }));

    expect(
      await screen.findByText("No dependency checks were returned by the server."),
    ).toBeDefined();
    expect(screen.getByText(/Checked at not-a-timestamp/)).toBeDefined();
  });

  it("redacts empty-username Redis/Postgres URLs, bearer tokens, API keys, and PEM blocks", () => {
    const scrubbed = redactSensitiveText(
      [
        "redis://:secret-pass@cache.internal:6379/0",
        "postgresql://admin:pw123@db.internal:5432/codra",
        "https://user:pass@proxy.internal/path",
        "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        "ghp_1234567890abcdef nvapi-12345678 xai-abcdef1234",
        "-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----",
      ].join(" "),
    );

    expect(scrubbed).not.toContain("secret-pass");
    expect(scrubbed).not.toContain("cache.internal");
    expect(scrubbed).not.toContain("pw123");
    expect(scrubbed).not.toContain("db.internal");
    expect(scrubbed).not.toContain("user:pass");
    expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(scrubbed).not.toContain("ghp_1234567890abcdef");
    expect(scrubbed).not.toContain("nvapi-12345678");
    expect(scrubbed).not.toContain("xai-abcdef1234");
    expect(scrubbed).not.toContain("abc123");
    expect(scrubbed).toContain("redis://[redacted]");
    expect(scrubbed).toContain("postgres://[redacted]");
    expect(scrubbed).toContain("Bearer [redacted]");
  });
});
