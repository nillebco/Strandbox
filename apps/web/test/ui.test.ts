import { describe, expect, it } from "vitest";
import { dateInputValue, dueLabel, hue, initials, syncTone } from "../src/ui.js";

describe("ui helpers", () => {
  it("derives two initials from an email address or a name", () => {
    expect(initials("alice.martin@example.com")).toBe("AM");
    expect(initials("bob@example.com")).toBe("BO");
    expect(initials("Weekend in the Alps")).toBe("WI");
    expect(initials("")).toBe("?");
  });

  it("gives the same hue to the same label, whatever its case", () => {
    expect(hue("Bob@Example.com")).toBe(hue("bob@example.com"));
    expect(hue("x")).toBeGreaterThanOrEqual(0);
    expect(hue("x")).toBeLessThan(360);
  });

  it("labels due dates relative to today, as local calendar days", () => {
    const now = new Date(2026, 11, 20, 23, 30); // Sunday 20 December 2026, late evening
    expect(dueLabel("2026-12-20", now)).toEqual({ text: "Today", late: false, soon: true });
    expect(dueLabel("2026-12-21", now)?.text).toBe("Tomorrow");
    expect(dueLabel("2026-12-19", now)).toEqual({ text: "Yesterday", late: true, soon: false });
    expect(dueLabel("2026-12-23", now)?.text).toBe("Wed");
    expect(dueLabel("2026-12-30", now)?.text).toBe("Wed 30");
    expect(dueLabel("2027-03-01", now)?.text).toBe("1 Mar 2027");
    expect(dueLabel("not a date", now)).toBeNull();
  });

  it("round-trips due values through the date input", () => {
    expect(dateInputValue("2026-12-21")).toBe("2026-12-21");
    expect(dateInputValue("2026-12-21T10:00:00Z")).toBe("2026-12-21");
    expect(dateInputValue(null)).toBe("");
  });

  it("maps the session status line to a pill tone", () => {
    expect(syncTone("Synced")).toBe("ok");
    expect(syncTone("Syncing…")).toBe("busy");
    expect(syncTone("Offline — 2 changes waiting")).toBe("offline");
    expect(syncTone("Reconnect Google")).toBe("attention");
  });
});
