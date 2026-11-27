import { describe, expect, it } from "vitest";
import { modulePackageSchema } from "@coc-room/protocol";
import { associationsOf, buildAssociationIndex, limitAssociations } from "./module-associations";

const base = { description: "", sourceRefs: [] };
const place = (id: string) => ({ ...base, id, name: "301", aliases: [] });
const fixture = {
  schemaVersion: 1, moduleId: "module-a", revision: 1, overview: "", sourceDocuments: [], chapters: [], extensions: {},
  metadata: { title: "两间房", language: "zh", authors: [], summary: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
  locations: [place("loc-a"), place("loc-b")], npcs: [], keeperNotes: [], handouts: [],
  clues: [{ ...base, id: "clue-one", name: "窗台上的木盒", isCore: false, revealText: "" }],
  suggestedChecks: [{ id: "check-one", skill: "鑑定", difficulty: "regular", purpose: "估價木盒。", onSuccess: "", onFailure: "", sourceRefs: [] }],
  scenes: [{ ...base, id: "one-scene", name: "走访", synopsis: "", keeperNotes: "", locationIds: ["loc-a", "loc-b"], npcIds: [], clueIds: ["clue-one"], handoutIds: [], suggestedCheckIds: ["check-one"] }],
  relations: [],
};

describe("module associations", () => {
  it("distinguishes evidence for exact ownership from co-occurrence even for locations of the same name", () => {
    const index = buildAssociationIndex(modulePackageSchema.parse({ ...fixture,
      items: [{ ...base, id: "item-one", name: "木盒" }],
      relations: [{ ...base, id: "item-place", fromEntityId: "item-one", toEntityId: "loc-a", kind: "located_at" }],
      scenes: [{ ...fixture.scenes[0], itemIds: ["item-one"] }],
    }));
    expect(associationsOf(index, "loc-a").find(r => r.entry.id === "item-one")?.direct).toEqual(["所在地点"]);
    expect(associationsOf(index, "loc-b").find(r => r.entry.id === "item-one")).toBeUndefined();
    expect(associationsOf(index, "loc-b").find(r => r.entry.id === "clue-one")).toMatchObject({ direct: [], scenes: ["one-scene"] });
    expect(associationsOf(index, "item-one").find(r => r.entry.id === "loc-b")).toBeUndefined();
    expect(associationsOf(index, "item-one").find(r => r.entry.id === "loc-a")?.direct).toEqual(["所在地点"]);
  });
  it("keeps original IDs and labels a corroborated legacy item, without inventing a location", () => {
    const pkg = modulePackageSchema.parse(fixture);
    const index = buildAssociationIndex(pkg);
    const item = [...index.entries.values()].find(e => e.kind === "item")!;
    expect(item).toMatchObject({ name: "木盒", legacy: true });
    expect(associationsOf(index, item.id).filter(r => r.direct.length).map(r => r.entry.id)).toEqual(expect.arrayContaining(["check-one", "clue-one"]));
    expect(associationsOf(index, item.id).find(r => r.entry.id === "loc-a")?.direct).toEqual([]);
    expect(pkg.items).toBeUndefined();
    expect(buildAssociationIndex({ ...pkg, items: [] }).entries.size).toBe(index.entries.size - 1);
    expect(modulePackageSchema.safeParse({ ...pkg, scenes: [{ ...pkg.scenes[0], itemIds: ["missing"] }] }).success).toBe(false);
  });
  it("requires a shared scene when combining contextual filters", () => {
    const pkg = modulePackageSchema.parse({ ...fixture, scenes: [
      { ...fixture.scenes[0], locationIds: ["loc-a"] },
      { ...fixture.scenes[0], id: "another-scene", locationIds: ["loc-b"] },
    ] });
    const index = buildAssociationIndex(pkg);
    const inA = associationsOf(index, "loc-a");
    expect(inA.some(r => r.entry.id === "check-one")).toBe(true);
    expect(limitAssociations(index, inA, "loc-b", false).some(r => r.entry.id === "check-one")).toBe(false);
  });
});
