// Trash bin, the Foundry side: catches deleted world documents, stores their full data as world files (one file per slot),
// keeps a small index in a world setting, expires old entries and brings documents back. The pure part (slots, expiry,
// batches, restore plan) is trash-state.mjs. scbr.js hands in its storage helpers through `createTrashService`.
import {
  TRASH_VERSION, TRASH_FOLDER, MAX_BYTES, MAX_RELAY_BYTES, MAX_ENTRIES, TOP_TYPES, EMBEDDED_TYPES, clampDays, clone,
  payloadSize, pickSlots, normalizeIndex, daysLeft, splitExpired, capEntries, classifyDeletion, buildEntry, groupBatches,
  createBatcher, planRestore, describeSizeMb, slotPath, INDEX_VERSION, DETAILS_PATH, TEXT_FIELDS, splitEntry, mergeEntry,
  neutralEntry, needsMigration
} from "./trash-state.mjs";

const FLUSH_DELAY_MS = 150;
const NOTICE_DELAY_MS = 700;
const SOCKET_TYPE = "scbr-trash";

export function createTrashService(ctx) {
  const { MODULE_ID, INDEX_SETTING, ENABLED_SETTING, DAYS_SETTING, EMBEDDED_SETTING, NOTICE_SETTING } = ctx;

  function setting(key, fallback) {
    try {
      return game.settings.get(MODULE_ID, key);
    } catch (_error) {
      return fallback;
    }
  }

  const isEnabled = () => setting(ENABLED_SETTING, true) !== false;
  const embeddedEnabled = () => setting(EMBEDDED_SETTING, true) !== false;
  const noticeEnabled = () => setting(NOTICE_SETTING, true) !== false;
  const keepDays = () => clampDays(setting(DAYS_SETTING, 7));
  const rawIndex = () => setting(INDEX_SETTING, null);
  const rawEntries = () => normalizeIndex(rawIndex());
  // The world setting reaches every browser, so it holds no names. The text of the entries (name, picture, folder, parent,
  // user) is in `trash/details.json` in the world folder and in this cache of the GM's client; players get neither.
  const details = new Map();
  let detailsLoaded = null;
  /** The entries for the GM window with their text. Other users get the neutral entries only. */
  const readIndex = () => rawEntries().map((entry) => (game.user?.isGM ? mergeEntry(entry, details.get(entry.id)) : neutralEntry(entry)));
  const batcher = createBatcher({ idFactory: () => foundry.utils.randomID() });
  const isActiveGm = () => !!game.user?.isGM && game.users.activeGM?.id === game.user.id;

  // While SCBR itself deletes (a restore of a backup or of an encounter state), nothing goes to the trash.
  let suspended = 0;
  async function suspend(fn) {
    suspended++;
    try {
      return await fn();
    } finally {
      suspended--;
    }
  }

  // Restores of this module, and items another of Sephral's modules only hands on: they live on at their new place
  const rawOptions = (options) => !!(options?.scbrEncounterRestore || options?.scbrRestore || options?.scbrTrashRestore || options?.sephralsMoved);

  /* -------------------------------------------- */
  /*  Catching a deletion                          */
  /* -------------------------------------------- */

  function worldParent(document) {
    const parent = document.parent;
    if (!parent) return null;
    // Token actors, compendium parents and documents deeper down are not world documents of their own
    if (parent.pack || parent.parent) return null;
    const collection = parent.documentName === "Actor" ? game.actors : parent.documentName === "JournalEntry" ? game.journal : null;
    if (!collection || collection.get(parent.id) !== parent) return null;
    return { documentName: parent.documentName, id: parent.id, name: parent.name ?? "" };
  }

  function folderNameOf(data) {
    return data?.folder ? game.folders?.get(data.folder)?.name ?? "" : "";
  }

  /** Reads the data of a deleted document at once (the hook fires before anything awaits). Null when it is not caught. */
  function capture(document, userId, batchId) {
    const parent = document.parent ? worldParent(document) : null;
    if (document.parent && !parent) return null;
    const kind = classifyDeletion({ documentName: document.documentName, parent, pack: document.pack, embeddedEnabled: embeddedEnabled() });
    if (!kind) return null;
    const data = clone(document.toObject());
    return {
      documentName: kind.documentName, parent: kind.parent, data, batchId, userId,
      userName: game.users.get(userId)?.name ?? "", at: Date.now(),
      folderName: kind.parent ? "" : folderNameOf(data), size: payloadSize(data)
    };
  }

  /** Hook handler of `delete<Document>`: only the client that deleted acts. */
  function onDelete(document, options, userId) {
    if (userId !== game.user?.id) return null;
    if (!isEnabled() || suspended || rawOptions(options)) return null;
    if (!game.user.isGM && !EMBEDDED_TYPES[document.documentName]) return null;
    let item = null;
    try {
      item = capture(document, userId, batcher.assign(userId));
    } catch (error) {
      console.warn(`${MODULE_ID} | Could not read the deleted ${document.documentName}`, error);
      return null;
    }
    if (!item) return null;
    if (item.size > MAX_BYTES || (!game.user.isGM && item.size > MAX_RELAY_BYTES)) {
      ui.notifications.warn(ctx.format("scbr.trash.notice.tooLarge", { name: item.data?.name ?? "", size: describeSizeMb(item.size), max: describeSizeMb(MAX_BYTES) },
        `'${item.data?.name ?? ""}' is too large for the trash (${describeSizeMb(item.size)} MB) and was not saved.`));
      return null;
    }
    if (game.user.isGM) return enqueue(item);
    // A player's deletion goes to the active GM, who stores it. Without a GM online it is not saved.
    // Only the GMs get it: the item data holds names and the other players must not read them
    const recipients = game.users.filter((user) => user.isGM && user.active).map((user) => user.id);
    if (recipients.length) game.socket.emit(`module.${MODULE_ID}`, { type: SOCKET_TYPE, item }, { recipients });
    return null;
  }

  /** Socket handler: the active GM stores what a player deleted, after checking that it makes sense. */
  function onSocket(message) {
    if (message?.type !== SOCKET_TYPE || !isActiveGm() || !isEnabled()) return;
    const item = message.item;
    const user = game.users.get(item?.userId);
    if (!item?.data?._id || !user || user.isGM || !EMBEDDED_TYPES[item.documentName] || !item.parent) return;
    if (!embeddedEnabled() || payloadSize(item.data) > MAX_RELAY_BYTES) return;
    const parent = (item.parent.documentName === "Actor" ? game.actors : game.journal)?.get(item.parent.id);
    if (!parent || EMBEDDED_TYPES[item.documentName] !== parent.documentName) return;
    // The user must own the parent, and the embedded document must really be gone
    if (!parent.testUserPermission(user, "OWNER")) return;
    const collection = item.documentName === "Item" ? parent.items : parent.pages;
    if (collection.has(item.data._id)) return;
    void enqueue({
      documentName: item.documentName, parent: { documentName: parent.documentName, id: parent.id, name: parent.name ?? "" },
      data: item.data, batchId: String(item.batchId ?? ""), userId: user.id, userName: user.name,
      at: Date.now(), folderName: "", size: payloadSize(item.data)
    });
  }

  /* -------------------------------------------- */
  /*  Storing                                      */
  /* -------------------------------------------- */

  let pending = [];
  let flushing = null;

  function enqueue(item) {
    pending.push(item);
    if (!flushing) {
      flushing = (async () => {
        await ctx.sleep(FLUSH_DELAY_MS);
        while (pending.length) {
          const items = pending;
          pending = [];
          try {
            await storeMany(items);
          } catch (error) {
            console.error(`${MODULE_ID} | Could not store ${items.length} deleted documents in the trash`, error);
            ui.notifications.error(ctx.localize("scbr.trash.notice.failed", "A deleted document could not be saved in the trash."));
          }
        }
      })().finally(() => { flushing = null; });
    }
    return flushing;
  }

  /** Resolves when everything caught so far is stored (tests, API). */
  async function settled() {
    while (flushing) await flushing;
  }

  async function writeFile(file, path) {
    const response = await ctx.upload(file, path, ctx.worldRoot());
    if (!response?.path) throw new Error(`Failed to write the trash file '${path}'.`);
    return response;
  }

  async function emptyFile(entry) {
    try {
      await writeFile({ version: TRASH_VERSION, removed: true }, entry.path);
    } catch (error) {
      console.warn(`${MODULE_ID} | Could not empty the trash file ${entry.path}`, error);
    }
  }

  /** Takes the text of an entry into the cache (and keeps what is already there). */
  function absorb(entry) {
    const { detail } = splitEntry(entry);
    if (Object.keys(detail).length) details.set(entry.id, { ...detail, ...(details.get(entry.id) ?? {}) });
  }

  async function readDetailsFile() {
    try {
      for await (const { data } of ctx.iterate(DETAILS_PATH, { roots: [ctx.worldRoot()], urls: [rawIndex()?.detailsUrl].filter(Boolean) })) {
        if (data?.details && typeof data.details === "object") return data.details;
      }
    } catch (error) {
      console.warn(`${MODULE_ID} | Could not read the trash details`, error);
    }
    return null;
  }

  /** GM only: loads the text of the entries (file first, then the payload files for entries that have none). */
  async function loadDetails() {
    if (!game.user?.isGM) return;
    const stored = await readDetailsFile();
    details.clear();
    for (const [id, detail] of Object.entries(stored ?? {})) details.set(id, detail);
    for (const entry of rawEntries()) {
      absorb(entry);
      if (details.has(entry.id)) continue;
      try {
        const file = await load(entry);
        details.set(entry.id, {
          name: String(file.data?.name ?? ""), img: typeof file.data?.img === "string" ? file.data.img : "",
          parentLabel: game.actors?.get(entry.parentId)?.name ?? game.journal?.get(entry.parentId)?.name ?? "",
          folderName: folderNameOf(file.data)
        });
      } catch (_error) { /* an entry whose file is gone shows without a name */ }
    }
  }

  /** Resolves when the GM's cache is loaded (the window waits for it). */
  function ensureDetails() {
    if (!game.user?.isGM) return Promise.resolve();
    detailsLoaded ??= loadDetails().catch((error) => { detailsLoaded = null; throw error; });
    return detailsLoaded;
  }

  /**
   * Writes the index: the text of the entries to the details file first, then the neutral entries to the world setting.
   * Every write moves legacy text out of the setting, so an old index is migrated by the next change as well.
   */
  async function commit(entries) {
    for (const entry of entries) absorb(entry);
    const ids = new Set(entries.map((entry) => entry.id));
    for (const id of [...details.keys()]) if (!ids.has(id)) details.delete(id);
    const out = { version: INDEX_VERSION, entries: entries.map(neutralEntry) };
    const response = await writeFile({ version: INDEX_VERSION, details: Object.fromEntries(details) }, DETAILS_PATH);
    if (ctx.isAbsoluteUrl(response.path)) out.detailsUrl = response.path;
    await game.settings.set(MODULE_ID, INDEX_SETTING, out);
  }

  /** The active GM moves the text of an index written before version 2 into the details file. Returns the number of entries. */
  async function migrate() {
    if (!isActiveGm() || !needsMigration(rawIndex())) return 0;
    return ctx.withLock(async () => {
      await ensureDetails();
      const entries = rawEntries();
      await ctx.ensureDirectory(TRASH_FOLDER);
      await commit(entries);
      return entries.length;
    });
  }

  async function storeMany(items) {
    const stored = await ctx.withLock(async () => {
      await ctx.ensureDirectory(TRASH_FOLDER);
      await ensureDetails();
      let index = rawEntries();
      const slots = pickSlots(index, items.length);
      const made = [];
      for (const [position, item] of items.entries()) {
        const id = foundry.utils.randomID();
        const entry = buildEntry({
          id, batchId: item.batchId || id, documentName: item.documentName, data: item.data, parent: item.parent,
          folderName: item.folderName, userId: item.userId, userName: item.userName, now: item.at, slot: slots[position], size: item.size
        });
        const file = { version: TRASH_VERSION, id, documentName: item.documentName, parent: item.parent, data: item.data };
        const response = await writeFile(file, entry.path);
        if (ctx.isAbsoluteUrl(response.path)) entry.url = response.path;
        made.push(entry);
        index = [neutralEntry(entry), ...index];
      }
      const { kept, dropped } = capEntries(index, MAX_ENTRIES);
      // A dropped entry's slot is reused by the next one, so its file is emptied only when nothing took it over
      for (const entry of made) absorb(entry);
      await commit(kept);
      for (const old of dropped) if (!kept.some((entry) => entry.slot === old.slot)) await emptyFile(old);
      return made.filter((entry) => kept.some((other) => other.id === entry.id));
    });
    for (const _ of stored) ctx.count("trashStore");
    announce(stored);
    ctx.onChange?.();
    return stored;
  }

  /** "1 day", "7 days" */
  function daysText(days) {
    return days === 1
      ? ctx.localize("scbr.trash.days.one", "1 day")
      : ctx.format("scbr.trash.days.other", { days }, `${days} days`);
  }

  /** One notice per batch. */
  function announce(entries) {
    if (!noticeEnabled() || !entries.length) return;
    const batches = new Map();
    for (const entry of entries) {
      if (!batches.has(entry.batchId)) batches.set(entry.batchId, []);
      batches.get(entry.batchId).push(entry);
    }
    const time = daysText(keepDays());
    for (const list of batches.values()) {
      const first = list[0];
      if (list.length === 1) {
        ui.notifications.info(ctx.format("scbr.trash.notice.stored", { name: first.name || ctx.getDocumentTypeLabel(first.documentName), time },
          `'${first.name}' is in the trash for ${time}.`));
      } else {
        ui.notifications.info(ctx.format("scbr.trash.notice.storedBatch", { count: list.length, name: first.name || ctx.getDocumentTypeLabel(first.documentName), time },
          `${list.length} documents are in the trash for ${time}.`));
      }
    }
  }

  /* -------------------------------------------- */
  /*  Reading, expiring, emptying                  */
  /* -------------------------------------------- */

  async function load(entry) {
    for await (const { data } of ctx.iterate(entry.path, { roots: [ctx.worldRoot()], urls: [entry.url] })) {
      if (data?.data && !data.removed && data.id === entry.id) return data;
    }
    throw new Error(ctx.format("scbr.trash.error.file", { name: entry.name }, `The trashed '${entry.name}' could not be read.`));
  }

  async function removeEntries(ids) {
    const set = new Set(ids);
    return ctx.withLock(async () => {
      await ensureDetails();
      const index = rawEntries();
      const gone = index.filter((entry) => set.has(entry.id)).map((entry) => mergeEntry(entry, details.get(entry.id)));
      if (!gone.length) return [];
      await commit(index.filter((entry) => !set.has(entry.id)));
      for (const entry of gone) await emptyFile(entry);
      return gone;
    }).then((gone) => {
      if (gone.length) ctx.onChange?.();
      return gone;
    });
  }

  /** Removes the entries older than the days to keep. The active GM runs it at ready. Returns the number removed. */
  async function prune(now = Date.now()) {
    if (!game.user?.isGM) return 0;
    const { expired } = splitExpired(readIndex(), keepDays(), now);
    if (!expired.length) return 0;
    const gone = await removeEntries(expired.map((entry) => entry.id));
    return gone.length;
  }

  /** Empties the trash, all files included. Returns the number of entries removed. */
  async function empty() {
    const ids = readIndex().map((entry) => entry.id);
    if (!ids.length) return 0;
    const gone = await removeEntries(ids);
    if (gone.length) ctx.count("trashEmpty");
    return gone.length;
  }

  function list(now = Date.now()) {
    const days = keepDays();
    return readIndex().map((entry) => ({ ...entry, daysLeft: daysLeft(entry, days, now), expiresAt: new Date(new Date(entry.deletedAt).getTime() + days * 86400000).toISOString() }));
  }

  /* -------------------------------------------- */
  /*  Restoring                                    */
  /* -------------------------------------------- */

  function collectionOf(documentName) {
    return ctx.getDocumentCollection(documentName);
  }

  /**
   * Brings one entry back. Returns `{ ok, document, reason, newId, folderLost }`. `reason` is "parent" when the actor or
   * journal entry of an embedded document is gone (the entry stays in the trash), "missing" without an entry.
   */
  async function restore(id) {
    const entry = readIndex().find((candidate) => candidate.id === id);
    if (!entry) return { ok: false, reason: "missing", document: null };
    const file = await load(entry);
    const data = clone(file.data);
    let parent = null;
    if (entry.parentName) parent = (entry.parentName === "Actor" ? game.actors : game.journal).get(entry.parentId) ?? null;
    const collection = entry.parentName ? null : collectionOf(entry.documentName);
    const embeddedCollection = parent ? (entry.documentName === "Item" ? parent.items : parent.pages) : null;
    const idTaken = entry.parentName ? !!embeddedCollection?.has(data._id) : !!collection?.has(data._id);
    const plan = planRestore(entry, data, {
      idTaken, parentExists: !!parent,
      folderExists: !!data.folder && game.folders.get(data.folder)?.type === entry.documentName
    });
    if (!plan.ok) return { ok: false, reason: plan.reason, document: null, entry };

    let document;
    if (parent) {
      const [created] = await suspend(() => parent.createEmbeddedDocuments(entry.documentName, [plan.keepId ? data : withoutId(data)], { keepId: plan.keepId, keepEmbeddedIds: true, scbrTrashRestore: true, renderSheet: false }));
      document = created;
    } else {
      data.folder = plan.folder;
      document = await suspend(() => collection.documentClass.create(plan.keepId ? data : withoutId(data), { keepId: plan.keepId, keepEmbeddedIds: true, scbrTrashRestore: true, renderSheet: false }));
    }
    if (!document) return { ok: false, reason: "failed", document: null, entry };
    await removeEntries([entry.id]);
    ctx.count("trashRestore");
    return { ok: true, document, reason: null, newId: document.id !== entry.docId, folderLost: !!plan.folderLost, entry };
  }

  function withoutId(data) {
    const copy = { ...data };
    delete copy._id;
    return copy;
  }

  /** Brings back every entry of a batch, documents first, then the embedded ones. */
  async function restoreBatch(batchId) {
    const entries = readIndex().filter((entry) => (entry.batchId ?? entry.id) === batchId)
      .sort((a, b) => Number(!!a.parentName) - Number(!!b.parentName));
    const restored = [];
    const failed = [];
    for (const entry of entries) {
      try {
        const result = await restore(entry.id);
        if (result.ok) restored.push(result);
        else failed.push({ id: entry.id, name: entry.name, reason: result.reason });
      } catch (error) {
        console.warn(`${MODULE_ID} | Could not restore ${entry.name}`, error);
        failed.push({ id: entry.id, name: entry.name, reason: "error" });
      }
    }
    if (restored.length) ctx.count("trashRestoreBatch");
    return { restored, failed };
  }

  function describeState() {
    const index = readIndex();
    return {
      enabled: isEnabled(), days: keepDays(), embedded: embeddedEnabled(), notice: noticeEnabled(),
      entries: index.length, bytes: index.reduce((total, entry) => total + (entry.size ?? 0), 0),
      oldest: index.at(-1)?.deletedAt ?? null,
      byType: index.reduce((out, entry) => ({ ...out, [entry.documentName]: (out[entry.documentName] ?? 0) + 1 }), {})
    };
  }

  /** The socket listener (GMs only receive, players only send). */
  function listen() {
    if (!game.user?.isGM) return;
    game.socket?.on(`module.${MODULE_ID}`, onSocket);
    // Another GM changed the trash: read its text again
    Hooks.on("updateSetting", (changed, _data, _options, userId) => {
      if (changed?.key !== `${MODULE_ID}.${INDEX_SETTING}` || userId === game.user.id) return;
      detailsLoaded = null;
      ensureDetails().then(() => ctx.onChange?.(), () => {});
    });
  }

  return {
    onDelete, onSocket, listen, migrate, ensureDetails, enqueue, settled, suspend, prune, empty, list, restore, restoreBatch, load, describeState,
    isEnabled, keepDays, daysText, embeddedEnabled, noticeEnabled, readIndex, groupBatches, announce, slotPath,
    TOP_TYPES
  };
}
