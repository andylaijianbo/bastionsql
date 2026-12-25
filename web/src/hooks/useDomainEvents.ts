import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateAreas, type AffectedArea } from "../api/queryKeys";

const SSE_DEBOUNCE_MS = 200;

// Subscribe to Control Plane SSE domain events and coalesce bursts before
// invalidating affected TanStack Query caches.
export function useDomainEvents(enabled: boolean): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      return;
    }
    const pending = new Set<AffectedArea>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      if (pending.size === 0) return;
      const areas = [...pending];
      pending.clear();
      void invalidateAreas(qc, ...areas);
    };
    const schedule = (areas: AffectedArea[]) => {
      for (const area of areas) pending.add(area);
      if (timer === null) {
        timer = setTimeout(flush, SSE_DEBOUNCE_MS);
      }
    };
    const es = new EventSource("/api/v1/events", { withCredentials: true });
    const onDomain = (msg: MessageEvent) => {
      let evType = "";
      try {
        const parsed = JSON.parse(String(msg.data || "{}")) as { type?: string };
        evType = parsed.type || "";
      } catch {
        // fallback to targeted refresh
      }
      // An event without a type refreshes everything.
      const areas: AffectedArea[] = ["activity"];
      const on = (match: RegExp, area: AffectedArea) => {
        if (!evType || match.test(evType)) areas.push(area);
      };
      on(/^datasource/, "datasources");
      on(/^(api|release|candidate)/, "releases");
      on(/^(release|binding|consumer|datasource|grant)/, "dependencies");
      on(/^(consumer|binding|grant|access_request)/, "access");
      on(/^component/, "components");
      on(/^(account|role)/, "identity");
      on(/^webhook/, "webhooks");
      schedule(areas);
    };
    es.addEventListener("domain", onDomain);
    return () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending.clear();
      es.removeEventListener("domain", onDomain);
      es.close();
    };
  }, [enabled, qc]);
}
