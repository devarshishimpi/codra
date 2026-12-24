import {
  Alert,
  Badge,
  Button,
  EmptyState,
  LoadError,
  Select,
  Skeleton,
} from "@codraoss/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RepoConfigRecord } from "@codraoss/schema";
import type { AgentsMdSuggestion } from "@codraoss/schema/api";
import {
  Check,
  Copy,
  EyeOff,
  FileCode2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@codraoss/ui/utils";
import { api } from "@client/lib/api";
import { useCan } from "@client/hooks/use-can";
import { repoId } from "./repo-route";

const DEFAULT_DAYS = 30;
const DEFAULT_MIN_OCCURRENCES = 3;
const DEFAULT_MIN_PRS = 2;
const COPY_FEEDBACK_MS = 2000;

export interface RecurringFindingsPanelProps {
  repos: RepoConfigRecord[];
  selectedRepoId?: string | null;
  onSelectRepoId?: (nextRepoId: string) => void;
}

function formatAgentsMdPath(targetDirectory: string | null): string {
  return targetDirectory ? `${targetDirectory}/AGENTS.md` : "AGENTS.md";
}

function formatOccurrenceSummary(suggestion: AgentsMdSuggestion): string {
  const timesLabel = suggestion.occurrenceCount === 1 ? "time" : "times";
  const prLabel = suggestion.distinctPrCount === 1 ? "PR" : "PRs";
  return `${suggestion.occurrenceCount} ${timesLabel} across ${suggestion.distinctPrCount} ${prLabel}`;
}

interface SuggestionCardProps {
  suggestion: AgentsMdSuggestion;
  canDismiss: boolean;
  dismissing: boolean;
  onDismiss: (suggestion: AgentsMdSuggestion) => void;
}

function SuggestionCard({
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
    try {
      await navigator.clipboard.writeText(suggestion.suggestedMarkdown);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(
        () => setCopied(false),
        COPY_FEEDBACK_MS,
      );
    } catch {
      toast.error("Couldn't copy rule to clipboard");
    }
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

export function RecurringFindingsPanel({
  repos,
  selectedRepoId,
  onSelectRepoId,
}: RecurringFindingsPanelProps) {
  const canDismiss = useCan("repos.config.write");
  const [internalRepoId, setInternalRepoId] = useState<string>(() =>
    repos[0] ? repoId(repos[0]) : "",
  );
  const [days, setDays] = useState<string>(String(DEFAULT_DAYS));
  const [suggestions, setSuggestions] = useState<AgentsMdSuggestion[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissError, setDismissError] = useState<string | null>(null);
  const [dismissingKeys, setDismissingKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const requestSeqRef = useRef(0);

  const effectiveRepoId = selectedRepoId ?? internalRepoId;
  const activeRepo =
    repos.find((repo) => repoId(repo) === effectiveRepoId) ?? repos[0] ?? null;

  const handleRepoChange = (nextId: string) => {
    if (onSelectRepoId) {
      onSelectRepoId(nextId);
    } else {
      setInternalRepoId(nextId);
    }
  };

  const loadFindings = useCallback(async () => {
    if (!activeRepo) {
      setSuggestions([]);
      setError(null);
      setLoading(false);
      return;
    }

    const requestId = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    setDismissError(null);

    try {
      const parsedDays = Number.parseInt(days, 10) || DEFAULT_DAYS;
      const response = await api.getRecurringFindings(
        activeRepo.owner,
        activeRepo.repo,
        {
          days: parsedDays,
          minOccurrences: DEFAULT_MIN_OCCURRENCES,
          minPrs: DEFAULT_MIN_PRS,
        },
      );
      if (requestSeqRef.current !== requestId) return;
      setSuggestions(
        Array.isArray(response?.suggestions) ? response.suggestions : [],
      );
    } catch (err) {
      if (requestSeqRef.current !== requestId) return;
      setError(
        err instanceof Error
          ? err.message
          : "Failed to load recurring findings.",
      );
    } finally {
      if (requestSeqRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [activeRepo, days]);

  useEffect(() => {
    void loadFindings();
  }, [loadFindings]);

  const handleDismiss = async (target: AgentsMdSuggestion) => {
    if (!activeRepo || !canDismiss || dismissingKeys.has(target.clusterKey)) {
      return;
    }

    const snapshotRepo = repoId(activeRepo);
    const snapshotIndex = suggestions.findIndex(
      (item) => item.clusterKey === target.clusterKey,
    );

    setDismissError(null);
    setDismissingKeys((prev) => new Set(prev).add(target.clusterKey));
    setSuggestions((prev) =>
      prev.filter((item) => item.clusterKey !== target.clusterKey),
    );

    try {
      await api.dismissRecurringFinding(
        activeRepo.owner,
        activeRepo.repo,
        target.clusterKey,
      );
      toast.success("Recurring pattern dismissed");
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Failed to dismiss recurring finding.";
      setDismissError(message);
      toast.error("Could not dismiss pattern", { description: message });

      // Restore the optimistically removed card if the user is still viewing the same repo.
      setSuggestions((prev) => {
        if (
          !activeRepo ||
          repoId(activeRepo) !== snapshotRepo ||
          prev.some((item) => item.clusterKey === target.clusterKey)
        ) {
          return prev;
        }
        const next = [...prev];
        const insertAt =
          snapshotIndex >= 0 && snapshotIndex <= next.length
            ? snapshotIndex
            : next.length;
        next.splice(insertAt, 0, target);
        return next;
      });
    } finally {
      setDismissingKeys((prev) => {
        const next = new Set(prev);
        next.delete(target.clusterKey);
        return next;
      });
    }
  };

  if (!activeRepo) {
    return null;
  }

  return (
    <div className="ui-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-col gap-2 border-b border-ui-line px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
          <div className="w-full sm:w-64">
            <Select
              value={repoId(activeRepo)}
              onValueChange={handleRepoChange}
              placeholder="Select repository"
              options={repos.map((repo) => ({
                value: repoId(repo),
                label: repoId(repo),
              }))}
              triggerClassName="h-8 text-xs ui-font-mono"
            />
          </div>
          <div className="w-full sm:w-36">
            <Select
              value={days}
              onValueChange={setDays}
              placeholder="Time window"
              options={[
                { value: "7", label: "Last 7 days" },
                { value: "30", label: "Last 30 days" },
                { value: "90", label: "Last 90 days" },
              ]}
              triggerClassName="h-8 text-xs"
            />
          </div>
        </div>

        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => void loadFindings()}
          disabled={loading}
          icon={
            <RefreshCw size={13} className={cn(loading && "animate-spin")} />
          }
        >
          Refresh
        </Button>
      </div>

      {dismissError && (
        <div className="border-b border-ui-line px-4 py-3 sm:px-5">
          <Alert variant="destructive">{dismissError}</Alert>
        </div>
      )}

      {error ? (
        <div className="p-4 sm:p-5">
          <LoadError
            title="Couldn't load recurring findings"
            detail={error}
            onRetry={() => void loadFindings()}
            retrying={loading}
          />
        </div>
      ) : loading ? (
        <div
          role="status"
          aria-busy="true"
          aria-label="Loading recurring findings"
          className="divide-y divide-ui-line/60"
        >
          {Array.from({ length: 3 }).map((_, idx) => (
            <div key={idx} className="space-y-3 px-4 py-4 sm:px-5">
              <Skeleton height={20} width="55%" />
              <Skeleton height={14} width="35%" />
              <Skeleton height={48} />
            </div>
          ))}
        </div>
      ) : suggestions.length === 0 ? (
        <EmptyState
          icon={<Sparkles />}
          title="No recurring findings"
          description={`No repeated review patterns met the threshold (${DEFAULT_MIN_OCCURRENCES}+ occurrences across ${DEFAULT_MIN_PRS}+ PRs) for ${repoId(activeRepo)} in the last ${days} days.`}
          hints={[
            "Recurring patterns appear here once Codra flags the same issue across multiple PRs.",
            "Suggested rules can be copied directly into your repository's AGENTS.md file.",
          ]}
          className="flex-1 rounded-none border-0"
        />
      ) : (
        <div className="flex-1 divide-y divide-ui-line/60 overflow-y-auto">
          {suggestions.map((suggestion) => (
            <SuggestionCard
              key={suggestion.clusterKey}
              suggestion={suggestion}
              canDismiss={canDismiss}
              dismissing={dismissingKeys.has(suggestion.clusterKey)}
              onDismiss={handleDismiss}
            />
          ))}
        </div>
      )}
    </div>
  );
}
