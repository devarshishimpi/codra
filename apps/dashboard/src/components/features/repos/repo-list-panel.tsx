import { EmptyState, Input, Select } from "@codraoss/ui";
import { Search } from "lucide-react";
import type { RepoConfigRecord } from "@codraoss/schema";
import type { ModelOption, ModelRouteConfig } from "@client/components/features/models/model-route";
import { RepoRow } from "./repo-row";
import { repoId } from "./repo-route";

export interface RepoListPanelProps {
  repos: RepoConfigRecord[];
  filteredRepos: RepoConfigRecord[];
  globalConfig: ModelRouteConfig;
  modelOptions: ModelOption[];
  search: string;
  onSearchChange: (value: string) => void;
  statusFilter: string;
  onStatusFilterChange: (value: string) => void;
  strategyFilter: string;
  onStrategyFilterChange: (value: string) => void;
  pendingToggles: Set<string>;
  onToggleEnabled: (repo: RepoConfigRecord, enabled: boolean) => void;
  onEdit: (repo: RepoConfigRecord) => void;
}

export function RepoListPanel({
  filteredRepos,
  globalConfig,
  modelOptions,
  search,
  onSearchChange,
  statusFilter,
  onStatusFilterChange,
  strategyFilter,
  onStrategyFilterChange,
  pendingToggles,
  onToggleEnabled,
  onEdit,
}: RepoListPanelProps) {
  return (
    <div className="ui-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-col gap-2 border-b border-ui-line px-4 py-3 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <Search
            size={13}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ui-subtle"
          />
          <Input
            type="text"
            size="sm"
            placeholder="owner/repo..."
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            className="pl-8"
            aria-label="Search repositories"
          />
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="w-full sm:w-40">
            <Select
              value={statusFilter}
              onValueChange={onStatusFilterChange}
              placeholder="All statuses"
              options={[
                { value: "", label: "All statuses" },
                { value: "enabled", label: "Enabled" },
                { value: "paused", label: "Paused" },
              ]}
              triggerClassName="h-8 text-xs"
            />
          </div>
          <div className="w-full sm:w-40">
            <Select
              value={strategyFilter}
              onValueChange={onStrategyFilterChange}
              placeholder="All strategies"
              options={[
                { value: "", label: "All strategies" },
                { value: "custom", label: "Custom strategy" },
                { value: "global", label: "Global strategy" },
              ]}
              triggerClassName="h-8 text-xs"
            />
          </div>
        </div>
      </div>

      <div className="flex flex-1 flex-col divide-y divide-ui-line/60 overflow-y-auto">
        {filteredRepos.length === 0 ? (
          <EmptyState
            icon={<Search />}
            title="No repositories found"
            description="No repositories match your current search or filters."
            className="flex-1 rounded-none border-0"
          />
        ) : (
          filteredRepos.map((repo) => {
            const id = repoId(repo);
            return (
              <RepoRow
                key={id}
                repo={repo}
                globalConfig={globalConfig}
                modelOptions={modelOptions}
                togglePending={pendingToggles.has(id)}
                onToggleEnabled={onToggleEnabled}
                onEdit={onEdit}
              />
            );
          })
        )}
      </div>
    </div>
  );
}
