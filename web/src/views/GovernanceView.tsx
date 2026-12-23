import { queries } from "../api/queries";
import type { Notice } from "../components/ui";
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { FileCheck2, KeyRound } from "lucide-react";
import { api, candidateStates, errorMessage } from "../api/client";
import { invalidateAreas } from "../api/queryKeys";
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

// Each queue owns its drafts across tab switches. A decision locks only its own card.
function useReviewQueue(setNotice: (notice: Notice | null) => void) {
  const qc = useQueryClient();
  const [comments, setComments] = useState(new Map<string, string>());
  const [pending, setPending] = useState(new Set<string>());

  const cardProps = (id: string) => ({
    busy: pending.has(id),
    comment: comments.get(id) ?? "",
    onCommentChange: (value: string) => setComments((prev) => new Map(prev).set(id, value)),
  });

  const act = async (id: string, run: (comment: string) => Promise<unknown>, success: string) => {
    setPending((prev) => new Set(prev).add(id));
    setNotice(null);
    try {
      await run(comments.get(id) ?? "");
      setNotice({ kind: "ok", text: success });
      await invalidateAreas(qc, "releases", "access", "activity");
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    } finally {
      setPending((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  return { cardProps, act };
}

export default function GovernanceView() {
  const { t } = useTranslation();
  const { canAny } = usePermissions();
  const canReviewBatches = canAny("api:propose", "api:approve", "api:activate");
  const canReviewGrants = canAny("api:approve", "consumer:manage");
  const [tab, setTab] = useState<GovernanceTab>(() => {
    const params = new URLSearchParams(window.location.search);
    const requested = params.get("tab") as GovernanceTab | null;
    const valid: GovernanceTab[] = ["candidates", "requests", "batches", "reviews"];
    if (requested && valid.includes(requested)) return requested;
    return params.get("request") ? "requests" : "candidates";
  });

  const candsQ = useQuery(queries.candidates());
  const reqsQ = useQuery(queries.accessRequests());
  const [notice, setNotice] = useState<Notice | null>(null);
  const releases = useReviewQueue(setNotice);
  const requests = useReviewQueue(setNotice);
  const [stateFilter, setStateFilter] = useState<FilterState>("ALL");
  const [search, setSearch] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("candidate") || params.get("request") || "";
  });

  const candidates = candsQ.data?.items || [];
  const accessRequests = reqsQ.data?.items || [];
  const pendingAccessCount = accessRequests.filter((r) => r.state === "PENDING").length;
  const searchActive = search.trim() !== "";

  const filteredAccess = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return accessRequests;
    return accessRequests.filter(
      (r) =>
        r.id.toLowerCase().includes(q) ||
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
      <PageHeader
        title={t("governance.title")}
        actions={
          <GovernanceTabs
            tab={tab}
            candidateCount={candidates.length}
            pendingAccessCount={pendingAccessCount}
            canReviewBatches={canReviewBatches}
            canReviewGrants={canReviewGrants}
            onTabChange={setTab}
          />
        }
      />

      <QueryError queries={[candsQ, reqsQ]} />

      {(tab === "candidates" || tab === "requests") && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <GovernanceFilterBar
            queueTab={tab}
            stateFilter={stateFilter}
            counts={counts}
            search={search}
            onStateFilterChange={setStateFilter}
            onSearchChange={setSearch}
          />
        </div>
      )}

      {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}

      {tab === "candidates" && (
        <div className="space-y-4">
          {filtered.map((cand) => (
            <CandidateCard
              key={cand.id}
              candidate={cand}
              {...releases.cardProps(cand.id)}
              onRerunAcceptance={() =>
                releases.act(
                  cand.id,
                  () => api.runAcceptance(cand.id),
                  t("notices.acceptanceRerun", { id: cand.id })
                )
              }
              onApprove={() =>
                releases.act(
                  cand.id,
                  (comment) => api.approveCandidate(cand.id, comment),
                  t("notices.candidateApproved", { id: cand.id })
                )
              }
              onReject={() =>
                releases.act(
                  cand.id,
                  (comment) => api.rejectCandidate(cand.id, comment || t("notices.defaultRevisionComment")),
                  t("notices.changesRequested", { id: cand.id })
                )
              }
              onActivate={() =>
                releases.act(
                  cand.id,
                  () => api.activateCandidate(cand.id),
                  t("notices.releaseActivated", { api: cand.apiId })
                )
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
              {...requests.cardProps(req.id)}
              onApprove={() =>
                requests.act(
                  req.id,
                  (comment) => api.approveAccessRequest(req.id, comment),
                  t("notices.accessGranted", { consumer: req.consumerId, api: req.apiId })
                )
              }
              onReject={() =>
                requests.act(
                  req.id,
                  (comment) => api.rejectAccessRequest(req.id, comment || t("notices.defaultDenialComment")),
                  t("notices.accessRejected", { id: req.id })
                )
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
