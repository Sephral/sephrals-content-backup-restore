import assert from "node:assert/strict";
import test from "node:test";

import {
  DAY_MS, MAX_ENTRIES, buildEntry, capEntries, classifyDeletion, clampDays, countEmbedded, createBatcher, daysLeft,
  groupBatches, mergeEntry, needsMigration, neutralEntry, normalizeIndex, splitEntry, TEXT_FIELDS, payloadSize, pickSlot, pickSlots, planRestore, slotPath, splitExpired
} from "../scripts/trash-state.mjs";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const entry = (n, over = {}) => buildEntry({
  id: `e${n}`, batchId: over.batchId, documentName: "Actor", data: { _id: `d${n}`, name: `Doc ${n}`, items: [{ _id: "i1" }, { _id: "i2" }] },
  now: NOW - (over.hoursAgo ?? 0) * 3600000, slot: over.slot ?? n, userId: "u1", userName: "Mira", parent: over.parent ?? null
});

test("days are clamped to 1 to 30 with 7 as the fallback", () => {
  assert.equal(clampDays(7), 7);
  assert.equal(clampDays(0), 1);
  assert.equal(clampDays(99), 30);
  assert.equal(clampDays("abc"), 7);
  assert.equal(clampDays(2.6), 3);
});

test("slots: the lowest free one, several at once, a freed slot comes back", () => {
  assert.equal(pickSlot([]), 0);
  assert.equal(pickSlot([{ slot: 0 }, { slot: 1 }, { slot: 3 }]), 2);
  assert.deepEqual(pickSlots([{ slot: 0 }, { slot: 2 }], 3), [1, 3, 4]);
  assert.equal(slotPath(4), "trash/slot-4.json");
  assert.equal(slotPath(-2), "trash/slot-0.json");
});

test("an entry keeps what the list shows and no document data", () => {
  const made = entry(1, { hoursAgo: 2 });
  assert.equal(made.name, "Doc 1");
  assert.equal(made.docId, "d1");
  assert.equal(made.embedded, 2);
  assert.equal(made.deletedByName, "Mira");
  assert.equal(made.path, "trash/slot-1.json");
  assert.equal(made.batchId, "e1");
  assert.ok(!("data" in made));
  assert.equal(countEmbedded({ name: "x", items: [{ _id: "a" }], effects: [{ _id: "b" }, { _id: "c" }], tags: ["t"], flags: {} }), 3);
});

test("expiry: days left round up, the last day shows 1, expired entries are split off", () => {
  const e = entry(1, { hoursAgo: 0 });
  assert.equal(daysLeft(e, 7, NOW), 7);
  assert.equal(daysLeft(e, 7, NOW + 3 * DAY_MS + 3600000), 4);
  assert.equal(daysLeft(e, 7, NOW + 7 * DAY_MS - 60000), 1);
  assert.equal(daysLeft(e, 7, NOW + 7 * DAY_MS), 0);
  const old = entry(2, { hoursAgo: 24 * 8 });
  const fresh = entry(3, { hoursAgo: 24 * 2 });
  const { kept, expired } = splitExpired([old, fresh], 7, NOW);
  assert.deepEqual(kept.map((x) => x.id), ["e3"]);
  assert.deepEqual(expired.map((x) => x.id), ["e2"]);
  // a shorter period expires more
  assert.equal(splitExpired([fresh], 1, NOW).expired.length, 1);
});

test("the index is sorted newest first and ignores broken entries", () => {
  const list = normalizeIndex({ entries: [entry(1, { hoursAgo: 5 }), null, { id: "x" }, entry(2, { hoursAgo: 1 })] });
  assert.deepEqual(list.map((x) => x.id), ["e2", "e1"]);
  assert.deepEqual(normalizeIndex(null), []);
});

test("the cap drops the oldest entries", () => {
  const many = Array.from({ length: MAX_ENTRIES + 3 }, (_, n) => entry(n, { hoursAgo: n }));
  const { kept, dropped } = capEntries(many);
  assert.equal(kept.length, MAX_ENTRIES);
  assert.deepEqual(dropped.map((x) => x.id), [`e${MAX_ENTRIES}`, `e${MAX_ENTRIES + 1}`, `e${MAX_ENTRIES + 2}`]);
});

test("what the trash catches: world documents, embedded ones only as an option, never compendium or scene objects", () => {
  assert.ok(classifyDeletion({ documentName: "Actor" }));
  for (const type of ["Item", "Scene", "JournalEntry", "RollTable", "Macro", "Playlist", "Cards"]) assert.ok(classifyDeletion({ documentName: type }), type);
  assert.equal(classifyDeletion({ documentName: "ChatMessage" }), null);
  assert.equal(classifyDeletion({ documentName: "Combat" }), null);
  assert.equal(classifyDeletion({ documentName: "Actor", pack: "world.pack" }), null);
  const actor = { documentName: "Actor", id: "A", name: "Ari" };
  assert.ok(classifyDeletion({ documentName: "Item", parent: actor }));
  assert.equal(classifyDeletion({ documentName: "Item", parent: actor, embeddedEnabled: false }), null);
  assert.equal(classifyDeletion({ documentName: "ActiveEffect", parent: actor }), null);
  assert.equal(classifyDeletion({ documentName: "Token", parent: { documentName: "Scene", id: "S" } }), null);
  assert.ok(classifyDeletion({ documentName: "JournalEntryPage", parent: { documentName: "JournalEntry", id: "J" } }));
  assert.equal(classifyDeletion({ documentName: "JournalEntryPage", parent: actor }), null);
});

test("deletions of one user close together are one batch, other users and pauses start a new one", () => {
  let n = 0;
  const batcher = createBatcher({ windowMs: 600, idFactory: () => `b${++n}` });
  assert.equal(batcher.assign("u1", 1000), "b1");
  assert.equal(batcher.assign("u1", 1300), "b1");
  assert.equal(batcher.assign("u1", 1850), "b1");
  assert.equal(batcher.assign("u2", 1900), "b2");
  assert.equal(batcher.assign("u1", 3000), "b3");
});

test("groups follow the batch id, newest batch first", () => {
  const list = [entry(1, { batchId: "A", hoursAgo: 3 }), entry(2, { batchId: "A", hoursAgo: 3 }), entry(3, { hoursAgo: 1 }), entry(4, { batchId: "A", hoursAgo: 3 })];
  const groups = groupBatches(list);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].entries.length, 1);
  assert.equal(groups[1].batchId, "A");
  assert.equal(groups[1].entries.length, 3);
});

test("restore plan: the old id when free, the folder only when it exists, embedded ones need their parent", () => {
  const top = entry(1);
  assert.deepEqual(planRestore(top, { folder: "F" }, { folderExists: true }), { ok: true, reason: null, keepId: true, folder: "F", folderLost: false });
  const lost = planRestore(top, { folder: "F" }, { folderExists: false, idTaken: true });
  assert.equal(lost.folder, null);
  assert.equal(lost.keepId, false);
  assert.equal(lost.folderLost, true);
  assert.equal(planRestore(top, {}, {}).folderLost, false);
  const embedded = entry(2, { parent: { documentName: "Actor", id: "A", name: "Ari" } });
  assert.equal(planRestore(embedded, {}, { parentExists: false }).ok, false);
  assert.equal(planRestore(embedded, {}, { parentExists: false }).reason, "parent");
  assert.equal(planRestore(embedded, {}, { parentExists: true }).keepId, true);
});

test("payload size counts the JSON", () => {
  assert.equal(payloadSize({ a: "bc" }), JSON.stringify({ a: "bc" }).length);
  const loop = {}; loop.self = loop;
  assert.equal(payloadSize(loop), Infinity);
});

test("the world setting gets no text: splitEntry keeps ids, type, dates, size, slot and batch only", () => {
  const full = entry(1, { parent: { documentName: "Actor", id: "A", name: "Secret Ogre" } });
  full.folderName = "Hidden loot";
  full.img = "icons/secret.webp";
  const { neutral, detail } = splitEntry(full);
  for (const key of TEXT_FIELDS) assert.ok(!(key in neutral), key);
  assert.ok(!JSON.stringify(neutral).includes("Doc 1"));
  assert.ok(!JSON.stringify(neutral).includes("Secret Ogre"));
  assert.ok(!JSON.stringify(neutral).includes("Hidden loot"));
  assert.ok(!JSON.stringify(neutral).includes("Mira"));
  assert.equal(neutral.id, "e1");
  assert.equal(neutral.slot, 1);
  assert.equal(neutral.parentId, "A");
  assert.deepEqual(detail, { name: "Doc 1", img: "icons/secret.webp", folderName: "Hidden loot", parentLabel: "Secret Ogre", deletedByName: "Mira" });
});

test("mergeEntry puts the text back, details win over legacy text and a missing detail gives empty strings", () => {
  const full = entry(1);
  const { neutral, detail } = splitEntry(full);
  assert.deepEqual(mergeEntry(neutral, detail), { ...full, folderName: "", parentLabel: "", img: "" });
  assert.equal(mergeEntry(neutral, null).name, "");
  assert.equal(mergeEntry(full, { name: "New" }).name, "New");
  assert.equal(mergeEntry(full, null).name, "Doc 1");
  assert.ok(!("name" in neutralEntry(full)));
});

test("an index with text in it needs the migration, a neutral one does not", () => {
  assert.equal(needsMigration({ entries: [entry(1)] }), true);
  assert.equal(needsMigration({ entries: [splitEntry(entry(1)).neutral] }), false);
  assert.equal(needsMigration({ entries: [] }), false);
  assert.equal(needsMigration(null), false);
  // normalizing and capping keep a neutral entry neutral
  const kept = capEntries([splitEntry(entry(1)).neutral]).kept;
  assert.equal(needsMigration({ entries: kept }), false);
});
