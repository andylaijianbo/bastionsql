import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type PublishedAPIItem } from "../api/client";
import { queryKeys } from "../api/queryKeys";

/**
 * Effective fields a binding with the selected fields would expose on this
 * release. With no selection the release contract is the answer and nothing
 * is fetched. If the server has moved to a newer release, the catalog list is
 * refreshed and the preview reports an error instead of stale fields.
 */
export function useBindingPreview(release: PublishedAPIItem, selected: string[]) {
  const qc = useQueryClient();
  const fields = [...new Set(selected.map((name) => name.trim()).filter(Boolean))].sort();
  const preview = useQuery({
    queryKey: queryKeys.fieldScope(release.id, release.environment, release.activeReleaseNo, fields),
    queryFn: () => api.getFieldScope(release.id, release.environment, fields),
    enabled: fields.length > 0,
  });
  const changed = Boolean(preview.data && preview.data.releaseNo !== release.activeReleaseNo);
  useEffect(() => {
    if (changed) void qc.invalidateQueries({ queryKey: queryKeys.publishedAPIs(release.environment) });
  }, [changed, qc, release.environment]);
  const error = fields.length > 0 && (changed || preview.isError);
  const scope = fields.length ? preview.data : release.contract;
  return { scope: error ? undefined : scope, ready: !error && Boolean(scope), error };
}

export type BindingPreview = ReturnType<typeof useBindingPreview>;
