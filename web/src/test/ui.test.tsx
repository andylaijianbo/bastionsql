import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CopyButton, TabButton } from "../components/ui";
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

describe("TabButton", () => {
  it("defaults to the accent look at medium padding", () => {
    render(
      <div role="tablist">
        <TabButton selected onClick={() => {}}>Active</TabButton>
        <TabButton selected={false} onClick={() => {}}>Idle</TabButton>
      </div>,
    );
    const [active, idle] = screen.getAllByRole("tab");
    expect(active).toHaveAttribute("aria-selected", "true");
    expect(active).toHaveClass("rounded-lg", "px-3", "py-1.5", "ring-1", "bg-[var(--accent-soft)]");
    expect(active).not.toHaveClass("text-[var(--text-secondary)]");
    expect(idle).toHaveAttribute("aria-selected", "false");
    expect(idle).toHaveClass("text-[var(--text-secondary)]", "hover:bg-[var(--bg-hover)]");
    expect(idle).not.toHaveClass("bg-[var(--accent-soft)]", "ring-1");
  });

  it("renders each variant and size, and appends caller layout classes", () => {
    render(
      <div role="tablist">
        <TabButton selected onClick={() => {}} variant="accentFlat">Flat</TabButton>
        <TabButton selected={false} onClick={() => {}} variant="accentFlat">Flat idle</TabButton>
        <TabButton selected onClick={() => {}} variant="segmented" size="sm">Segment</TabButton>
        <TabButton selected onClick={() => {}} variant="segmented" size="smWide">Segment wide</TabButton>
        <TabButton selected onClick={() => {}} className="shrink-0 whitespace-nowrap">Compact</TabButton>
      </div>,
    );
    const [flat, flatIdle, segment, segmentWide, compact] = screen.getAllByRole("tab");
    expect(flat).toHaveClass("bg-[var(--accent-soft)]", "rounded-lg", "px-3", "py-1.5");
    expect(flat).not.toHaveClass("ring-1", "hover:bg-[var(--bg-hover)]");
    expect(flatIdle).toHaveClass("hover:text-[var(--text-primary)]");
    expect(flatIdle).not.toHaveClass("hover:bg-[var(--bg-hover)]");
    expect(segment).toHaveClass("rounded-md", "px-2.5", "py-1", "bg-[var(--bg-surface)]", "shadow-xs");
    expect(segmentWide).toHaveClass("rounded-md", "px-3", "py-1", "bg-[var(--bg-surface)]", "shadow-xs");
    expect(segmentWide).not.toHaveClass("px-2.5", "py-1.5");
    expect(compact).toHaveClass("px-3", "py-1.5", "shrink-0", "whitespace-nowrap");
  });
});
