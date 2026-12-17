import type { Notice } from "../components/ui";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { FileCheck2, KeyRound } from "lucide-react";
import { api, errorMessage } from "../api/client";
import { queryKeys } from "../api/queryKeys";
import ReleaseBatchesPanel from "../components/governance/ReleaseBatchesPanel";
import GrantReviewPanel from "../components/governance/GrantReviewPanel";
import { usePermissions } from "../components/permissions";
import AccessRequestCard from "../components/governance/AccessRequestCard";
import CandidateCard from "../components/governance/CandidateCard";
import GovernanceFilterBar from "../components/governance/GovernanceFilterBar";
import GovernanceQueueTabs from "../components/governance/GovernanceQueueTabs";
import type { FilterState, QueueTab } from "../components/governance/types";
import { EmptyState, NoticeBanner, PageHeader, btnSecondaryCls } from "../components/ui";
import QueryError from "../components/QueryError";

export default function GovernanceView() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { canAny } = usePermissions();
  const [panel, setPanel] = useState<"batches" | "reviews" | null>(null);

  const candsQ = useQuery({ queryKey: queryKeys.candidates, queryFn: () => api.listCandidates() });
  const reqsQ = useQuery({ queryKey: queryKeys.accessRequests, queryFn: () => api.listAccessRequests() });
  const [queueTab, setQueueTab] = useState<QueueTab>("candidates");
  const [commentById, setCommentById] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [stateFilter, setStateFilter] = useState<FilterState>("ALL");
  const [search, setSearch] = useState("");

  const act = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    setNotice(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: queryKeys.candidates });
      await qc.invalidateQueries({ queryKey: queryKeys.accessRequests });
      await qc.invalidateQueries({ queryKey: queryKeys.batches });
      await qc.invalidateQueries({ queryKey: queryKeys.bindings });
      await qc.invalidateQueries({ queryKey: queryKeys.myAppsAll });
      await qc.invalidateQueries({ queryKey: queryKeys.apis });
      await qc.invalidateQueries({ queryKey: queryKeys.audit });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  };

  const candidates = candsQ.data?.items || [];
  const accessRequests = reqsQ.data?.items || [];
  const pendingAccessCount = accessRequests.filter((r) => r.state === "PENDING").length;

  const filteredAccess = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return accessRequests;
    return accessRequests.filter(
      (r) =>
        r.consumerId.toLowerCase().includes(q) ||
        r.apiId.toLowerCase().includes(q) ||
        r.requestedBy.toLowerCase().includes(q)
    );
  }, [accessRequests, search]);

  const counts = useMemo(() => {
    const map: Record<FilterState, number> = {
      ALL: candidates.length,
      PROPOSED: 0,
      APPROVED: 0,
      ACTIVATED: 0,
      REJECTED: 0,
    };
    for (const c of candidates) {
      if (c.state === "PROPOSED" || c.state === "APPROVED" || c.state === "ACTIVATED" || c.state === "REJECTED") {
        map[c.state]++;
      }
    }
    return map;
  }, [candidates]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return candidates.filter((c) => {
      if (stateFilter !== "ALL" && c.state !== stateFilter) return false;
      if (!q) return true;
      return (
        c.apiId.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q) ||
        c.proposedBy.toLowerCase().includes(q)
      );
    });
  }, [candidates, stateFilter, search]);

  return (
    <div className="space-y-6">
      <PageHeader title={t("governance.title")} subtitle={t("governance.subtitle")} />

      <QueryError queries={[candsQ, reqsQ]} />

      <div className="flex flex-wrap gap-2">
        {canAny("api:propose","api:approve","api:activate") && <button type="button" className={btnSecondaryCls} aria-expanded={panel === "batches"} onClick={() => setPanel(panel === "batches" ? null : "batches")}>{t("ops.batches")}</button>}
        {canAny("api:approve","consumer:manage") && <button type="button" className={btnSecondaryCls} aria-expanded={panel === "reviews"} onClick={() => setPanel(panel === "reviews" ? null : "reviews")}>{t("ops.reviews")}</button>}
      </div>
      {panel === "batches" && <ReleaseBatchesPanel onReview={id => {setPanel(null); setSearch(id); setStateFilter("ALL"); setQueueTab("candidates");}} />}
      {panel === "reviews" && <GrantReviewPanel />}

      <GovernanceQueueTabs
        queueTab={queueTab}
        candidateCount={candidates.length}
        pendingAccessCount={pendingAccessCount}
        onQueueTabChange={setQueueTab}
      />

      <GovernanceFilterBar
        queueTab={queueTab}
        stateFilter={stateFilter}
        counts={counts}
        search={search}
        onStateFilterChange={setStateFilter}
        onSearchChange={setSearch}
      />

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {queueTab === "candidates" ? (
        <div className="space-y-4">
          {filtered.map((cand) => (
            <CandidateCard
              key={cand.id}
              candidate={cand}
              busy={busyId === cand.id}
              comment={commentById[cand.id] || ""}
              onCommentChange={(value) => setCommentById({ ...commentById, [cand.id]: value })}
              onRerunAcceptance={() =>
                act(cand.id, async () => {
                  await api.runAcceptance(cand.id);
                  setNotice({ kind: "ok", text: `Acceptance re-executed for ${cand.id}` });
                })
              }
              onApprove={() =>
                act(cand.id, async () => {
                  await api.approveCandidate(cand.id, commentById[cand.id] || "");
                  setNotice({ kind: "ok", text: `Approved ${cand.id}` });
                })
              }
              onReject={() =>
                act(cand.id, async () => {
                  await api.rejectCandidate(cand.id, commentById[cand.id] || "Needs revision");
                  setNotice({ kind: "ok", text: `Requested changes on ${cand.id}` });
                })
              }
              onActivate={() =>
                act(cand.id, async () => {
                  await api.activateCandidate(cand.id);
                  setNotice({ kind: "ok", text: `Activated release for ${cand.apiId}` });
                })
              }
            />
          ))}

          {filtered.length === 0 && (
            <EmptyState icon={<FileCheck2 className="h-5 w-5" />} title={t("common.noData")} />
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {filteredAccess.map((req) => (
            <AccessRequestCard
              key={req.id}
              request={req}
              busy={busyId === req.id}
              comment={commentById[req.id] || ""}
              onCommentChange={(value) => setCommentById({ ...commentById, [req.id]: value })}
              onApprove={() =>
                act(req.id, async () => {
                  await api.approveAccessRequest(req.id, commentById[req.id] || "");
                  setNotice({
                    kind: "ok",
                    text: `Approved & granted binding for ${req.consumerId} -> ${req.apiId}`,
                  });
                })
              }
              onReject={() =>
                act(req.id, async () => {
                  await api.rejectAccessRequest(req.id, commentById[req.id] || "Access denied");
                  setNotice({ kind: "ok", text: `Rejected access request ${req.id}` });
                })
              }
            />
          ))}

          {filteredAccess.length === 0 && (
            <EmptyState icon={<KeyRound className="h-5 w-5" />} title={t("common.noData")} />
          )}
        </div>
      )}
    </div>
  );
}
