"use client";

import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { successMessage } from "@/lib/api/fetcher";
import {
  getGetProjectQueryKey,
  useUpdateProject,
} from "@/lib/api/generated/projects/projects";

/**
 * The switch that lets agents move tickets to Ready and Done. It saves at once and alone, not
 * with `SettingsForm`, which sends every switch: an old tab could turn this one back on.
 */
export const AgentMoveSetting = ({
  projectId,
  agentFullMove,
  canEditSettings,
}: {
  projectId: string;
  agentFullMove: boolean;
  canEditSettings: boolean;
}) => {
  const queryClient = useQueryClient();
  const update = useUpdateProject({
    mutation: {
      onSuccess: async (res) => {
        toast.success(successMessage(res));
        await queryClient.invalidateQueries({
          queryKey: getGetProjectQueryKey(projectId),
        });
      },
      onError: (err) => toast.error(err.message),
    },
  });

  return (
    <section id="agents" className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold tracking-tight">Agents</h2>
      <label className="flex items-center gap-4 rounded-xl border bg-card px-4 py-3">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="font-medium">Agents can move to Ready and Done</span>
          <span className="text-sm text-muted-foreground">
            When its person says so, an agent can make both moves, within that
            person&rsquo;s role. When off, people make them here. Where GitHub
            moves merged tickets to Done, agents leave Done to it. Saves right
            away.
          </span>
        </span>
        <Switch
          aria-label="Agents can move to Ready and Done"
          checked={agentFullMove}
          disabled={!canEditSettings || update.isPending}
          onCheckedChange={(checked) =>
            update.mutate({ projectId, data: { agentFullMove: checked } })
          }
        />
      </label>
    </section>
  );
};
