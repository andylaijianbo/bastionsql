import type { DatasourceItem } from "./client";

/**
 * Rules shared by single-release promotion (Studio) and release batches
 * (Governance). Both build the same PromotionRequest, so they must agree on
 * which datasources can receive a release and which header input is valid.
 */

/** Production SQL datasources a promoted release can be mapped to. */
export function productionTargets(datasources: DatasourceItem[]): DatasourceItem[] {
  return datasources.filter((ds) => ds.environment === "prod" && !ds.dialect.startsWith("http"));
}

/**
 * Parses the upstream header JSON typed by the promoter. Blank input is valid
 * and means no headers; anything other than an object of strings is invalid.
 */
export function parseUpstreamHeaders(text: string): { valid: boolean; headers?: Record<string, string> } {
  if (!text.trim()) return { valid: true };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && Object.values(parsed).every((v) => typeof v === "string")) {
      return { valid: true, headers: parsed as Record<string, string> };
    }
  } catch {
    // An incomplete header object cannot be submitted.
  }
  return { valid: false };
}
