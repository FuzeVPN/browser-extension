// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import {
  FIT_LEVELS,
  POPUP_MAX_HEIGHT,
  PopupFitter,
  fitPopup,
  mayChangeHeight,
  openedHeight,
} from "../../src/ui/popup/fit";

/** The height which popup.css gives the popup from a page to the next. */
const USUAL_HEIGHT = 540;

/** A page whose height depends on the level its shell asks for. */
function page(heights: number[], initial?: string) {
  const shell: { dataset: DOMStringMap } = {
    dataset: initial === undefined ? {} : { fit: initial },
  };
  const measured: number[] = [];
  const height = () => {
    const level = Number(shell.dataset.fit ?? 0);
    measured.push(level);
    return heights[level] ?? heights.at(-1) ?? 0;
  };
  return { shell, height, measured };
}

describe("fitting the popup page to the height a browser gives it", () => {
  it("keeps the full layout of a page which fits", () => {
    const p = page([POPUP_MAX_HEIGHT, 580, 560, 540]);

    expect(fitPopup(p.shell, p.height)).toBe(0);
    expect(p.shell.dataset.fit).toBeUndefined();
    expect(p.measured).toEqual([0]);
  });

  it("tightens only as far as the page needs", () => {
    const p = page([620, 604, 590, 560]);

    expect(fitPopup(p.shell, p.height)).toBe(2);
    expect(p.shell.dataset.fit).toBe("2");
  });

  it("stops at the last level when the page still does not fit", () => {
    const p = page([900, 880, 860, 840]);

    expect(fitPopup(p.shell, p.height)).toBe(FIT_LEVELS);
    expect(p.shell.dataset.fit).toBe(String(FIT_LEVELS));
    expect(p.measured).toEqual([0, 1, 2, 3, 4]);
  });

  it("returns to the full layout once the content is shorter again", () => {
    const p = page([590, 570, 550, 530], "3");

    expect(fitPopup(p.shell, p.height)).toBe(0);
    expect(p.shell.dataset.fit).toBeUndefined();
  });

  it("treats a page of exactly the popup height as fitting", () => {
    const p = page([POPUP_MAX_HEIGHT + 1, POPUP_MAX_HEIGHT]);

    expect(fitPopup(p.shell, p.height)).toBe(1);
  });
});

/**
 * A popup whose window follows its page up to what the browser gives it. However little it
 * shows, the page keeps the usual height, or the one of a window told to be shorter.
 */
function popup(heights: number[], given: number) {
  const shell: { dataset: DOMStringMap } = { dataset: {} };
  let settled: (() => void) | null = null;
  const content = () =>
    Math.max(
      Math.min(USUAL_HEIGHT, window.room ?? USUAL_HEIGHT),
      heights[Number(shell.dataset.fit ?? 0)] ?? heights.at(-1) ?? 0,
    );
  const window = {
    given,
    /** What the browser gives of the height which the page asks for. */
    ratio: 1,
    room: null as number | null,
    setRoom(height: number | null) {
      window.room = height;
    },
    contentHeight: content,
    windowHeight: () => Math.min(content() * window.ratio, window.given),
    whenSettled(check: () => void) {
      settled = check;
    },
  };
  const fitter = new PopupFitter(shell, window);
  return {
    shell,
    fitter,
    window,
    /** The window has followed its page: what was waiting for that runs, once. */
    settle() {
      const check = settled;
      settled = null;
      check?.();
      return shell.dataset.fit;
    },
    scrolls: () => content() > window.windowHeight(),
  };
}

describe("fitting the popup page to a window which the browser makes shorter", () => {
  it("keeps the full layout in the usual window, whose height follows the page", () => {
    const p = popup([560, 540, 520, 500], POPUP_MAX_HEIGHT);

    expect(p.fitter.fit()).toBe(0);
    expect(p.settle()).toBeUndefined();
    expect(p.scrolls()).toBe(false);
  });

  it("tightens the page to a window which stopped growing below it", () => {
    // Zoomed to 125 %, the popup is given 480 px of the page's own.
    const p = popup([560, 520, 490, 470], 480);

    expect(p.fitter.fit()).toBe(0);
    expect(p.scrolls()).toBe(true);

    expect(p.settle()).toBe("3");
    expect(p.scrolls()).toBe(false);
    // The window now follows the shorter page: nothing more is learnt from it.
    expect(p.settle()).toBe("3");
  });

  it("OK ZOOM1 shows a page which would fit in full, without scrolling", () => {
    // The sign-in view, or a failure alone: only the usual height was too much.
    const p = popup([420, 400, 380, 360], 480);
    p.fitter.fit();
    expect(p.scrolls()).toBe(true);

    expect(p.settle()).toBeUndefined();
    expect(p.scrolls()).toBe(false);
    expect(p.settle()).toBeUndefined();
  });

  it("OK ZOOM1 does not follow down a window which stays a little shorter than its page", () => {
    // What a rounded zoom does: each page, however short, is given a hundredth less.
    const p = popup([420, 400, 380, 360], POPUP_MAX_HEIGHT);
    p.window.ratio = 0.99;
    p.fitter.fit();
    for (let step = 0; step < 20; step += 1) p.settle();

    expect(p.window.contentHeight()).toBeGreaterThan(530);
    expect(p.shell.dataset.fit).toBeUndefined();
  });

  it("OK ZOOM1 fits again a window which became well shorter", () => {
    const p = popup([590, 560, 480, 420], 560);
    p.fitter.fit();
    p.settle();
    expect(p.shell.dataset.fit).toBe("1");

    p.window.given = 480;
    p.fitter.fit();
    p.settle();
    expect(p.shell.dataset.fit).toBe("2");
    expect(p.scrolls()).toBe(false);
  });

  it("OK ZOOM1 gives the page its usual height back once the zoom or the screen changes", () => {
    const p = popup([420, 400, 380, 360], 480);
    p.fitter.fit();
    p.settle();
    expect(p.window.contentHeight()).toBe(480);

    p.window.given = POPUP_MAX_HEIGHT;
    p.fitter.windowChanged();
    p.settle();
    expect(p.window.contentHeight()).toBe(USUAL_HEIGHT);
  });

  it("tightens only as far as that window needs", () => {
    const p = popup([560, 530, 500, 470], 540);
    p.fitter.fit();
    expect(p.settle()).toBe("1");
  });

  it("keeps the limit it learnt when the content changes", () => {
    const heights = [560, 520, 490, 470];
    const p = popup(heights, 480);
    p.fitter.fit();
    p.settle();

    // A banner leaves: the page is fitted again, to the window it knows.
    heights.splice(0, 4, 540, 500, 476, 460);
    expect(p.fitter.fit()).toBe(2);
    expect(p.scrolls()).toBe(false);
  });

  it("stops at the last level in a window which nothing fits, without trying again", () => {
    const p = popup([700, 680, 660, 640], 480);
    p.fitter.fit();
    expect(p.settle()).toBe(String(FIT_LEVELS));
    const measured = vi.spyOn(p.window, "contentHeight");

    expect(p.settle()).toBe(String(FIT_LEVELS));
    // One look at the settled window, which teaches nothing new: no other fitting.
    expect(measured).toHaveBeenCalledTimes(1);
  });

  it("does not take a pixel of rounding for a window which stopped growing", () => {
    const p = popup([547, 520, 490, 470], POPUP_MAX_HEIGHT);
    // A fractional display scale: the window is reported one pixel under its page.
    p.window.windowHeight = () => 546;
    p.fitter.fit();
    expect(p.settle()).toBeUndefined();
  });

  it("returns to the full layout when the zoom or the screen changes", () => {
    const p = popup([560, 520, 490, 470], 480);
    p.fitter.fit();
    expect(p.settle()).toBe("3");

    p.window.given = POPUP_MAX_HEIGHT;
    p.fitter.windowChanged();
    expect(p.shell.dataset.fit).toBeUndefined();
    expect(p.settle()).toBeUndefined();
  });

  it("learns a new limit after such a change", () => {
    const p = popup([560, 520, 490, 470], 480);
    p.fitter.fit();
    p.settle();

    p.window.given = 530;
    p.fitter.windowChanged();
    expect(p.settle()).toBe("1");
  });

  it("returns to the full layout in a window resized taller than the limit learnt", () => {
    // The page opened in a tab, whose window the user then enlarges.
    const p = popup([560, 520, 490, 470], 480);
    p.fitter.fit();
    expect(p.settle()).toBe("3");

    p.fitter.windowResized();
    expect(p.shell.dataset.fit).toBe("3");

    p.window.given = 900;
    p.window.windowHeight = () => 900;
    p.fitter.windowResized();
    expect(p.shell.dataset.fit).toBeUndefined();
  });

  it("never fits to more than the usual height, however tall the window", () => {
    // In a tab the window is taller than a popup: the page is fitted as for a popup.
    const p = popup([620, 604, 590, 560], 900);
    p.window.windowHeight = () => 900;
    expect(p.fitter.fit()).toBe(2);
    expect(p.settle()).toBe("2");
  });
});

describe("the height an open disclosure adds", () => {
  const box = (height: number) => ({ getBoundingClientRect: () => ({ height }) });
  const disclosure = (height: number, summary: number | null) => ({
    ...box(height),
    querySelector: () => (summary === null ? null : box(summary)),
  });

  it("is what shows under the summary, fractions of a pixel included", () => {
    expect(openedHeight([disclosure(101.59375, 24)])).toBe(77.59375);
  });

  it("adds up over several disclosures", () => {
    expect(openedHeight([disclosure(100, 24), disclosure(60.5, 34)])).toBe(102.5);
  });

  it("is nothing when none is open", () => {
    expect(openedHeight([])).toBe(0);
  });

  it("is the whole height of a disclosure without a summary", () => {
    expect(openedHeight([disclosure(80, null)])).toBe(80);
  });

  it("is never negative", () => {
    expect(openedHeight([disclosure(20, 24)])).toBe(0);
  });
});

describe("the changes of the page which ask for a new fitting", () => {
  const shell = { name: "shell" };
  const node = { name: "node" };
  const now = (current: string | null) => () => current;

  it("counts a text or a node which changes", () => {
    expect(mayChangeHeight({ type: "characterData", target: node }, shell, now(null))).toBe(true);
    expect(mayChangeHeight({ type: "childList", target: node }, shell, now(null))).toBe(true);
  });

  it("counts an attribute whose value changes, a disclosure which opens for instance", () => {
    expect(
      mayChangeHeight(
        { type: "attributes", target: node, attributeName: "open", oldValue: null },
        shell,
        now(""),
      ),
    ).toBe(true);
    expect(
      mayChangeHeight(
        { type: "attributes", target: node, attributeName: "class", oldValue: "card" },
        shell,
        now("card hidden"),
      ),
    ).toBe(true);
  });

  it("leaves out an attribute set again to the value it had", () => {
    expect(
      mayChangeHeight(
        { type: "attributes", target: node, attributeName: "aria-busy", oldValue: "false" },
        shell,
        now("false"),
      ),
    ).toBe(false);
    expect(
      mayChangeHeight(
        { type: "attributes", target: node, attributeName: "hidden", oldValue: null },
        shell,
        now(null),
      ),
    ).toBe(false);
  });

  it("leaves out the level which the fitting writes on the shell", () => {
    expect(
      mayChangeHeight(
        { type: "attributes", target: shell, attributeName: "data-fit", oldValue: null },
        shell,
        now("3"),
      ),
    ).toBe(false);
  });

  it("counts the same attribute anywhere else, and any other attribute of the shell", () => {
    expect(
      mayChangeHeight(
        { type: "attributes", target: node, attributeName: "data-fit", oldValue: null },
        shell,
        now("3"),
      ),
    ).toBe(true);
    expect(
      mayChangeHeight(
        {
          type: "attributes",
          target: shell,
          attributeName: "data-account-unknown",
          oldValue: null,
        },
        shell,
        now(""),
      ),
    ).toBe(true);
  });
});

describe("the style sheet which the page is fitted with", () => {
  const css = readFileSync(
    new URL("../../src/ui/popup/popup.css", import.meta.url),
    "utf8",
  ).replace(/\/\*[\s\S]*?\*\//g, "");
  /** Properties which change what is painted, never the height that the fitting measures. */
  const PAINTED = ["background", "border-color", "color", "opacity", "transform"];

  it("OK ZOOM1 asks for no height which a shorter window would scroll", () => {
    const rule = (selector: string) =>
      new RegExp(`(?:^|\\n)${selector} \\{([^}]*)\\}`).exec(css)![1]!;
    for (const selector of ["body", "\\.shell"])
      expect(rule(selector)).toMatch(
        new RegExp(
          `min-height: min\\(${String(USUAL_HEIGHT)}px, var\\(--popup-window, ${String(USUAL_HEIGHT)}px\\)\\);`,
        ),
      );
  });

  it("OK ZOOM1 keeps at each level what the ones before it tighten", () => {
    const selectors = css.match(/\.shell(?::is\([^)]*\)|\[data-fit="\d"\])/g)!;
    const levels = selectors.map((selector) =>
      [...selector.matchAll(/data-fit="(\d)"/g)].map((match) => Number(match[1])),
    );

    expect(Math.max(...levels.flat())).toBe(FIT_LEVELS);
    for (const named of levels)
      expect(named).toEqual(
        Array.from({ length: FIT_LEVELS - named[0]! + 1 }, (_, index) => named[0]! + index),
      );
  });

  it("OK MVT1 lets no transition delay a change of size", () => {
    const transitions = [...css.matchAll(/transition:\s*([^;]+);/g)].map((match) => match[1]!);
    const animated = transitions
      .filter((value) => !/^none\b/.test(value))
      .flatMap((value) => value.split(",").map((part) => part.trim().split(/\s+/)[0]!));

    expect(animated.length).toBeGreaterThan(0);
    expect(animated.filter((property) => !PAINTED.includes(property))).toEqual([]);
    // Alone, a duration or a delay gives a transition to every property of what it applies
    // to. The others are refused as well, so that every transition is read above.
    expect(css).not.toMatch(/transition-(?:duration|delay|property|behavior)\s*:/);
  });

  it("OK MVT1 has no transition at all when the system asks for less motion", () => {
    const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{([^}]*)\}/g);

    expect(reduced).toHaveLength(1);
    expect(reduced![0]).toMatch(/\*,\s*\*::before,\s*\*::after\s*\{/);
    expect(reduced![0]).toMatch(/transition:\s*none !important;/);
  });
});
