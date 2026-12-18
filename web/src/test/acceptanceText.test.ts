import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { acceptanceFailureText } from "../components/governance/acceptanceText";

const text = (raw: string) => acceptanceFailureText(raw, i18n.t);

describe("acceptanceFailureText", () => {
  it("turns row-count assertions into plain sentences", () => {
    expect(text("http: expected >= 1 row(s), got 0")).toBe("No rows returned (expected at least 1)");
    expect(text("http: expected >= 3 row(s), got 1")).toBe("Got 1 rows (expected at least 3)");
  });

  it("drops channel prefixes and collapses identical channel results", () => {
    expect(text("http: expected >= 1 row(s), got 0; mcp: expected >= 1 row(s), got 0")).toBe(
      "No rows returned (expected at least 1)"
    );
    expect(text("http: expected >= 1 row(s), got 0; mcp: expected ok=true got ok=false")).toBe(
      "No rows returned (expected at least 1); Expected a successful call, but it failed"
    );
  });

  it("rewrites field and value assertions", () => {
    expect(text('http: forbidden column "ssn" leaked into response row')).toBe(
      "Response includes forbidden field ssn"
    );
    expect(text('http: row 2 field "email" does not match the "email" mask')).toBe(
      "Row 2, field email is not masked as email"
    );
    expect(text('http: expected ok=true got ok=false ({"error":{"code":"BASTION_OBO_REQUIRED"}})')).toBe(
      "Expected a successful call, but it failed (BASTION_OBO_REQUIRED)"
    );
  });

  it("passes unknown messages through unchanged", () => {
    expect(text("context deadline exceeded")).toBe("context deadline exceeded");
    expect(text("")).toBe("");
  });
});
