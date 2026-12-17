import type { Notice } from "../ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound } from "lucide-react";
import { api, errorMessage } from "../../api/client";
import { NoticeBanner, Panel, btnPrimaryCls, btnSecondaryCls, inputCls } from "../ui";

interface DeviceAuthCardProps {
  initialCode: string;
  onReturn: () => void;
}

export default function DeviceAuthCard({ initialCode, onReturn }: DeviceAuthCardProps) {
  const { t } = useTranslation();
  const [code, setCode] = useState(initialCode);
  const [notice, setNotice] = useState<Notice | null>(null);

  const decide = async (approved: boolean) => {
    setNotice(null);
    try {
      await api.approveDevice(code.trim(), approved);
      setNotice({ kind: "ok", text: t(approved ? "deviceAuth.approvedMsg" : "deviceAuth.deniedMsg") });
    } catch (err) {
      setNotice({ kind: "err", text: errorMessage(err) });
    }
  };

  return (
    <div className="mx-auto max-w-lg py-8">
      <Panel title={t("deviceAuth.title")}>
        <div className="space-y-4">
          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{t("deviceAuth.subtitle")}</p>
          {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t("deviceAuth.codeLabel")}
            </label>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder={t("deviceAuth.codePlaceholder")}
              className={`${inputCls} font-mono text-sm tracking-wider`}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!code.trim()}
              onClick={() => void decide(true)}
              className={btnPrimaryCls}
            >
              <KeyRound className="h-3.5 w-3.5" />
              {t("deviceAuth.approveBtn")}
            </button>
            <button
              type="button"
              disabled={!code.trim()}
              onClick={() => void decide(false)}
              className={btnSecondaryCls}
            >
              {t("deviceAuth.denyBtn")}
            </button>
            <button type="button" onClick={onReturn} className={btnSecondaryCls}>
              {t("deviceAuth.returnBtn")}
            </button>
          </div>
        </div>
      </Panel>
    </div>
  );
}
