import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { BastionApiError } from "../api/client";
import QueryError from "../components/QueryError";

function query(error: unknown) {
  return {
    isError: error !== undefined,
    error,
    refetch: vi.fn(),
  };
}

describe("QueryError", () => {
  it("renders the failed message and trace id and retries failed queries", async () => {
    const user = userEvent.setup();
    const failed = query(new BastionApiError(500, { code: "INTERNAL", message: "boom", traceId: "abc123" }));
    const ok = query(undefined);
    render(<QueryError queries={[ok, failed]} />);

    expect(screen.getByRole("alert")).toHaveTextContent("Failed to load data: boom");
    expect(screen.getByText(/abc123/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(failed.refetch).toHaveBeenCalledTimes(1);
    expect(ok.refetch).not.toHaveBeenCalled();
  });

  it("renders nothing when every query succeeded", () => {
    render(<QueryError queries={[query(undefined)]} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
