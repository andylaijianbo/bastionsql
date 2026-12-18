import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CopyButton } from "../components/ui";
import i18n from "../i18n";

describe("CopyButton", () => {
  it("uses the shared translated labels by default", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await i18n.changeLanguage("en");
    render(<CopyButton value="payload" />);
    const button = screen.getByRole("button", { name: "Copy" });

    await act(async () => {
      fireEvent.click(button);
    });
    expect(writeText).toHaveBeenCalledWith("payload");
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("follows the active locale and honours label overrides", async () => {
    await i18n.changeLanguage("zh");
    try {
      render(<CopyButton value="payload" />);
      expect(screen.getByRole("button", { name: "复制" })).toBeInTheDocument();

      render(<CopyButton value="payload" label="Copy Mock URL" />);
      expect(screen.getByRole("button", { name: "Copy Mock URL" })).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});
