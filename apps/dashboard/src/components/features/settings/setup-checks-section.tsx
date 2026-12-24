import {
  Alert,
  Badge,
  Button,
  LayerCard,
  LoadError,
  SectionCard,
  Skeleton,
} from "@codraoss/ui";
import {
  SETUP_CHECK_DEFINITIONS,
  type SetupCheckResult,
  type SetupCheckStatus,
} from "@codraoss/schema";
import type { SetupChecksResponse } from "@codraoss/schema/api";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
  Play,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
import { useCan } from "@client/hooks/use-can";
import { api } from "@client/lib/api";

const STATUS_META: Record<
  SetupCheckStatus,
  {
    label: string;
    badgeVariant: "success" | "danger" | "warning";
    icon: typeof CheckCircle2;
    iconClass: string;
  }
> = {
  passed: {
    label: "Passed",
    badgeVariant: "success",
    icon: CheckCircle2,
    iconClass: "text-success",
  },
  failed: {
    label: "Failed",
    badgeVariant: "danger",
    icon: AlertCircle,
    iconClass: "text-danger",
  },
  unavailable: {
    label: "Unavailable",
    badgeVariant: "warning",
    icon: AlertTriangle,
    iconClass: "text-warning",
  },
};

const OVERALL_BANNER: Record<
  SetupCheckStatus,
  {
    variant: "success" | "destructive" | "warning";
    title: string;
  }
> = {
  passed: {
    variant: "success",
    title: "All setup checks passed",
  },
  failed: {
    variant: "destructive",
    title: "One or more setup checks failed",
  },
  unavailable: {
    variant: "warning",
    title: "Some setup checks are unavailable",
  },
};

const RUNTIME_LABELS: Record<SetupChecksResponse["runtime"], string> = {
  "cloudflare-worker": "Cloudflare Worker",
  node: "Node.js",
  unknown: "Unknown runtime",
};

const SKELETON_ROWS = SETUP_CHECK_DEFINITIONS.map((check) => check.id);

function stripPemBlocks(value: string): string {
  let result = value;
  let start = result.indexOf("-----BEGIN");
  while (start !== -1) {
    const endMarker = result.indexOf("-----END", start);
    if (endMarker === -1) {
      result = `${result.slice(0, start)}[redacted]`;
      break;
    }
    const lineEnd = result.indexOf("-----", endMarker + 8);
    const stop = lineEnd === -1 ? result.length : lineEnd + 5;
    result = `${result.slice(0, start)}[redacted]${result.slice(stop)}`;
    start = result.indexOf("-----BEGIN");
  }
  return result;
}

/**
 * Defense-in-depth scrubbing so any unexpected error string or backend message
 * containing URL credentials, bearer tokens, API keys, or PEM keys never renders verbatim.
 */
export function redactSensitiveText(value: string): string {
  return stripPemBlocks(value)
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/rediss?:\/\/\S+/gi, "redis://[redacted]")
    .replace(/:\/\/[^/@\s]*:[^@\s]+@/g, "://[redacted]@")
    .replace(/\bBearer\s+[a-zA-Z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(
      /\b(?:sk-[a-zA-Z0-9_-]{8,}|gh[pousr]_[a-zA-Z0-9]{10,}|nvapi-[a-zA-Z0-9_-]{8,}|xai-[a-zA-Z0-9_-]{8,})/g,
      "[redacted]",
    );
}

function summarizeCounts(checks: readonly SetupCheckResult[]): string {
  const counts: Record<SetupCheckStatus, number> = {
    passed: 0,
    failed: 0,
    unavailable: 0,
  };
  for (const check of checks) {
    counts[check.status] += 1;
  }
  return [
    `${counts.passed} passed`,
    `${counts.failed} failed`,
    `${counts.unavailable} unavailable`,
  ].join(" · ");
}

function formatCheckedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function SetupCheckRow({ check }: { check: SetupCheckResult }) {
  const meta = STATUS_META[check.status];
  const StatusIcon = meta.icon;
  const explanation = redactSensitiveText(check.explanation);
  const nextStep = redactSensitiveText(check.nextStep);
  const showNextStep =
    check.status === "failed" ||
    (nextStep.trim().length > 0 && nextStep.trim() !== "No action needed.");

  return (
    <div className="space-y-2.5 px-4 py-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <StatusIcon size={15} className={`shrink-0 ${meta.iconClass}`} />
          <span className="truncate text-sm font-semibold text-ui-default">
            {check.label}
          </span>
          <Badge variant={meta.badgeVariant} className="shrink-0">
            {meta.label}
          </Badge>
        </div>
        <span className="shrink-0 font-mono text-xs text-ui-subtle">
          {check.durationMs}ms
        </span>
      </div>

      <p className="text-xs leading-relaxed text-ui-subtle">{explanation}</p>

      {showNextStep && (
        <div
          className={
            check.status === "failed"
              ? "rounded-md border border-danger/25 bg-danger/10 px-3 py-2 text-xs leading-relaxed text-ui-default"
              : "rounded-md border border-ui-line bg-ui-fill/25 px-3 py-2 text-xs leading-relaxed text-ui-subtle"
          }
        >
          <span className="font-semibold text-ui-default">Next step: </span>
          {nextStep}
        </div>
      )}
    </div>
  );
}

/** On-demand operator diagnostics section for Settings (never polls in the background). */
export function SetupChecksSection() {
  const canRun = useCan("setupChecks.run");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SetupChecksResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleRunChecks = async () => {
    if (running || !canRun) return;
    setRunning(true);
    setError(null);
    try {
      const response = await api.runSetupChecks();
      setResult(response);
    } catch (err) {
      setResult(null);
      const message =
        err instanceof Error ? err.message : "Failed to run setup checks.";
      setError(redactSensitiveText(message));
    } finally {
      setRunning(false);
    }
  };

  const banner = result ? OVERALL_BANNER[result.overallStatus] : null;

  return (
    <SectionCard
      icon={<ShieldCheck size={15} />}
      title="Setup checks"
      description="Run on-demand diagnostics for GitHub App, webhooks, model providers, worker queue, and PostgreSQL"
      action={
        <Button
          variant="primary"
          size="sm"
          onClick={() => void handleRunChecks()}
          disabled={!canRun}
          loading={running}
          icon={<Play size={13} />}
        >
          {running
            ? "Running setup checks…"
            : result
              ? "Re-run setup checks"
              : "Run setup checks"}
        </Button>
      }
    >
      <div className="space-y-4 p-5">
        <Alert variant="default" icon={Info}>
          <div className="space-y-0.5 text-xs leading-relaxed">
            <p className="font-semibold">On-demand checks only (no background polling)</p>
            <p className="opacity-85">
              PostgreSQL is checked only when started by the operator so idle
              databases are not woken automatically. Credentials and secrets are
              never displayed.
            </p>
          </div>
        </Alert>

        {!canRun && (
          <Alert variant="warning">
            <p className="text-xs">
              Your account does not have permission to run setup checks.
            </p>
          </Alert>
        )}

        {running && (
          <div
            role="status"
            aria-busy="true"
            aria-live="polite"
            className="space-y-3"
          >
            <p className="text-xs font-medium text-ui-subtle">
              Running setup checks…
            </p>
            <LayerCard className="divide-y divide-ui-line">
              {SKELETON_ROWS.map((id) => (
                <div key={id} className="space-y-2 px-4 py-4">
                  <div className="flex items-center justify-between gap-4">
                    <Skeleton height={15} width="35%" />
                    <Skeleton height={18} width={64} borderRadius={6} />
                  </div>
                  <Skeleton height={12} width="80%" />
                </div>
              ))}
            </LayerCard>
          </div>
        )}

        {!running && error && (
          <LoadError
            title="Couldn't run setup checks"
            hint="No background retries are running. Check your connection or permissions, then run the checks again."
            detail={error}
            onRetry={canRun ? () => void handleRunChecks() : undefined}
            retrying={running}
          />
        )}

        {!running && !error && result && banner && (
          <div className="space-y-3">
            <Alert variant={banner.variant}>
              <div className="space-y-0.5">
                <p className="text-sm font-semibold">{banner.title}</p>
                <p className="text-xs opacity-85">
                  {summarizeCounts(result.checks)} · Runtime:{" "}
                  {RUNTIME_LABELS[result.runtime]} · Checked at{" "}
                  {formatCheckedAt(result.checkedAt)}
                </p>
              </div>
            </Alert>

            {result.checks.length > 0 ? (
              <LayerCard className="divide-y divide-ui-line">
                {result.checks.map((check) => (
                  <SetupCheckRow key={check.id} check={check} />
                ))}
              </LayerCard>
            ) : (
              <LayerCard className="px-4 py-6 text-center text-xs text-ui-subtle">
                No dependency checks were returned by the server.
              </LayerCard>
            )}
          </div>
        )}

        {!running && !error && !result && (
          <LayerCard className="divide-y divide-ui-line">
            {SETUP_CHECK_DEFINITIONS.map((definition) => (
              <div key={definition.id} className="space-y-1 px-4 py-3.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-semibold text-ui-default">
                    {definition.label}
                  </span>
                  <Badge variant="neutral">Not run</Badge>
                </div>
                <p className="text-xs leading-relaxed text-ui-subtle">
                  {definition.description}
                </p>
              </div>
            ))}
          </LayerCard>
        )}
      </div>
    </SectionCard>
  );
}
