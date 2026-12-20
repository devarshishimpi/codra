import { describe, expect, it } from "vitest";
import { detectRevert } from "@codraoss/core";

describe("detectRevert", () => {
  it("extracts the original PR title from a GitHub revert title", () => {
    expect(detectRevert('Revert "Add user authentication"', null)).toEqual({
      revertedPrTitle: "Add user authentication",
      revertedCommitSha: null,
    });
  });

  it("handles nested revert titles cleanly by unwrapping only the outer revert", () => {
    expect(detectRevert('Revert "Revert "Add user authentication""', null)).toEqual({
      revertedPrTitle: 'Revert "Add user authentication"',
      revertedCommitSha: null,
    });
  });

  it("preserves internal quotes inside a reverted PR title", () => {
    expect(detectRevert('Revert "Fix "broken" quote handling"', undefined)).toEqual({
      revertedPrTitle: 'Fix "broken" quote handling',
      revertedCommitSha: null,
    });
  });

  it("extracts a 40-char commit SHA from the body alongside the title", () => {
    const sha = "A1B2C3D4E5F60718293A4B5C6D7E8F9012345678";
    expect(
      detectRevert(
        'Revert "Optimize diff parser"',
        `Reverts octocat/codra#42\n\nThis reverts commit ${sha}.`,
      ),
    ).toEqual({
      revertedPrTitle: "Optimize diff parser",
      revertedCommitSha: sha.toLowerCase(),
    });
  });

  it("extracts a 7-char abbreviated commit SHA when only body matches", () => {
    expect(
      detectRevert(
        "Manual rollback of parser change",
        "Rolling back regression.\nThis reverts commit dead123",
      ),
    ).toEqual({
      revertedPrTitle: null,
      revertedCommitSha: "dead123",
    });
  });

  it("does not match commit SHAs shorter than 7 or longer than 40 hex characters", () => {
    expect(detectRevert("Normal PR", "This reverts commit abc123.")).toBeNull();
    expect(
      detectRevert("Normal PR", `This reverts commit ${"a".repeat(41)}.`),
    ).toBeNull();
    expect(detectRevert("Normal PR", "This reverts commit nothex12.")).toBeNull();
  });

  it("does not misclassify normal PRs that mention revert in title or code blocks", () => {
    expect(detectRevert("Fix revert detection bug", "Normal body")).toBeNull();
    expect(detectRevert('feat: handle Revert "Add auth" in webhook', null)).toBeNull();
    expect(detectRevert('Revert "Add auth" follow-up fixes', null)).toBeNull();
    expect(detectRevert("Revert changes to auth", null)).toBeNull();
    expect(detectRevert('Revert ""', null)).toBeNull();
    expect(detectRevert('Revert "   "', null)).toBeNull();
    expect(
      detectRevert(
        "Document git revert output",
        "Example:\n```\nThis reverts commit deadbeef\n```",
      ),
    ).toBeNull();
    expect(
      detectRevert(
        "Document tilde fence",
        "Example:\n~~~\nThis reverts commit deadbeef\n~~~",
      ),
    ).toBeNull();
    expect(
      detectRevert(
        "Document unclosed fence",
        "Example:\n```\nThis reverts commit deadbeef\nMore code without closing fence",
      ),
    ).toBeNull();
    expect(
      detectRevert(
        "Document nested 4-backtick fence",
        "Example:\n````markdown\n```\nThis reverts commit deadbeef\n```\nStill inside outer fence: This reverts commit feedface\n````",
      ),
    ).toBeNull();
    expect(
      detectRevert(
        "Document inline code revert message",
        "See `This reverts commit deadbeef` and ``This reverts commit cafe123`` for format.",
      ),
    ).toBeNull();
    expect(detectRevert(null, null)).toBeNull();
    expect(detectRevert(undefined, undefined)).toBeNull();
  });

  it("still detects commit SHA outside closed fences and inline code spans", () => {
    expect(
      detectRevert(
        "Manual rollback",
        "Ignore `This reverts commit 1111111`.\n```\nThis reverts commit 2222222\n```\nThis reverts commit ABCDEF1.",
      ),
    ).toEqual({
      revertedPrTitle: null,
      revertedCommitSha: "abcdef1",
    });
  });
});
