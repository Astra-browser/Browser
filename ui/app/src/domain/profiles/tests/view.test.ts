import { expect, it, vi } from "vitest";

vi.mock("$shared/ipc/bindings", () => ({ commands: {} }));
vi.mock("$shared/ipc/native-events", () => ({ events: {} }));
vi.mock("$shared/lib/drafts", () => ({ forgetDrafts: vi.fn() }));
vi.mock("$domain/operations", () => ({ settle: vi.fn(), operations: {} }));

import { asProfilesView } from "../profiles.svelte";

const avatar = { style: "initials" as const, color: 0, symbol: 0, revision: 1 };
const entry = { id: "p1", name: "Personal", kind: "default" as const, avatar };

it("rejects a roster payload without profiles instead of handing it to the renderer", () => {
  expect(asProfilesView({ current: "p1", private: false })).toBeNull();
  expect(asProfilesView(null)).toBeNull();
  expect(asProfilesView("nope")).toBeNull();
});

it("rejects an entry whose avatar shape is missing", () => {
  expect(
    asProfilesView({ current: "p1", private: false, profiles: [{ id: "p1", name: "Personal" }] }),
  ).toBeNull();
});

it("accepts the host roster shape", () => {
  expect(asProfilesView({ current: "p1", private: false, profiles: [entry] })).toEqual({
    current: "p1",
    private: false,
    profiles: [entry],
  });
});

it("keeps the optional private tab count only when it is a number or null", () => {
  expect(
    asProfilesView({ current: null, private: true, private_tabs: 2, profiles: [entry] }),
  ).toEqual({ current: null, private: true, private_tabs: 2, profiles: [entry] });
  expect(
    asProfilesView({ current: null, private: true, private_tabs: "2", profiles: [entry] }),
  ).toEqual({ current: null, private: true, profiles: [entry] });
});
