import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { splitCSV } from "../../text";
import { ActionButton, NoticeBanner, Sheet, btnSecondaryCls, fieldLabelCls, inputCls, selectCls } from "../ui";

export interface CreateConsumerInput {
  name: string;
  kind: string;
  team?: string;
  allowedCidrs?: string[];
}

interface CreateConsumerSheetProps {
  open: boolean;
  onClose: () => void;
  /** Returns an error message, or null once the consumer has been created. */
  onCreate: (input: CreateConsumerInput) => Promise<string | null>;
}

export default function CreateConsumerSheet({ open, onClose, onCreate }: CreateConsumerSheetProps) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [kind, setKind] = useState("agent");
  const [team, setTeam] = useState("");
  const [cidrs, setCidrs] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) return;
    setName("");
    setKind("agent");
    setTeam("");
    setCidrs("");
    setError(null);
    setSubmitting(false);
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    const allowedCidrs = splitCSV(cidrs);
    const failure = await onCreate({
      name: name.trim(),
      kind,
      team: team.trim() || undefined,
      allowedCidrs: allowedCidrs.length > 0 ? allowedCidrs : undefined,
    });
    setSubmitting(false);
    if (failure) setError(failure);
    else onClose();
  };

  return (
    <Sheet open={open} onClose={onClose} title={t("consumers.createTitle")}>
      <form onSubmit={submit} className="space-y-4">
        {error && <NoticeBanner kind="err" text={error} />}
        <div>
          <label htmlFor="consumer-name" className={fieldLabelCls}>{t("consumers.nameLabel")}</label>
          <input
            id="consumer-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("consumers.consumerNamePlaceholder")}
            required
            className={inputCls}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="consumer-kind" className={fieldLabelCls}>{t("consumers.kindLabel")}</label>
            <select id="consumer-kind" value={kind} onChange={(e) => setKind(e.target.value)} className={`${selectCls} w-full`}>
              <option value="agent">agent</option>
              <option value="service">service</option>
              <option value="app">app</option>
            </select>
          </div>
          <div>
            <label htmlFor="consumer-team" className={fieldLabelCls}>{t("consumers.teamLabel")}</label>
            <input
              id="consumer-team"
              value={team}
              onChange={(e) => setTeam(e.target.value)}
              placeholder="data-platform"
              className={inputCls}
            />
          </div>
        </div>
        <div>
          <label htmlFor="consumer-cidrs" className={fieldLabelCls}>{t("consumers.cidrsLabel")}</label>
          <input
            id="consumer-cidrs"
            value={cidrs}
            onChange={(e) => setCidrs(e.target.value)}
            placeholder={t("consumers.cidrsPlaceholder")}
            className={`${inputCls} font-mono`}
          />
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className={btnSecondaryCls}>{t("common.cancel")}</button>
          <ActionButton type="submit" variant="primary" pending={submitting} disabled={!name.trim()}>
            <Plus className="h-3.5 w-3.5" />
            {t("consumers.createSubmit")}
          </ActionButton>
        </div>
      </form>
    </Sheet>
  );
}
