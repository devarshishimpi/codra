import { describe, expect, it } from "vitest";
import {
  generateAgentsMdSuggestion,
  type AgentsMdSuggestion,
} from "@codraoss/core";
import { claimTypes, type RecurringFinding } from "@codraoss/schema";

function makeFinding(
  overrides: Partial<RecurringFinding> = {},
): RecurringFinding {
  return {
    clusterKey: "missing_await:missing await on fetch",
    claimType: "missing_await",
    normalizedTitle: "missing await on fetch",
    exampleTitles: ["Missing await on fetch"],
    examplePaths: ["src/api/client.ts", "src/api/routes.ts"],
    occurrenceCount: 4,
    distinctPrCount: 3,
    markedRightCount: 0,
    markedWrongCount: 0,
    falsePositiveRate: null,
    firstSeenAt: "2026-12-01T00:00:00.000Z",
    lastSeenAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  };
}

describe("generateAgentsMdSuggestion", () => {
  describe("suggestionKind classification", () => {
    it("classifies high false-positive clusters as suppress_convention", () => {
      const suggestion: AgentsMdSuggestion = generateAgentsMdSuggestion(
        makeFinding({
          falsePositiveRate: 2 / 3,
          markedWrongCount: 2,
          markedRightCount: 1,
        }),
      );

      expect(suggestion.clusterKey).toBe(
        "missing_await:missing await on fetch",
      );
      expect(suggestion.claimType).toBe("missing_await");
      expect(suggestion.occurrenceCount).toBe(4);
      expect(suggestion.distinctPrCount).toBe(3);
      expect(suggestion.suggestionKind).toBe("suppress_convention");
      expect(suggestion.suggestedMarkdown).toMatch(/^- /);
      expect(suggestion.suggestedMarkdown).toContain("Do not flag");
    });

    it("supports exact threshold boundary falsePositiveRate === 0.5 when wrong > right and wrong >= 2", () => {
      const suggestion = generateAgentsMdSuggestion(
        makeFinding({
          falsePositiveRate: 0.5,
          markedWrongCount: 3,
          markedRightCount: 2,
        }),
      );

      expect(suggestion.suggestionKind).toBe("suppress_convention");
    });

    it("classifies as prevent_bug when any suppress_convention condition fails", () => {
      expect(
        generateAgentsMdSuggestion(
          makeFinding({
            falsePositiveRate: null,
            markedWrongCount: 0,
            markedRightCount: 0,
          }),
        ).suggestionKind,
      ).toBe("prevent_bug");

      expect(
        generateAgentsMdSuggestion(
          makeFinding({
            falsePositiveRate: 1,
            markedWrongCount: 1,
            markedRightCount: 0,
          }),
        ).suggestionKind,
      ).toBe("prevent_bug");

      expect(
        generateAgentsMdSuggestion(
          makeFinding({
            falsePositiveRate: 0.5,
            markedWrongCount: 2,
            markedRightCount: 2,
          }),
        ).suggestionKind,
      ).toBe("prevent_bug");

      expect(
        generateAgentsMdSuggestion(
          makeFinding({
            falsePositiveRate: 0.49,
            markedWrongCount: 2,
            markedRightCount: 0,
          }),
        ).suggestionKind,
      ).toBe("prevent_bug");
    });
  });

  describe("directory scoping from examplePaths", () => {
    it("references shared directory prefix when all examplePaths share a folder", () => {
      const sameDir = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: ["packages/api/src/a.ts", "packages/api/src/b.ts"],
        }),
      );
      expect(sameDir.targetDirectory).toBe("packages/api/src");
      expect(sameDir.suggestedMarkdown).toMatch(
        /^- In `packages\/api\/src\/`: /,
      );

      const parentDir = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: [
            "packages/db/src/jobs.ts",
            "packages/db/migrations/001.sql",
          ],
        }),
      );
      expect(parentDir.targetDirectory).toBe("packages/db");
      expect(parentDir.suggestedMarkdown).toMatch(/^- In `packages\/db\/`: /);
    });

    it("compares whole directory segments and normalizes relative/Windows paths", () => {
      const siblingPrefix = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: [
            "packages/core/a.ts",
            "packages/core-extra/b.ts",
          ],
        }),
      );
      expect(siblingPrefix.targetDirectory).toBe("packages");

      const normalized = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: ["./src\\workers\\a.ts", "src/workers/b.ts"],
        }),
      );
      expect(normalized.targetDirectory).toBe("src/workers");
    });

    it("omits directory prefix when paths span unrelated areas, root files, or are empty", () => {
      const unrelated = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: ["apps/worker/a.ts", "packages/core/b.ts"],
        }),
      );
      expect(unrelated.targetDirectory).toBeNull();
      expect(unrelated.suggestedMarkdown).not.toContain("In `");

      const rootMixed = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: ["src/a.ts", "README.md"],
        }),
      );
      expect(rootMixed.targetDirectory).toBeNull();

      const empty = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: [],
        }),
      );
      expect(empty.targetDirectory).toBeNull();

      const escapingPath = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: ["packages/api/a.ts", "../secret/b.ts"],
        }),
      );
      expect(escapingPath.targetDirectory).toBeNull();
      expect(escapingPath.suggestedMarkdown).not.toContain("In `");

      const trailingSlash = generateAgentsMdSuggestion(
        makeFinding({
          examplePaths: ["packages/api/", "packages/api/routes.ts"],
        }),
      );
      expect(trailingSlash.targetDirectory).toBe("packages/api");
      expect(trailingSlash.suggestedMarkdown).toMatch(
        /^- In `packages\/api\/`: /,
      );
    });
  });

  describe("claimTypes mapping and title fallback", () => {
    it("produces distinct single-line markdown bullets for every specific ClaimType", () => {
      for (const claimType of claimTypes) {
        if (claimType === "other") continue;

        const prevent = generateAgentsMdSuggestion(
          makeFinding({
            claimType,
            examplePaths: [],
          }),
        );
        const suppress = generateAgentsMdSuggestion(
          makeFinding({
            claimType,
            examplePaths: [],
            falsePositiveRate: 0.75,
            markedWrongCount: 3,
            markedRightCount: 1,
          }),
        );

        expect(prevent.suggestedMarkdown).toMatch(/^- \S+/);
        expect(prevent.suggestedMarkdown).not.toContain("\n");
        expect(suppress.suggestedMarkdown).toMatch(/^- \S+/);
        expect(suppress.suggestedMarkdown).not.toContain("\n");
        expect(suppress.suggestedMarkdown).not.toBe(prevent.suggestedMarkdown);
      }
    });

    it("falls back to sanitized exampleTitles[0] for other, unlabelled, and unknown claim types", () => {
      const otherPrevent = generateAgentsMdSuggestion(
        makeFinding({
          clusterKey: "other:missing pagination limit",
          claimType: "other",
          normalizedTitle: "missing pagination limit",
          exampleTitles: ["- Missing pagination limit!\n"],
          examplePaths: ["apps/api/routes.ts"],
        }),
      );
      expect(otherPrevent.suggestedMarkdown).toBe(
        '- In `apps/api/`: Prevent recurring issues related to "Missing pagination limit".',
      );

      const unlabelledSuppress = generateAgentsMdSuggestion(
        makeFinding({
          clusterKey: "unlabelled:explicit return type",
          claimType: "unlabelled",
          normalizedTitle: "explicit return type",
          exampleTitles: ["Explicit return type"],
          examplePaths: [],
          falsePositiveRate: 0.8,
          markedWrongCount: 4,
          markedRightCount: 1,
        }),
      );
      expect(unlabelledSuppress.suggestedMarkdown).toBe(
        '- Do not flag "Explicit return type" as an issue when it follows intentional project conventions.',
      );

      const prototypeSafe = generateAgentsMdSuggestion(
        makeFinding({
          claimType: "toString",
          exampleTitles: [],
          normalizedTitle: "custom lint rule",
          examplePaths: [],
        }),
      );
      expect(prototypeSafe.suggestedMarkdown).toBe(
        '- Prevent recurring issues related to "custom lint rule".',
      );

      const fallbackPattern = generateAgentsMdSuggestion(
        makeFinding({
          claimType: "other",
          exampleTitles: ["   "],
          normalizedTitle: "   ",
          examplePaths: [],
        }),
      );
      expect(fallbackPattern.suggestedMarkdown).toBe(
        '- Prevent recurring issues related to "this recurring pattern".',
      );

      const quotedTitle = generateAgentsMdSuggestion(
        makeFinding({
          claimType: "other",
          exampleTitles: ['Avoid "magic" `numbers` here???'],
          normalizedTitle: "avoid magic numbers here",
          examplePaths: [],
        }),
      );
      expect(quotedTitle.suggestedMarkdown).toBe(
        '- Prevent recurring issues related to "Avoid \'magic\' `numbers` here".',
      );
    });
  });
});
