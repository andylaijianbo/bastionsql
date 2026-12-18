import type { Notice } from "../ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api, errorMessage } from "../../api/client";
import { ActionButton, NoticeBanner, Panel, fieldLabelCls, inputCls } from "../ui";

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
    <div className="mx-auto max-w-md py-8">
      <Panel title={t("deviceAuth.title")}>
        <div className="space-y-4">
          {notice && <NoticeBanner kind={notice.kind} text={notice.text} />}
          <div>
            <label htmlFor="device-code" className={fieldLabelCls}>
              {t("deviceAuth.codeLabel")}
            </label>
            <input
              id="device-code"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder={t("deviceAuth.codePlaceholder")}
              className={`${inputCls} py-2.5 font-mono text-sm tracking-wider`}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <ActionButton
              variant="primary"
              disabled={!code.trim()}
              onClick={() => decide(true)}
            >
              {t("deviceAuth.approveBtn")}
            </ActionButton>
            <ActionButton
              variant="secondary"
              disabled={!code.trim()}
              onClick={() => decide(false)}
            >
              {t("deviceAuth.denyBtn")}
            </ActionButton>
            <ActionButton variant="secondary" onClick={onReturn}>
              {t("deviceAuth.returnBtn")}
            </ActionButton>
          </div>
        </div>
      </Panel>
    </div>
  );
}
