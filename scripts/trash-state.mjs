// Trash bin, the pure part: what an entry holds, when it expires, which file slot it uses, how deletions are grouped into
// batches and where a restore puts a document back. Nothing in here touches Foundry, so node tests run it directly.
// The Foundry side (hooks, storage, restore) lives in trash-service.mjs.

export const TRASH_VERSION = 1;
/** The index setting reaches every user, so since version 2 it holds no text of a deleted document (see splitEntry). */
export const INDEX_VERSION = 2;
export const DETAILS_PATH = "trash/details.json";
/** What identifies a deleted document. It lives in the GM side details file, never in the world setting. */
export const TEXT_FIELDS = Object.freeze(["name", "img", "folderName", "parentLabel", "deletedByName"]);
export const TRASH_FOLDER = "trash";
export const DEFAULT_DAYS = 7;
export const MIN_DAYS = 1;
export const MAX_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** A payload above this many characters of JSON is not saved (the notice says so). */
export const MAX_BYTES = 5 * 1024 * 1024;
/** A payload relayed from a player over the socket stays far below that. */
export const MAX_RELAY_BYTES = 1024 * 1024;
/** More entries than this and the oldest go first, which also bounds the number of files in the folder. */
export const MAX_ENTRIES = 200;
/** Deletions of one user that follow each other within this many milliseconds are one batch. */
export const BATCH_WINDOW_MS = 600;

/** Top level world documents the trash catches. */
export const TOP_TYPES = Object.freeze(["Actor", "Item", "Scene", "JournalEntry", "RollTable", "Macro", "Playlist", "Cards"]);
/** Embedded documents it catches as an option: type and the type of the parent. */
export const EMBEDDED_TYPES = Object.freeze({ Item: "Actor", JournalEntryPage: "JournalEntry" });

export const TYPE_ICONS = Object.freeze({
  Actor: "fa-user", Item: "fa-suitcase", Scene: "fa-map", JournalEntry: "fa-book-open", JournalEntryPage: "fa-file-lines",
  RollTable: "fa-list", Macro: "fa-terminal", Playlist: "fa-music", Cards: "fa-clone"
});

export function clampDays(value) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return DEFAULT_DAYS;
  return Math.min(MAX_DAYS, Math.max(MIN_DAYS, number));
}

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function payloadSize(data) {
  try {
    return JSON.stringify(data).length;
  } catch (_error) {
    return Infinity;
  }
}

export function slotPath(slot) {
  return `${TRASH_FOLDER}/slot-${Math.max(0, Math.floor(Number(slot) || 0))}.json`;
}

/** The lowest file slot no entry uses. Expired or restored entries free their slot, so the folder never grows past the cap. */
export function pickSlot(entries) {
  const used = new Set((entries ?? []).map((entry) => entry.slot));
  let slot = 0;
  while (used.has(slot)) slot++;
  return slot;
}

/** The slots of several new entries at once, none of them taken. */
export function pickSlots(entries, count) {
  const used = new Set((entries ?? []).map((entry) => entry.slot));
  const slots = [];
  let slot = 0;
  while (slots.length < count) {
    if (!used.has(slot)) slots.push(slot);
    slot++;
  }
  return slots;
}

export function normalizeIndex(raw) {
  const list = Array.isArray(raw?.entries) ? raw.entries : [];
  return list.filter((entry) => entry && typeof entry.id === "string" && entry.id && Number.isInteger(entry.slot))
    .map((entry) => ({ ...entry, embedded: entry.embedded ?? 0 }))
    .sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
}

export function expiresAt(entry, days) {
  return new Date(entry.deletedAt).getTime() + clampDays(days) * DAY_MS;
}

/** Whole days left, at least 1 while the entry is still kept. */
export function daysLeft(entry, days, now = Date.now()) {
  const left = expiresAt(entry, days) - now;
  return left <= 0 ? 0 : Math.max(1, Math.ceil(left / DAY_MS));
}

export function splitExpired(entries, days, now = Date.now()) {
  const kept = [];
  const expired = [];
  for (const entry of entries) (expiresAt(entry, days) <= now ? expired : kept).push(entry);
  return { kept, expired };
}

/** The newest `max` entries stay, the rest is dropped from the index (the service empties their files). */
export function capEntries(entries, max = MAX_ENTRIES) {
  const sorted = normalizeIndex({ entries });
  return { kept: sorted.slice(0, max), dropped: sorted.slice(max) };
}

/** The embedded documents inside a document's data: arrays of objects with an `_id`. */
export function countEmbedded(data) {
  let total = 0;
  for (const value of Object.values(data ?? {})) {
    if (Array.isArray(value) && value.length && value.every((item) => item && typeof item === "object" && "_id" in item)) total += value.length;
  }
  return total;
}

/**
 * What a document needs to be a trash entry. Returns null for what the trash does not catch. `parent` is
 * `{ documentName, id, name }` of the world document an embedded one belonged to, null for a top level document.
 */
export function classifyDeletion({ documentName, parent = null, pack = null, embeddedEnabled = true } = {}) {
  if (pack) return null;
  if (!parent) return TOP_TYPES.includes(documentName) ? { documentName, parent: null } : null;
  if (!embeddedEnabled) return null;
  return EMBEDDED_TYPES[documentName] === parent.documentName ? { documentName, parent } : null;
}

export function buildEntry({ id, batchId, documentName, data, parent = null, folderName = "", userId = null, userName = "", now = Date.now(), slot, size }) {
  return {
    id,
    batchId: batchId ?? id,
    documentName,
    docId: data?._id ?? null,
    name: String(data?.name ?? "").trim(),
    img: typeof data?.img === "string" && data.img ? data.img : "",
    type: typeof data?.type === "string" ? data.type : "",
    folderId: data?.folder ?? null,
    folderName: String(folderName ?? ""),
    parentName: parent?.documentName ?? null,
    parentId: parent?.id ?? null,
    parentLabel: parent?.name ?? "",
    deletedAt: new Date(now).toISOString(),
    deletedBy: userId,
    deletedByName: String(userName ?? ""),
    embedded: countEmbedded(data),
    size: size ?? payloadSize(data),
    slot,
    path: slotPath(slot)
  };
}

/** An entry cut in two: `neutral` (ids, type, dates, size, slot, batch) for the world setting, `detail` (the text) for the GM file. */
export function splitEntry(entry) {
  const neutral = { ...entry };
  const detail = {};
  for (const key of TEXT_FIELDS) {
    if (key in neutral) {
      if (neutral[key]) detail[key] = String(neutral[key]);
      delete neutral[key];
    }
  }
  return { neutral, detail };
}

/** The entry as the GM window shows it: the neutral part plus the text (from the details, else legacy text still in the entry). */
export function mergeEntry(entry, detail = null) {
  const out = { ...entry };
  for (const key of TEXT_FIELDS) out[key] = String(detail?.[key] ?? entry?.[key] ?? "");
  return out;
}

/** The entry without any text, also for an old one that still carries it. */
export function neutralEntry(entry) {
  return splitEntry(entry).neutral;
}

/** True while the stored index still holds text of deleted documents (written before index version 2). */
export function needsMigration(raw) {
  const list = Array.isArray(raw?.entries) ? raw.entries : [];
  return list.some((entry) => entry && TEXT_FIELDS.some((key) => key in entry));
}

/** Rows grouped by batch, newest batch first. A batch of one document is a group of one. */
export function groupBatches(entries) {
  const groups = new Map();
  for (const entry of normalizeIndex({ entries })) {
    const key = entry.batchId ?? entry.id;
    if (!groups.has(key)) groups.set(key, { batchId: key, entries: [], deletedAt: entry.deletedAt });
    groups.get(key).entries.push(entry);
  }
  return [...groups.values()].sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
}

/**
 * Deletions of one user that follow each other closely are one batch (a folder with its contents, several selected
 * documents). The id is the first one's `idFactory()`.
 */
export function createBatcher({ windowMs = BATCH_WINDOW_MS, idFactory } = {}) {
  const last = new Map();
  return {
    assign(userId, now = Date.now()) {
      const previous = last.get(userId);
      const batchId = previous && now - previous.at <= windowMs ? previous.batchId : idFactory();
      last.set(userId, { batchId, at: now });
      return batchId;
    }
  };
}

/**
 * Where a restore puts the document: the original id when it is free, the original folder when it exists, and for an
 * embedded one whether its parent is there.
 */
export function planRestore(entry, data, { idTaken = false, folderExists = false, parentExists = true } = {}) {
  if (entry.parentName) {
    if (!parentExists) return { ok: false, reason: "parent", keepId: false, folder: null };
    return { ok: true, reason: null, keepId: !idTaken, folder: null };
  }
  const folder = data?.folder && folderExists ? data.folder : null;
  return { ok: true, reason: null, keepId: !idTaken, folder, folderLost: !!data?.folder && !folderExists };
}

export function describeSizeMb(size) {
  return (size / (1024 * 1024)).toFixed(1);
}
