/**
 * Splits a comma-separated form value into trimmed, non-empty items. Same
 * rule as the server's kernel/text.SplitCSV, so a list typed in the UI is read
 * the way the API would read it.
 */
export function splitCSV(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}
