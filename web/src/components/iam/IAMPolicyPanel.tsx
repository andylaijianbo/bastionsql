import { useTranslation } from "react-i18next";
import { ShieldCheck } from "lucide-react";
import type { PolicyInfo } from "../../api/client";
import { Badge, EmptyState, Panel } from "../ui";

interface IAMPolicyPanelProps {
  policy?: PolicyInfo | null;
}

export default function IAMPolicyPanel({ policy }: IAMPolicyPanelProps) {
  const { t } = useTranslation();

  if (!policy) {
    return <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title={t("common.noData")} />;
  }

  return (
    <div className="space-y-5">
      <Panel title={t("iam.policyMetaTitle")}>
        <dl className="grid gap-px overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4">
          <div className="bg-[var(--bg-surface)] px-3 py-2.5">
            <dt className="text-xs text-[var(--text-muted)]">{t("iam.policyAdrReference")}</dt>
            <dd className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)]">ADR-{policy.adr}</dd>
          </div>
          <div className="bg-[var(--bg-surface)] px-3 py-2.5">
            <dt className="text-xs text-[var(--text-muted)]">{t("common.version")}</dt>
            <dd className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)]">v{policy.version}</dd>
          </div>
          <div className="bg-[var(--bg-surface)] px-3 py-2.5">
            <dt className="text-xs text-[var(--text-muted)]">{t("common.source")}</dt>
            <dd className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)]">{policy.source || "embedded"}</dd>
          </div>
          <div className="bg-[var(--bg-surface)] px-3 py-2.5">
            <dt className="text-xs text-[var(--text-muted)]">{t("iam.policyHash")}</dt>
            <dd className="mt-0.5 truncate font-mono text-xs text-[var(--text-secondary)]" title={policy.hash}>{policy.hash}</dd>
          </div>
        </dl>
      </Panel>

      <Panel title={t("iam.policyRulesTitle", { count: policy.rules?.length || 0 })} noPad>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--text-muted)]">
                <th className="px-4 py-2.5 font-medium">{t("iam.ruleId")}</th>
                <th className="px-4 py-2.5 font-medium">{t("iam.appliesTo")}</th>
                <th className="px-4 py-2.5 font-medium">{t("iam.outcome")}</th>
                <th className="px-4 py-2.5 font-medium">{t("iam.requiredRole")}</th>
                <th className="px-4 py-2.5 font-medium">{t("iam.requiredCount")}</th>
                <th className="px-4 py-2.5 font-medium">{t("iam.environments")}</th>
              </tr>
            </thead>
            <tbody>
              {(policy.rules || []).map((rule) => (
                <tr key={rule.id} className="border-b border-[var(--border-subtle)]/70 last:border-b-0">
                  <td className="px-4 py-2.5 font-mono font-semibold text-[var(--text-primary)]">{rule.id}</td>
                  <td className="px-4 py-2.5 font-mono text-[var(--text-secondary)]">{rule.appliesTo || rule.id}</td>
                  <td className="px-4 py-2.5">
                    <Badge tone={rule.outcome === "Block" ? "danger" : rule.outcome === "Approval" ? "warning" : "accent"}>
                      {rule.outcome}
                    </Badge>
                  </td>
                  <td className="px-4 py-2.5 font-mono text-[var(--text-primary)]">{rule.requiredRole || "-"}</td>
                  <td className="tabular-nums px-4 py-2.5 font-mono text-[var(--text-secondary)]">{rule.requiredCount || 1}</td>
                  <td className="px-4 py-2.5 font-mono text-xs text-[var(--text-muted)]">
                    {rule.environments?.length ? rule.environments.join(", ") : "dev, test, prod"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}
