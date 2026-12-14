import { describe, expect, it } from "vitest";
import { KOFI_PAGE_ID, KOFI_PAGE_URL } from "../shared/kofiPage";
import { kofiButtonText, kofiDrawOptions, KOFI_BUTTON_FIT_CSS, KOFI_REMOVAL_SELECTORS, KOFI_SRC, removeKofi } from "./kofi";

describe("kofi widget", () => {
  it("uses the publisher floating-chat snippet", () => {
    expect(KOFI_SRC).toBe("https://storage.ko-fi.com/cdn/scripts/overlay-widget.js");
    expect(kofiDrawOptions()).toEqual({
      type: "floating-chat",
      "floating-chat.donateButton.text": "Support me",
      "floating-chat.donateButton.background-color": "#323842",
      "floating-chat.donateButton.text-color": "#fff",
    });
    expect(kofiButtonText("el")).toBe("Στήριξέ με");
    expect(kofiDrawOptions("el")["floating-chat.donateButton.text"]).toBe("Στήριξέ με");
    expect(KOFI_BUTTON_FIT_CSS).toContain("overflow: hidden");
    expect(KOFI_BUTTON_FIT_CSS).toContain("nowrap");
    expect(KOFI_PAGE_ID).toBe("hellenicdev");
    expect(KOFI_PAGE_URL).toBe("https://ko-fi.com/hellenicdev");
  });

  it("removes the widget after consent is withdrawn", () => {
    const removed: string[] = [];
    removeKofi({
      querySelectorAll(selector: string) {
        return [{ remove: () => removed.push(selector) }];
      },
    });
    expect(removed).toEqual([...KOFI_REMOVAL_SELECTORS]);
    expect(KOFI_REMOVAL_SELECTORS.some((selector) => selector.includes("ko-fi"))).toBe(true);
  });
});
