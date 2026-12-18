import { queries } from "../api/queries";
import type { Notice } from "../components/ui";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { FileCheck2, KeyRound } from "lucide-react";
import { api, candidateStates, errorMessage } from "../api/client";
import { invalidateAreas, queryKeys } from "../api/queryKeys";
import ReleaseBatchesPanel from "./governance/ReleaseBatchesPanel";
import GrantReviewPanel from "./governance/GrantReviewPanel";
import { usePermissions } from "../components/permissions";
import AccessRequestCard from "../components/governance/AccessRequestCard";
import CandidateCard from "../components/governance/CandidateCard";
import GovernanceFilterBar from "../components/governance/GovernanceFilterBar";
import GovernanceTabs from "../components/governance/GovernanceTabs";
import type { FilterState, GovernanceTab } from "../components/governance/types";
import { EmptyState, NoticeBanner, PageHeader } from "../components/ui";
import QueryError from "../components/QueryError";

export default function GovernanceView() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { canAny } = usePermissions();
  const canReviewBatches = canAny("api:propose", "api:approve", "api:activate");
  const canReviewGrants = canAny("api:approve", "consumer:manage");
  const [tab, setTab] = useState<GovernanceTab>("candidates");

  const candsQ = useQuery(queries.candidates());
  const reqsQ = useQuery({ queryKey: queryKeys.accessRequests, queryFn: () => api.listAccessRequests() });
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
      await invalidateAreas(qc, "releases", "access", "activity");
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setBusyId(null);
    }
  };

  const candidates = candsQ.data?.items || [];
  const accessRequests = reqsQ.data?.items || [];
  const pendingAccessCount = accessRequests.filter((r) => r.state === "PENDING").length;
  const searchActive = search.trim() !== "";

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
      if (candidateStates.includes(c.state)) map[c.state]++;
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
      <PageHeader title={t("governance.title")} />

      <QueryError queries={[candsQ, reqsQ]} />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <GovernanceTabs
          tab={tab}
          candidateCount={candidates.length}
          pendingAccessCount={pendingAccessCount}
          canReviewBatches={canReviewBatches}
          canReviewGrants={canReviewGrants}
          onTabChange={setTab}
        />
        {(tab === "candidates" || tab === "requests") && (
          <GovernanceFilterBar
            queueTab={tab}
            stateFilter={stateFilter}
            counts={counts}
            search={search}
            onStateFilterChange={setStateFilter}
            onSearchChange={setSearch}
          />
        )}
      </div>

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {tab === "candidates" && (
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
                  setNotice({ kind: "ok", text: t("notices.acceptanceRerun", { id: cand.id }) });
                })
              }
              onApprove={() =>
                act(cand.id, async () => {
                  await api.approveCandidate(cand.id, commentById[cand.id] || "");
                  setNotice({ kind: "ok", text: t("notices.candidateApproved", { id: cand.id }) });
                })
              }
              onReject={() =>
                act(cand.id, async () => {
                  await api.rejectCandidate(cand.id, commentById[cand.id] || t("notices.defaultRevisionComment"));
                  setNotice({ kind: "ok", text: t("notices.changesRequested", { id: cand.id }) });
                })
              }
              onActivate={() =>
                act(cand.id, async () => {
                  await api.activateCandidate(cand.id);
                  setNotice({ kind: "ok", text: t("notices.releaseActivated", { api: cand.apiId }) });
                })
              }
            />
          ))}

          {filtered.length === 0 && (
            <EmptyState
              icon={<FileCheck2 className="h-5 w-5" />}
              title={t(searchActive || stateFilter !== "ALL" ? "governance.noMatches" : "governance.emptyCandidates")}
            />
          )}
        </div>
      )}

      {tab === "requests" && (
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
                    text: t("notices.accessGranted", { consumer: req.consumerId, api: req.apiId }),
                  });
                })
              }
              onReject={() =>
                act(req.id, async () => {
                  await api.rejectAccessRequest(req.id, commentById[req.id] || t("notices.defaultDenialComment"));
                  setNotice({ kind: "ok", text: t("notices.accessRejected", { id: req.id }) });
                })
              }
            />
          ))}

          {filteredAccess.length === 0 && (
            <EmptyState
              icon={<KeyRound className="h-5 w-5" />}
              title={t(searchActive ? "governance.noMatches" : "governance.emptyRequests")}
            />
          )}
        </div>
      )}

      {tab === "batches" && canReviewBatches && (
        <ReleaseBatchesPanel
          onReview={(id) => {
            setTab("candidates");
            setSearch(id);
            setStateFilter("ALL");
          }}
        />
      )}

      {tab === "reviews" && canReviewGrants && <GrantReviewPanel />}
    </div>
  );
}
