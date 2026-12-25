import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeAll, vi } from "vitest";
import i18n from "../i18n";
import { zh } from "../i18n/zh";

beforeAll(async () => {
  i18n.addResourceBundle("zh", "translation", zh.translation, true, true);
  await i18n.changeLanguage("en");
  // jsdom has no modal dialog methods; mirror the open attribute so Sheet and ConfirmDialog behave.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
