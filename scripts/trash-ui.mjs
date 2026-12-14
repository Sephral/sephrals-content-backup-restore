// Trash bin, the windows: the list in a window of the backup tool (rows, restore, restore all, empty) and the small trash
// button in the document directories. All actions go through the service (trash-service.mjs). scbr.js hands in its
// dialog helpers.
import { TYPE_ICONS, groupBatches, daysLeft } from "./trash-state.mjs";

const DIRECTORIES = ["Actor", "Item", "Scene", "Journal", "RollTable", "Cards", "Playlist", "Macro"];
// Where core keeps the sidebar tab of each directory
const SIDEBAR_TABS = { Actor: "actors", Item: "items", Scene: "scenes", Journal: "journal", RollTable: "tables", Cards: "cards", Playlist: "playlists", Macro: "macros" };

export function createTrashUi(ctx, service) {
  const { MODULE_ID } = ctx;
  const L = (key, fallback) => ctx.localize(key, fallback);

  async function run(action) {
    try {
      return await action();
    } catch (error) {
      console.error(`${MODULE_ID} |`, error);
      ui.notifications.error(error?.message ?? String(error));
      return null;
    }
  }

  /* -------------------------------------------- */
  /*  Rows                                         */
  /* -------------------------------------------- */

  function describeEntry(entry) {
    const bits = [];
    if (entry.deletedByName) bits.push(ctx.format("scbr.trash.row.by", { user: entry.deletedByName }, `deleted by ${entry.deletedByName}`));
    if (entry.parentName) bits.push(ctx.format("scbr.trash.row.from", { type: ctx.getDocumentTypeLabel(entry.parentName), name: entry.parentLabel }, `belonged to ${entry.parentLabel}`));
    else if (entry.folderName) bits.push(ctx.format("scbr.trash.row.folder", { folder: entry.folderName }, `in folder ${entry.folderName}`));
    if (entry.embedded) bits.push(ctx.format("scbr.trash.row.embedded", { count: entry.embedded }, `${entry.embedded} embedded`));
    return bits.join(", ");
  }

  function leftLabel(entry, days, now) {
    const left = daysLeft(entry, days, now);
    return left <= 1
      ? L("scbr.trash.row.lastDay", "Last day")
      : ctx.format("scbr.trash.row.daysLeft", { time: service.daysText(left) }, `${service.daysText(left)} left`);
  }

  function restoreButton(action, id, label, extra = "") {
    const text = ctx.escapeHtml(label);
    return `<button type="button" class="scbr-inline-action is-primary has-label${extra}" data-backup-action="${action}" data-backup-id="${ctx.escapeHtml(id)}" aria-label="${text}" title="${text}"><i class="fas fa-trash-can-arrow-up"></i><span>${text}</span></button>`;
  }

  /** When it was deleted, without seconds: "05.12.2026, 08:50". */
  function deletedTime(value) {
    const date = new Date(value);
    if (!value || Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleString(ctx.getLocale?.() ?? game.i18n?.lang, { dateStyle: "medium", timeStyle: "short" });
    } catch {
      return ctx.getTimestampString(value) ?? "";
    }
  }

  function rowHtml(entry, days, now) {
    const icon = TYPE_ICONS[entry.documentName] ?? "fa-file";
    const typeLabel = ctx.getDocumentTypeLabel(entry.documentName);
    const name = entry.name || typeLabel;
    const urgent = daysLeft(entry, days, now) <= 1;
    return `<div class="scbr-backup-row is-available scbr-trash-row" data-trash-id="${ctx.escapeHtml(entry.id)}">
      <div class="scbr-backup-main">
        <div class="scbr-backup-line">
          <i class="fa-solid ${icon} scbr-trash-icon" aria-hidden="true"></i>
          <span class="scbr-backup-title">${ctx.escapeHtml(name)}</span>
          <span class="scbr-pill is-type">${ctx.escapeHtml(typeLabel)}</span>
          <span class="scbr-backup-doc" title="${ctx.escapeHtml(describeEntry(entry))}">${ctx.escapeHtml(describeEntry(entry))}</span>
          <span class="scbr-backup-time">${ctx.escapeHtml(deletedTime(entry.deletedAt))}</span>
          <span class="scbr-pill ${urgent ? "is-missing" : "is-available"}">${ctx.escapeHtml(leftLabel(entry, days, now))}</span>
        </div>
      </div>
      <div class="scbr-actions">${restoreButton("trashRestore", entry.id, L("scbr.trash.action.restore", "Restore"))}</div>
    </div>`;
  }

  /** The list: one group per deletion, a "Restore all" line over groups of more than one. */
  function buildRows(entries, { days = 7, now = Date.now() } = {}) {
    if (!entries.length) {
      return `<div class="scbr-empty-state">
        <div class="scbr-empty-icon"><i class="fas fa-trash-can"></i></div>
        <div class="scbr-empty-title">${ctx.escapeHtml(L("scbr.trash.empty.title", "The trash is empty"))}</div>
        <p class="scbr-empty-copy">${ctx.escapeHtml(L("scbr.trash.empty.copy", "Deleted actors, items, scenes, journals, tables, macros, playlists and card decks wait here until you restore them or their time is up."))}</p>
      </div>`;
    }
    const groups = groupBatches(entries).map((group) => {
      const rows = group.entries.map((entry) => rowHtml(entry, days, now)).join("");
      if (group.entries.length < 2) return rows;
      const title = ctx.format("scbr.trash.batch.title", { count: group.entries.length }, `${group.entries.length} deleted together`);
      return `<div class="scbr-trash-batch" data-batch-id="${ctx.escapeHtml(group.batchId)}">
        <div class="scbr-trash-batch-head">
          <span class="scbr-trash-batch-title"><i class="fa-solid fa-layer-group" aria-hidden="true"></i> ${ctx.escapeHtml(title)}</span>
          ${restoreButton("trashRestoreBatch", group.batchId, ctx.format("scbr.trash.action.restoreAll", { count: group.entries.length }, `Restore all (${group.entries.length})`))}
        </div>
        ${rows}
      </div>`;
    }).join("");
    return `<div class="scbr-backup-list scbr-trash-list">${groups}</div>`;
  }

  function managerContent(entries, { days = service.keepDays(), enabled = service.isEnabled(), now = Date.now() } = {}) {
    const summary = enabled
      ? ctx.format("scbr.trash.manager.summary", { time: service.daysText(days) }, `Deleted documents stay here for ${service.daysText(days)}. Restore brings them back with everything inside.`)
      : L("scbr.trash.manager.summaryOff", "The trash bin is off, so new deletions are not saved. What is already here can still be restored.");
    return ctx.buildDialogLayout({
      eyebrow: L("scbr.dialog.title", "Sephral’s Content Backup & Restore"),
      title: L("scbr.trash.manager.title", "Trash"),
      summary,
      count: entries.length,
      sectionLabel: L("scbr.trash.manager.section", "Deleted documents"),
      sectionHint: L("scbr.trash.manager.hint", "Newest first, the time left on the right."),
      rowsHtml: buildRows(entries, { days, now }),
      showCount: false
    });
  }

  function emptyContent() {
    return `<p>${ctx.escapeHtml(L("scbr.trash.empty.confirm", "Empty the trash? Everything in it is gone for good."))}</p>`;
  }

  /* -------------------------------------------- */
  /*  Actions with notices                         */
  /* -------------------------------------------- */

  function reasonText(result) {
    const entry = result.entry;
    if (result.reason === "parent") {
      return ctx.format("scbr.trash.notice.parentGone", { name: entry?.name ?? "", type: ctx.getDocumentTypeLabel(entry?.parentName ?? "Actor"), parent: entry?.parentLabel ?? "" },
        `'${entry?.name}' cannot come back, its ${entry?.parentLabel} no longer exists.`);
    }
    return ctx.format("scbr.trash.notice.failedRestore", { name: entry?.name ?? "" }, `'${entry?.name}' could not be restored.`);
  }

  async function restoreOne(id) {
    const result = await run(() => service.restore(id));
    if (!result) return null;
    if (!result.ok) {
      ui.notifications.warn(result.reason === "missing" ? L("scbr.trash.notice.gone", "That entry is not in the trash any more.") : reasonText(result));
      return result;
    }
    const name = result.document.name || ctx.getDocumentTypeLabel(result.entry.documentName);
    ui.notifications.info(ctx.format("scbr.trash.notice.restored", { name }, `'${name}' is back.`));
    if (result.folderLost) ui.notifications.info(ctx.format("scbr.trash.notice.folderGone", { name }, `The folder of '${name}' is gone, so it is at the top level.`));
    return result;
  }

  async function restoreBatch(batchId) {
    const outcome = await run(() => service.restoreBatch(batchId));
    if (!outcome) return null;
    if (outcome.restored.length) {
      ui.notifications.info(ctx.format("scbr.trash.notice.restoredBatch", { count: outcome.restored.length }, `${outcome.restored.length} documents are back.`));
    }
    for (const failure of outcome.failed) {
      ui.notifications.warn(failure.reason === "parent"
        ? ctx.format("scbr.trash.notice.parentGoneShort", { name: failure.name }, `'${failure.name}' cannot come back, its parent no longer exists.`)
        : ctx.format("scbr.trash.notice.failedRestore", { name: failure.name }, `'${failure.name}' could not be restored.`));
    }
    return outcome;
  }

  /* -------------------------------------------- */
  /*  The window                                   */
  /* -------------------------------------------- */

  /** The list of deleted documents in a window of the backup tool. Returns when the GM goes back. */
  async function openTrashManager() {
    await ctx.ensureTranslations();
    await service.ensureDetails();
    while (true) {
      const entries = service.readIndex();
      const result = await ctx.waitForBackupDialog({
        title: `${L("scbr.dialog.title", "Sephral’s Content Backup & Restore")} - ${L("scbr.trash.manager.title", "Trash")}`,
        content: managerContent(entries),
        dialogClass: "scbr-dialog scbr-document-dialog scbr-trash-dialog",
        width: 1000,
        height: 640,
        onRender: (dialog) => ctx.addSettingsGear(dialog),
        buttons: [
          { action: "empty", label: L("scbr.trash.manager.empty", "Empty trash") },
          { action: "back", label: L("scbr.trash.manager.back", "Back"), default: true }
        ]
      });
      if (result === "empty") {
        if (!entries.length) continue;
        const ok = await foundry.applications.api.DialogV2.confirm({
          window: { title: L("scbr.trash.empty.title2", "Empty the trash") },
          content: emptyContent(),
          yes: { label: L("scbr.trash.manager.empty", "Empty trash") },
          rejectClose: false,
          modal: true
        });
        if (ok) {
          const count = await run(() => service.empty());
          if (count) ui.notifications.info(ctx.format("scbr.trash.notice.emptied", { count }, `${count} entries removed from the trash.`));
        }
        continue;
      }
      if (result?.action === "trashRestore" && result.backupId) {
        await restoreOne(result.backupId);
        continue;
      }
      if (result?.action === "trashRestoreBatch" && result.backupId) {
        await restoreBatch(result.backupId);
        continue;
      }
      return;
    }
  }

  /* -------------------------------------------- */
  /*  Entry point in the directories               */
  /* -------------------------------------------- */

  /** `render<Document>Directory`: a small trash button among the header buttons (GM only, hidden when the trash is off and empty). */
  function injectDirectoryButton(app, html) {
    if (!game.user?.isGM) return;
    const root = html?.[0] ?? html ?? app?.element;
    const actions = root?.querySelector?.(".directory-header .header-actions");
    if (!actions) return;
    actions.querySelector(".scbr-trash-button")?.remove();
    const count = service.readIndex().length;
    if (!service.isEnabled() && !count) return;
    const label = count
      ? ctx.format("scbr.trash.directory.tooltipCount", { count }, `Trash (${count})`)
      : L("scbr.trash.directory.tooltip", "Trash");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "scbr-trash-button";
    button.dataset.tooltip = label;
    button.setAttribute("aria-label", label);
    button.innerHTML = '<i class="fa-solid fa-trash-can-arrow-up"></i>';
    button.addEventListener("click", (event) => {
      event.preventDefault();
      void openTrashManager();
    });
    actions.append(button);
  }

  /** Re-draws the buttons after the trash changed, so the count in the tooltip is right. */
  function refreshDirectories() {
    for (const name of DIRECTORIES) {
      const tab = ui[SIDEBAR_TABS[name]];
      try { if (tab?.rendered) tab.render(); } catch { /* a directory that is not drawn needs nothing */ }
    }
  }

  return { managerContent, buildRows, openTrashManager, injectDirectoryButton, refreshDirectories, restoreOne, restoreBatch, emptyContent, DIRECTORIES };
}
