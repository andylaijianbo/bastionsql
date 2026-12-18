import type { TFunction } from "i18next";

/**
 * Rewrites a raw acceptance case error from the API into a plain sentence.
 * Messages the UI does not know are returned unchanged.
 *
 * Raw errors join per-channel checks with "; " and prefix each with the
 * channel ("http: …"). The case row already shows which channel failed, so
 * the prefix is dropped and identical results collapse into one sentence.
 */
export function acceptanceFailureText(raw: string, t: TFunction): string {
  if (!raw) return "";
  const parts = raw
    .split("; ")
    .map((part) => humanizeCaseError(part.replace(/^(?:http|mcp):\s*/i, "").trim(), t))
    .filter(Boolean);
  return [...new Set(parts)].join("; ");
}

function humanizeCaseError(raw: string, t: TFunction): string {
  let match: RegExpMatchArray | null;

  if ((match = raw.match(/^expected >= (\d+) row\(s\), got (\d+)$/))) {
    const min = Number(match[1]);
    const got = Number(match[2]);
    return got === 0
      ? t("governance.acceptanceErrors.noRows", { min })
      : t("governance.acceptanceErrors.tooFewRows", { got, min });
  }
  if (raw === "expected fields but no rows were returned") {
    return t("governance.acceptanceErrors.noRowsForFields");
  }
  if (raw === "expected a result row object") {
    return t("governance.acceptanceErrors.badRow");
  }
  if (raw === "no acceptance cases configured; add at least one case before proposing or activating") {
    return t("governance.acceptanceErrors.noCasesConfigured");
  }
  if (raw === "AcceptanceChannelRunner not configured") {
    return t("governance.acceptanceErrors.runnerMissing");
  }
  if ((match = raw.match(/^expected ok=(true|false) got ok=(true|false)(?: \((.*)\))?$/))) {
    if (match[1] === "true") {
      const code = match[3]?.match(/"code"\s*:\s*"([^"]+)"/)?.[1];
      return code
        ? t("governance.acceptanceErrors.expectedSuccessCode", { code })
        : t("governance.acceptanceErrors.expectedSuccess");
    }
    return t("governance.acceptanceErrors.expectedFailure");
  }
  if ((match = raw.match(/^expected business error (\S+), got "(.*)"$/))) {
    return t("governance.acceptanceErrors.wrongErrorCode", { expected: match[1], actual: match[2] });
  }
  if ((match = raw.match(/^forbidden column "(.*)" leaked into response row$/))) {
    return t("governance.acceptanceErrors.forbiddenField", { field: match[1] });
  }
  if ((match = raw.match(/^expected field "(.*)" missing from response row$/))) {
    return t("governance.acceptanceErrors.missingField", { field: match[1] });
  }
  if ((match = raw.match(/^row (\d+) field "(.*)" differs from the expected value$/))) {
    return t("governance.acceptanceErrors.wrongValue", { row: match[1], field: match[2] });
  }
  if ((match = raw.match(/^row (\d+) field "(.*)" must have JSON type "(.*)"$/))) {
    return t("governance.acceptanceErrors.wrongType", { row: match[1], field: match[2], type: match[3] });
  }
  if ((match = raw.match(/^row (\d+) field "(.*)" does not match the "(.*)" mask$/))) {
    return t("governance.acceptanceErrors.wrongMask", { row: match[1], field: match[2], mask: match[3] });
  }
  return raw;
}
