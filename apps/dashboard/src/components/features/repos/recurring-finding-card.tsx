import { Badge, Button } from "@codraoss/ui";
import { useEffect, useRef, useState } from "react";
import type { AgentsMdSuggestion } from "@codraoss/schema/api";
import { Check, Copy, EyeOff, FileCode2 } from "lucide-react";
import { toast } from "sonner";

const COPY_FEEDBACK_MS = 2000;

function formatAgentsMdPath(targetDirectory: string | null): string {
  return targetDirectory ? `${targetDirectory}/AGENTS.md` : "AGENTS.md";
}

function formatOccurrenceSummary(suggestion: AgentsMdSuggestion): string {
  const timesLabel = suggestion.occurrenceCount === 1 ? "time" : "times";
  const prLabel = suggestion.distinctPrCount === 1 ? "PR" : "PRs";
  return `${suggestion.occurrenceCount} ${timesLabel} across ${suggestion.distinctPrCount} ${prLabel}`;
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback if Clipboard API is unavailable or blocked.
    }
  }
  if (
    typeof document === "undefined" ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export interface SuggestionCardProps {
  suggestion: AgentsMdSuggestion;
  canDismiss: boolean;
  dismissing: boolean;
  onDismiss: (suggestion: AgentsMdSuggestion) => void;
}

export function SuggestionCard({
  suggestion,
  canDismiss,
  dismissing,
  onDismiss,
}: SuggestionCardProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const handleCopy = async () => {
    const ok = await copyText(suggestion.suggestedMarkdown);
    if (!ok) {
      toast.error("Couldn't copy rule to clipboard");
      return;
    }
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(
      () => setCopied(false),
      COPY_FEEDBACK_MS,
    );
  };

  const title = suggestion.exampleTitles[0] || suggestion.normalizedTitle;
  const agentsMdPath = formatAgentsMdPath(suggestion.targetDirectory);
  const totalFeedback =
    suggestion.markedRightCount + suggestion.markedWrongCount;

  return (
    <article
      data-testid={`suggestion-card-${suggestion.clusterKey}`}
      className="flex flex-col gap-3 px-4 py-4 sm:px-5"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-ui-default">{title}</h3>
            <Badge variant="neutral" className="ui-font-mono">
              {suggestion.claimType}
            </Badge>
            <Badge
              variant={
                suggestion.suggestionKind === "suppress_convention"
                  ? "warning"
                  : "info"
              }
            >
              {suggestion.suggestionKind === "suppress_convention"
                ? "Suppress convention"
                : "Prevent bug"}
            </Badge>
            {suggestion.falsePositiveRate !== null && (
              <Badge
                variant={
                  suggestion.falsePositiveRate >= 0.5 ? "warning" : "success"
                }
              >
                {Math.round(suggestion.falsePositiveRate * 100)}% false positive
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ui-subtle">
            <span>{formatOccurrenceSummary(suggestion)}</span>
            {totalFeedback > 0 && (
              <span>
                {suggestion.markedWrongCount} wrong ·{" "}
                {suggestion.markedRightCount} right
              </span>
            )}
            <span className="inline-flex items-center gap-1">
              <FileCode2 size={12} />
              Paste into{" "}
              <code className="ui-font-mono rounded bg-ui-fill/50 px-1 py-0.5 text-[11px] text-ui-default">
                {agentsMdPath}
              </code>
            </span>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleCopy}
            icon={
              copied ? (
                <Check size={13} className="text-emerald-500" />
              ) : (
                <Copy size={13} />
              )
            }
          >
            {copied ? "Copied" : "Copy for AGENTS.md"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onDismiss(suggestion)}
            disabled={!canDismiss || dismissing}
            loading={dismissing}
            title={
              canDismiss
                ? "Dismiss this recurring pattern"
                : "Your account does not have permission to dismiss findings."
            }
            icon={<EyeOff size={13} />}
          >
            Dismiss
          </Button>
        </div>
      </div>

      <pre className="ui-well ui-font-mono overflow-x-auto whitespace-pre-wrap rounded-md border border-ui-line px-3 py-2.5 text-xs text-ui-default">
        {suggestion.suggestedMarkdown}
      </pre>
    </article>
  );
}
