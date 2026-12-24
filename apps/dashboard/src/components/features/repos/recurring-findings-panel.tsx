import {
  Alert,
  Button,
  EmptyState,
  LoadError,
  Select,
  Skeleton,
} from "@codraoss/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RepoConfigRecord } from "@codraoss/schema";
import type { AgentsMdSuggestion } from "@codraoss/schema/api";
import { RefreshCw, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@codraoss/ui/utils";
import { api } from "@client/lib/api";
import { useCan } from "@client/hooks/use-can";
import { repoId } from "./repo-route";
import { SuggestionCard } from "./recurring-finding-card";

const DEFAULT_DAYS = 30;
const DEFAULT_MIN_OCCURRENCES = 3;
const DEFAULT_MIN_PRS = 2;

export interface RecurringFindingsPanelProps {
  repos: RepoConfigRecord[];
  selectedRepoId?: string | null;
  onSelectRepoId?: (nextRepoId: string) => void;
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
  const activeRepoIdRef = useRef<string | null>(null);

  const effectiveRepoId = selectedRepoId ?? internalRepoId;
  const activeRepo =
    repos.find((repo) => repoId(repo) === effectiveRepoId) ?? repos[0] ?? null;
  activeRepoIdRef.current = activeRepo ? repoId(activeRepo) : null;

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
      if (activeRepoIdRef.current === snapshotRepo) {
        setDismissError(message);
      }
      toast.error("Could not dismiss pattern", { description: message });

      // Restore the optimistically removed card if the user is still viewing the same repo.
      setSuggestions((prev) => {
        if (
          activeRepoIdRef.current !== snapshotRepo ||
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
