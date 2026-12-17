import { splitCSV } from "../../text";
import type { Notice } from "../ui";
import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, errorMessage, type SandboxCase } from "../../api/client";
import { queryKeys } from "../../api/queryKeys";
import { NoticeBanner, btnSecondaryCls, inputCls } from "../ui";

/** A run the user just made, offered as the starting point of a saved case. */
export type RunExample = Pick<SandboxCase, "draft" | "params" | "environment" | "releaseNo" | "oboUserId"> & {
  fields: string[];
  dryRun: boolean;
};

export default function SandboxCaseForm({ apiId, example }: { apiId: string; example: RunExample }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [minRows, setMinRows] = useState("0");
  const [required, setRequired] = useState<string[]>([]);
  const [forbidden, setForbidden] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const excluded = [...new Set(splitCSV(forbidden))];
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim() || excluded.some((f) => required.includes(f))) return;
    setBusy(true);
    setNotice(undefined);
    try {
      await api.saveSandboxCase(apiId, { name: name.trim(), params: example.params, expectMinRows: Number(minRows),
        expectFields: required, forbiddenFields: excluded, dryRun: example.dryRun, oboUserId: example.oboUserId,
        environment: example.environment, releaseNo: example.releaseNo, draft: example.draft });
      setNotice({ kind: "ok", text: t("sandbox.caseSaved") });
      await qc.invalidateQueries({queryKey:queryKeys.apiDetailAll});
    } catch (err) { setNotice({kind:"err",text:errorMessage(err)}); } finally {setBusy(false);}
  };
  return <details className="rounded-lg border border-[var(--border-subtle)] p-3 text-xs">
    <summary className="cursor-pointer font-semibold">{t("sandbox.saveCase")}</summary>
    <form className="mt-2 space-y-2" onSubmit={save}>
      <p>{t(example.draft ? "sandbox.draftInputs" : "sandbox.caseInputs", {env: example.environment, version: example.releaseNo})}{example.oboUserId && ` · OBO: ${example.oboUserId}`}</p>
      <pre className="max-h-20 overflow-auto">{JSON.stringify(example.params, null, 2)}</pre>
      <label className="block">{t("sandbox.caseName")}<input required value={name} className={inputCls} onChange={(e) => setName(e.target.value)} /></label>
      <label className="block">{t("sandbox.minRows")}<input required min="0" type="number" value={minRows} className={inputCls} onChange={(e) => setMinRows(e.target.value)} /></label>
      {!!example.fields.length && <fieldset><legend>{t("sandbox.requiredFields")}</legend><div className="flex flex-wrap gap-2">
        {example.fields.map((f) => <label key={f}><input type="checkbox" checked={required.includes(f)}
          onChange={(e) => setRequired(e.target.checked ? [...required, f] : required.filter((name) => name !== f))} /> {f}</label>)}
      </div></fieldset>}
      <label className="block">{t("sandbox.forbiddenFields")}<input className={inputCls} value={forbidden} onChange={(e) => setForbidden(e.target.value)} /></label>
      {excluded.some((f) => required.includes(f)) && <p role="alert">{t("sandbox.conflictingFields")}</p>}
      {notice && <NoticeBanner {...notice} />}
      <button type="submit" className={btnSecondaryCls} disabled={busy || notice?.kind === "ok" || !name.trim() || excluded.some((f) => required.includes(f))}>{t("common.save")}</button>
    </form>
  </details>;
}
