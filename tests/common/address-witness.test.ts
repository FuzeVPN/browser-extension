// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const page = readFileSync("tests/manual/address-witness.html", "utf8");
const script = /<script>([^]*)<\/script>/.exec(page)![1]!;
const HOME = "203.0.113.7";
const VPN = "198.51.100.20";

class Element {
  textContent = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  href = "";
  download = "";
  dataset: Record<string, string> = {};
  children: Element[] = [];
  private readonly listeners = new Map<string, (event: { target: Element }) => void>();
  append(child: Element) {
    this.children.push(child);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  addEventListener(name: string, listener: (event: { target: Element }) => void) {
    this.listeners.set(name, listener);
  }
  fire(name: string) {
    this.listeners.get(name)?.({ target: this });
  }
  click() {
    this.fire("click");
  }
}

/** The browser profile, which outlives the pages opened in it. */
class Storage {
  readonly items = new Map<string, string>();
  full = false;
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.full) throw new Error("QuotaExceededError");
    this.items.set(key, value);
  }
}

type Answer = string | Error | number;

/** Opens the page on that profile. `counter` stands for `performance.now`. */
function open(storage: Storage, network: { answer: Answer }) {
  const ids = [...page.matchAll(/ id="(\w+)"/g)].map(([, id]) => id!);
  const elements = new Map(ids.map((id) => [id, new Element()]));
  const files: string[] = [];
  const start = Date.now();
  const time = { counter: 0, moved: 0 };
  const timers: (() => void)[] = [];
  const confirm = vi.fn((_question: string) => true);
  const document = {
    title: "",
    getElementById: (id: string) => elements.get(id)!,
    createElement: () => new Element(),
  };
  const fetch = vi.fn(async (_url: string, _options: Record<string, unknown>) => {
    const { answer } = network;
    if (answer instanceof Error) throw answer;
    const code = typeof answer === "number" ? answer : 200;
    return { ok: code === 200, status: code, text: async () => `${String(answer)}\n` };
  });
  runInNewContext(script, {
    document,
    fetch,
    localStorage: storage,
    performance: { now: () => Date.now() - start - time.moved + time.counter },
    Date,
    AbortSignal,
    Blob: function (parts: string[]) {
      files.push(parts.join(""));
    },
    URL: { createObjectURL: () => "blob:journal", revokeObjectURL: () => undefined },
    navigator: { userAgent: "Test browser" },
    confirm,
    setTimeout: () => undefined,
    setInterval: (callback: () => void) => timers.push(callback),
  });
  const get = (id: string) => elements.get(id)!;
  const settle = () => vi.advanceTimersByTimeAsync(0);
  return {
    confirm,
    fetch,
    files,
    get,
    title: () => document.title,
    level: () => get("status").dataset.level,
    lines: () => get("journal").children.map(({ children }) => children[1]!.textContent),
    settle,
    /** The next reading, `ms` later, of which the browser counted `counted`. */
    async read(answer: Answer = network.answer, ms = 2_000, counted = ms) {
      network.answer = answer;
      vi.setSystemTime(Date.now() + ms);
      time.moved += ms;
      time.counter += counted;
      timers[0]!();
      await settle();
    },
    async check(value: boolean) {
      get("requested").checked = value;
      get("requested").fire("change");
      await settle();
    },
    async setHome(address: string) {
      get("home").value = address;
      get("saveHome").click();
      await settle();
    },
  };
}

beforeEach(() => vi.useFakeTimers({ now: Date.UTC(2026, 11, 26, 9) }));
afterEach(() => vi.useRealTimers());

describe("address witness page", () => {
  it("turns red when the home address appears while protection is requested, and stays red", async () => {
    const storage = new Storage();
    const witness = open(storage, { answer: HOME });
    await witness.settle();
    await witness.setHome(HOME);
    // At home without protection, then protected: nothing to report.
    expect(witness.level()).toBe("idle");
    await witness.read(VPN);
    await witness.check(true);
    await witness.read();
    expect(witness.level()).toBe("calm");
    expect(witness.get("seenHome").textContent).toBe("oui");
    expect(witness.get("seenOther").textContent).toBe("oui");
    // One single reading is enough, and a later good one does not erase it.
    await witness.read(HOME);
    expect(witness.level()).toBe("alarm");
    await witness.read(VPN);
    expect(witness.level()).toBe("alarm");
    expect(witness.title()).toMatch(/^ALARME/);
    expect(witness.lines().filter((line) => line.startsWith("ALARME"))).toHaveLength(1);
    // The browser closes and opens again.
    const reopened = open(storage, { answer: VPN });
    await reopened.settle();
    expect(reopened.level()).toBe("alarm");
    expect(reopened.get("requested").checked).toBe(true);
  });

  it("stays silent when the home address appears once protection is no longer requested", async () => {
    const witness = open(new Storage(), { answer: VPN });
    await witness.setHome(HOME);
    await witness.check(true);
    await witness.read();
    await witness.check(false);
    await witness.read(HOME);
    expect(witness.level()).toBe("idle");
    expect(witness.lines()[0]).toBe("Adresse de la maison (protection non demandée)");
  });

  it("judges the journal again when the house has changed address", async () => {
    const witness = open(new Storage(), { answer: HOME });
    await witness.setHome(HOME);
    await witness.check(true);
    await witness.read("192.0.2.4");
    expect(witness.level()).toBe("calm");
    await witness.setHome("192.0.2.4");
    expect(witness.level()).toBe("alarm");
  });

  it("asks before it takes for the house an address seen under protection", async () => {
    const witness = open(new Storage(), { answer: HOME });
    await witness.settle();
    witness.get("takeHome").click();
    expect(witness.confirm).not.toHaveBeenCalled();
    await witness.check(true);
    await witness.read(VPN);
    await witness.check(false);
    // Clicked before the first reading which follows the stop: this is still the VPN.
    witness.confirm.mockReturnValueOnce(false);
    witness.get("takeHome").click();
    expect(witness.confirm).toHaveBeenCalledTimes(1);
    expect(witness.level()).toBe("idle");
    // The house has changed address, and that one had been seen under protection.
    await witness.check(true);
    await witness.read("192.0.2.4");
    await witness.check(false);
    await witness.read("192.0.2.4");
    witness.get("takeHome").click();
    expect(witness.level()).toBe("alarm");
  });

  it("gives no good sign for a home address which it has never seen", async () => {
    const witness = open(new Storage(), { answer: VPN });
    // Copied with a mistake: the real one could then appear without any alarm.
    await witness.setHome("203.0.113.8");
    await witness.check(true);
    await witness.read();
    expect(witness.level()).toBe("warning");
    expect(witness.get("title").textContent).toBe("Adresse de la maison jamais vue");
  });

  it("notes the missing answers and never takes silence for a good sign", async () => {
    const witness = open(new Storage(), { answer: HOME });
    await witness.setHome(HOME);
    await witness.check(true);
    for (const answer of [new Error("refused"), 503, "<html>"] as const) {
      await witness.read(answer);
      expect(witness.level()).toBe("warning");
      expect(witness.get("address").textContent).toBe("aucune");
    }
    await witness.read(VPN);
    expect(witness.level()).toBe("calm");
    expect(witness.lines().slice(0, 3)).toEqual([
      `Adresse ${VPN} (protection demandée)`,
      "Réponse revenue après 6 s (3 lectures sans réponse)",
      "Pas de réponse : connexion coupée ou refusée (protection demandée)",
    ]);
  });

  it("shows sleeps, clock changes and the time spent closed", async () => {
    const storage = new Storage();
    const witness = open(storage, { answer: VPN });
    await witness.settle();
    await witness.read(VPN, 15 * 60_000);
    expect(witness.lines()[0]).toMatch(/^Trou de 15 min : ordinateur en veille/);
    // Outside Windows the counter of the browser stops during the sleep.
    await witness.read(VPN, 15 * 60_000, 0);
    expect(witness.lines()[0]).toBe(
      "L'horloge a avancé de 15 min d'un coup : ordinateur en veille, ou heure changée",
    );
    await witness.read(VPN, -3 * 3_600_000, 0);
    expect(witness.lines()[0]).toBe("L'horloge de l'ordinateur a reculé de 3 h");
    vi.setSystemTime(Date.now() + 60_000);
    const reopened = open(storage, { answer: VPN });
    await reopened.settle();
    expect(reopened.lines()[1]).toBe("Page rouverte après 1 min sans contrôle");
  });

  it("sends nothing but the reading, and exports the journal without the home address", async () => {
    const witness = open(new Storage(), { answer: HOME });
    await witness.settle();
    await witness.setHome(HOME);
    await witness.check(true);
    await witness.read();
    await witness.read(VPN);
    witness.get("export").click();
    expect(witness.files).toHaveLength(1);
    expect(witness.files[0]).toContain("Alarmes : 1");
    expect(witness.files[0]).toContain(VPN);
    expect(witness.files[0]).not.toContain(HOME);
    for (const [url, options] of witness.fetch.mock.calls) {
      expect(url).toBe("https://ipv4.icanhazip.com/");
      expect(Object.keys(options).sort()).toEqual([
        "cache",
        "credentials",
        "referrerPolicy",
        "signal",
      ]);
    }
    // The browser enforces the same limit, and the page takes nothing from elsewhere.
    expect(page).toContain("default-src 'none'; connect-src https://ipv4.icanhazip.com;");
    expect(page).not.toMatch(/\b(?:src|href)="/);
  });

  it("keeps its alarm, and says so, when the browser stops saving the journal", async () => {
    const storage = new Storage();
    const first = open(storage, { answer: VPN });
    await first.setHome(HOME);
    await first.check(true);
    const witness = open(storage, { answer: VPN });
    await witness.settle();
    storage.full = true;
    await witness.read();
    expect(witness.level()).toBe("warning");
    expect(witness.get("title").textContent).toBe("Le journal n'est plus enregistré");
    await witness.read(HOME);
    expect(witness.level()).toBe("alarm");
  });

  it("refuses a home address which is not one, and warns while it has none", async () => {
    const witness = open(new Storage(), { answer: VPN });
    await witness.settle();
    for (const address of ["", "maison", "300.1.1.1", "2001:db8::1"]) {
      await witness.setHome(address);
      expect(witness.get("title").textContent, address).toBe("Adresse de la maison inconnue");
    }
  });
});
