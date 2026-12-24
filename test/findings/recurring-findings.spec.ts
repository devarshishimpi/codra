import { describe, expect, it } from "vitest";
import { normalizeFindingTitle } from "@codraoss/core/fingerprint";
import { runWithDb, type DbClient } from "@codraoss/db/client";
import type { DbEnv } from "@codraoss/db/env";
import {
  dismissRecurringFinding,
  getRecurringFindings,
  mapRecurringFindingRow,
  resolveRecurringFindingsOptions,
} from "@codraoss/db/recurring-findings";
import {
  dismissRecurringFinding as dismissRecurringFindingFromRepo,
  makeRecurringFindingsStore,
} from "@codraoss/db/repositories";
import { recurringFindingSchema } from "@codraoss/schema";

const dummyEnv: DbEnv = {
  HYPERDRIVE: {
    connectionString: "postgresql://mock:mock@127.0.0.1:5432/codra_mock",
  },
  APP_KV: {
    put: async () => {},
    get: async () => null,
    delete: async () => {},
  },
  workerMode: false,
};

describe("recurringFindingSchema", () => {
  it("parses valid recurring finding payloads including null falsePositiveRate", () => {
    const parsed = recurringFindingSchema.parse({
      clusterKey: "missing_await:missing await on fetch",
      claimType: "missing_await",
      normalizedTitle: "missing await on fetch",
      exampleTitles: ["Missing await on fetch"],
      examplePaths: ["src/api.ts"],
      occurrenceCount: 4,
      distinctPrCount: 3,
      markedRightCount: 0,
      markedWrongCount: 0,
      falsePositiveRate: null,
      firstSeenAt: "2026-12-01T00:00:00.000Z",
      lastSeenAt: "2026-12-10T00:00:00.000Z",
    });

    expect(parsed.clusterKey).toBe("missing_await:missing await on fetch");
    expect(parsed.falsePositiveRate).toBeNull();
  });

  it("rejects negative counts and out-of-range falsePositiveRate", () => {
    const base = {
      clusterKey: "missing_await:missing await",
      claimType: "missing_await",
      normalizedTitle: "missing await",
      exampleTitles: ["Missing await"],
      examplePaths: ["src/a.ts"],
      occurrenceCount: 3,
      distinctPrCount: 2,
      markedRightCount: 0,
      markedWrongCount: 0,
      falsePositiveRate: 0.5,
      firstSeenAt: "2026-12-01T00:00:00.000Z",
      lastSeenAt: "2026-12-10T00:00:00.000Z",
    };

    expect(() =>
      recurringFindingSchema.parse({ ...base, occurrenceCount: -1 }),
    ).toThrow();
    expect(() =>
      recurringFindingSchema.parse({ ...base, falsePositiveRate: 1.1 }),
    ).toThrow();
    expect(() =>
      recurringFindingSchema.parse({ ...base, falsePositiveRate: -0.01 }),
    ).toThrow();
  });
});

describe("resolveRecurringFindingsOptions", () => {
  it("applies defaults when optional thresholds are omitted", () => {
    expect(resolveRecurringFindingsOptions({})).toEqual({
      days: 30,
      minOccurrences: 3,
      minPrs: 2,
      limit: 25,
    });
  });

  it("clamps thresholds and falls back on non-finite values", () => {
    expect(
      resolveRecurringFindingsOptions({
        days: 0,
        minOccurrences: -5,
        minPrs: 9999,
        limit: 500,
      }),
    ).toEqual({
      days: 1,
      minOccurrences: 1,
      minPrs: 1000,
      limit: 100,
    });

    expect(
      resolveRecurringFindingsOptions({
        days: 400,
        minOccurrences: Number.NaN,
        minPrs: Number.POSITIVE_INFINITY,
        limit: 3.9,
      }),
    ).toEqual({
      days: 365,
      minOccurrences: 3,
      minPrs: 2,
      limit: 3,
    });
  });
});

describe("mapRecurringFindingRow", () => {
  it("computes clusterKey, falsePositiveRate, array slices, and ISO timestamps", () => {
    const first = new Date("2026-12-01T10:00:00.000Z");
    const last = new Date("2026-12-12T15:30:00.000Z");

    const mapped = mapRecurringFindingRow({
      claim_type: null,
      normalized_title: "unused error variable",
      example_titles: ["T1", "T2", "T3", "T4"],
      example_paths: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"],
      occurrence_count: 6,
      distinct_pr_count: 4,
      marked_right_count: 1,
      marked_wrong_count: 3,
      first_seen_at: first,
      last_seen_at: last,
    });

    expect(mapped).toEqual({
      clusterKey: "unlabelled:unused error variable",
      claimType: "unlabelled",
      normalizedTitle: "unused error variable",
      exampleTitles: ["T1", "T2", "T3"],
      examplePaths: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
      occurrenceCount: 6,
      distinctPrCount: 4,
      markedRightCount: 1,
      markedWrongCount: 3,
      falsePositiveRate: 0.75,
      firstSeenAt: "2026-12-01T10:00:00.000Z",
      lastSeenAt: "2026-12-12T15:30:00.000Z",
    });
  });

  it("returns null falsePositiveRate when no right/wrong feedback exists", () => {
    const mapped = mapRecurringFindingRow({
      claim_type: "sql_injection",
      normalized_title: "string interpolation in sql",
      example_titles: ["String interpolation in SQL"],
      example_paths: ["src/db.ts"],
      occurrence_count: 3,
      distinct_pr_count: 2,
      marked_right_count: 0,
      marked_wrong_count: 0,
      first_seen_at: "2026-12-01T00:00:00.000Z",
      last_seen_at: "2026-12-05T00:00:00.000Z",
    });

    expect(mapped.falsePositiveRate).toBeNull();
    expect(mapped.clusterKey).toBe(
      "sql_injection:string interpolation in sql",
    );
  });

  it("defaults null example_titles and example_paths to empty arrays", () => {
    const mapped = mapRecurringFindingRow({
      claim_type: "other",
      normalized_title: "some finding",
      example_titles: null,
      example_paths: null,
      occurrence_count: 3,
      distinct_pr_count: 2,
      marked_right_count: 0,
      marked_wrong_count: 0,
      first_seen_at: "2026-12-01T00:00:00.000Z",
      last_seen_at: "2026-12-05T00:00:00.000Z",
    });

    expect(mapped.exampleTitles).toEqual([]);
    expect(mapped.examplePaths).toEqual([]);
  });
});

describe("getRecurringFindings unit behavior", () => {
  it("returns an empty array without querying when owner or repo is blank", async () => {
    let called = false;
    const client: DbClient = {
      async query<T>() {
        called = true;
        return [] as T[];
      },
      async transaction<T>(fn: (tx: DbClient) => Promise<T>) {
        return fn(client);
      },
    };

    const result = await runWithDb(
      dummyEnv,
      () => getRecurringFindings(dummyEnv, { owner: " ", repo: "codra" }),
      client,
    );

    expect(result).toEqual([]);
    expect(called).toBe(false);
  });

  it("passes clamped parameters and maps query rows via DbClient", async () => {
    let capturedSql = "";
    let capturedParams: unknown[] = [];

    const client: DbClient = {
      async query<T>(sqlText: string, params: unknown[] = []) {
        capturedSql = sqlText;
        capturedParams = params;
        return [
          {
            claim_type: "missing_await",
            normalized_title: normalizeFindingTitle("Missing `await` on Call!"),
            example_titles: ["Missing `await` on Call!"],
            example_paths: ["src/handler.ts"],
            occurrence_count: 4,
            distinct_pr_count: 3,
            marked_right_count: 1,
            marked_wrong_count: 1,
            first_seen_at: "2026-12-01T00:00:00.000Z",
            last_seen_at: "2026-12-10T00:00:00.000Z",
          },
        ] as T[];
      },
      async transaction<T>(fn: (tx: DbClient) => Promise<T>) {
        return fn(client);
      },
    };

    const findings = await runWithDb(
      dummyEnv,
      () =>
        makeRecurringFindingsStore(dummyEnv).getRecurringFindings({
          owner: "  acme  ",
          repo: " web ",
          days: 999,
          minOccurrences: 0,
          minPrs: 2,
          limit: 200,
        }),
      client,
    );

    expect(capturedParams).toEqual(["acme", "web", 365, 1, 2, 100, false]);
    expect(capturedSql).toContain("rc.posted = TRUE");
    expect(capturedSql).toContain(
      "COALESCE(NULLIF(rc.claim_type, ''), 'unlabelled')",
    );
    expect(capturedSql).toContain(
      "TRIM(REGEXP_REPLACE(LOWER(rc.title), '[^a-z0-9]+', ' ', 'g'))",
    );
    expect(capturedSql).toContain("WHERE pc.normalized_title <> ''");
    expect(capturedSql).toContain("FROM recurring_finding_dismissals rfd");
    expect(capturedSql).toContain("SELECT DISTINCT ON (fc.id)");
    expect(capturedSql).toContain(
      "cf.created_at >= now() - ($3::int * interval '1 day')",
    );
    expect(capturedSql).toContain(
      "(cf.pr_number IS NULL OR cf.pr_number = fc.pr_number)",
    );
    expect(capturedSql).toContain("fc.fingerprint <> ''");
    expect(capturedSql).toContain("fc.fingerprint_v2 <> ''");
    expect(capturedSql).toContain("COUNT(DISTINCT fc.pr_number)");
    expect(normalizeFindingTitle("---!!! 🚀")).toBe("");

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      clusterKey: "missing_await:missing await on call",
      claimType: "missing_await",
      normalizedTitle: "missing await on call",
      occurrenceCount: 4,
      distinctPrCount: 3,
      markedRightCount: 1,
      markedWrongCount: 1,
      falsePositiveRate: 0.5,
    });
  });

  it("forwards includeDismissed flag and persists dismissals via store", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let returnDismissalRow = true;

    const client: DbClient = {
      async query<T>(sqlText: string, params: unknown[] = []) {
        queries.push({ sql: sqlText, params });
        if (sqlText.includes("INSERT INTO recurring_finding_dismissals")) {
          return (returnDismissalRow ? [{ id: "dismiss-1" }] : []) as T[];
        }
        return [] as T[];
      },
      async transaction<T>(fn: (tx: DbClient) => Promise<T>) {
        return fn(client);
      },
    };

    const store = makeRecurringFindingsStore(dummyEnv);

    await runWithDb(
      dummyEnv,
      () =>
        store.getRecurringFindings({
          owner: "acme",
          repo: "web",
          includeDismissed: true,
        }),
      client,
    );
    expect(queries[0].params).toEqual(["acme", "web", 30, 3, 2, 25, true]);

    const blankResult = await runWithDb(
      dummyEnv,
      () =>
        dismissRecurringFinding(dummyEnv, {
          owner: "acme",
          repo: "web",
          clusterKey: "   ",
          dismissedBy: 7,
        }),
      client,
    );
    expect(blankResult).toBe(false);
    expect(queries).toHaveLength(1);

    const dismissed = await runWithDb(
      dummyEnv,
      () =>
        store.dismissRecurringFinding({
          owner: "  acme ",
          repo: " web ",
          clusterKey: " missing_await:missing await ",
          dismissedBy: 42,
        }),
      client,
    );
    expect(dismissed).toBe(true);
    expect(queries[1].sql).toContain("INSERT INTO recurring_finding_dismissals");
    expect(queries[1].params).toEqual([
      "acme",
      "web",
      "missing_await:missing await",
      42,
    ]);

    returnDismissalRow = false;
    const missingRepo = await runWithDb(
      dummyEnv,
      () =>
        dismissRecurringFindingFromRepo(dummyEnv, {
          owner: "acme",
          repo: "missing",
          clusterKey: "missing_await:missing await",
        }),
      client,
    );
    expect(missingRepo).toBe(false);
    expect(queries[2].params).toEqual([
      "acme",
      "missing",
      "missing_await:missing await",
      null,
    ]);

    await expect(
      runWithDb(
        dummyEnv,
        () =>
          store.dismissRecurringFinding({
            owner: "acme",
            repo: "web",
            clusterKey: "missing_await:missing await",
            dismissedBy: 1.5,
          }),
        client,
      ),
    ).rejects.toThrow(/safe integer/i);
  });
});
