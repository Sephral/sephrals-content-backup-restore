import { registerUsage, countFeature, markUsed } from "./usage.mjs";
import { registerDebugMenu, registerDebugProvider, saveDebugFile as saveSharedDebugFile } from "./debug-file.mjs";
import { registerHubModule } from "./hub.mjs";
import { registerTools } from "./menu.mjs";
import { registerTips, tipUsed, renderTip } from "./tips.mjs";
import { createEncounterService } from "./encounter-service.mjs";
import { createEncounterUi } from "./encounter-ui.mjs";
import { createTrashService } from "./trash-service.mjs";
import { createTrashUi } from "./trash-ui.mjs";
import { DEFAULT_DAYS, MIN_DAYS, MAX_DAYS } from "./trash-state.mjs";
import { DEFAULT_KEEP, MIN_KEEP, MAX_KEEP } from "./encounter-state.mjs";
import { sampleWindows } from "./sample-windows.js";

const MODULE_ID = "sephrals-content-backup-restore";
const LEGACY_MODULE_IDS = [["backup", "tool"].join("-")];
const STORE_SETTING = "backupStore";
const STORE_LOCK_SETTING = "backupStoreLock";
const UI_LANGUAGE_SETTING = "uiLanguage";
const UI_THEME_SETTING = "uiTheme";
const SAFETY_BACKUP_SETTING = "safetyBackup";
const ACKNOWLEDGED_VERSIONS_SETTING = "acknowledgedVersions";
// Encounter snapshots (state of a fight at its start), see encounter-service.mjs
const ENCOUNTER_INDEX_SETTING = "encounterIndex";
const ENCOUNTER_AUTO_SETTING = "autoEncounterSnapshot";
const ENCOUNTER_KEEP_SETTING = "encounterKeep";
const ENCOUNTER_MUSIC_SETTING = "encounterMusic";
// Trash bin: deleted documents wait for a restore, see trash-service.mjs
const TRASH_INDEX_SETTING = "trashIndex";
const TRASH_ENABLED_SETTING = "trashEnabled";
const TRASH_DAYS_SETTING = "trashDays";
const TRASH_EMBEDDED_SETTING = "trashEmbedded";
const TRASH_NOTICE_SETTING = "trashNotice";
// The Foundry version the module was verified against (see the self-test).
const TESTED_VERSIONS = Object.freeze({ core: "14.371" });
const LEGACY_FLAG = "documentBackups";
const LEGACY_SCENE_BACKUP_FLAG = "sceneBackup";
const BACKUP_STORAGE_VERSION = 6;
const SUPPORTED_UI_LANGUAGES = Object.freeze(["en", "de"]);
const DEFAULT_UI_LANGUAGE = "en";
const MODULE_TRANSLATION_CACHE = new Map();
let MODULE_TRANSLATION_LOAD = null;
const LEGACY_STORAGE_ROOT = `modules/${MODULE_ID}/storage`;
const WORLD_STORAGE_ROOT = "scbr";
const DATA_STORAGE_SOURCE = "data";
const FORGE_STORAGE_SOURCE = "forgevtt";
// Latest absolute URL per rooted file path, as returned by uploads to The Forge in this session.
const FORGE_FILE_URLS = new Map();
const BACKUP_LOCK_TIMEOUT_MS = 8000;
const BACKUP_LOCK_RETRY_MS = 120;

const SUPPORTED_DOCUMENTS = [
  { documentName: "Scene", getCollection: () => game.scenes },
  { documentName: "Actor", getCollection: () => game.actors },
  { documentName: "Item", getCollection: () => game.items },
  { documentName: "JournalEntry", getCollection: () => game.journal },
  { documentName: "RollTable", getCollection: () => game.tables },
  { documentName: "Cards", getCollection: () => game.cards },
  { documentName: "Playlist", getCollection: () => game.playlists },
  { documentName: "Macro", getCollection: () => game.macros },
  { documentName: "Combat", getCollection: () => game.combats }
];

function getModuleTranslationOverride(key, languageOverride) {
  const language = getOverrideLanguage(languageOverride);
  return language ? MODULE_TRANSLATION_CACHE.get(language)?.[key] : undefined;
}

function localize(key, fallback, languageOverride) {
  const override = getModuleTranslationOverride(key, languageOverride);
  if (override) return override;
  const value = game.i18n.localize(key);
  return value === key ? fallback : value;
}

function format(key, data, fallback, languageOverride) {
  const override = getModuleTranslationOverride(key, languageOverride);
  if (override) return interpolateTemplate(override, data);
  const value = game.i18n.format(key, data);
  return value === key ? fallback : value;
}

function interpolateTemplate(template, data={}) {
  return String(template ?? "").replace(/\{([^}]+)\}/g, (_match, field) => {
    const replacement = data[field];
    return replacement === undefined || replacement === null ? `{${field}}` : String(replacement);
  });
}

function getRegisteredSettingValue(settingKey, fallback) {
  const fullKey = `${MODULE_ID}.${settingKey}`;
  if (!game?.settings?.settings?.has(fullKey)) return fallback;

  try {
    return game.settings.get(MODULE_ID, settingKey);
  } catch (_error) {
    return fallback;
  }
}

function getPreferredLanguage() {
  return getRegisteredSettingValue(UI_LANGUAGE_SETTING, "default");
}

function normalizeUiLanguage(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return DEFAULT_UI_LANGUAGE;
  if (SUPPORTED_UI_LANGUAGES.includes(normalized)) return normalized;

  const baseLanguage = normalized.split(/[-_.]/)[0];
  return SUPPORTED_UI_LANGUAGES.includes(baseLanguage) ? baseLanguage : DEFAULT_UI_LANGUAGE;
}

function getModuleLanguage(preferredLanguage=getPreferredLanguage()) {
  if (SUPPORTED_UI_LANGUAGES.includes(preferredLanguage)) return preferredLanguage;
  return normalizeUiLanguage(game.i18n?.lang);
}

function getOverrideLanguage(preferredLanguage=getPreferredLanguage()) {
  // Only an explicit module language swaps in the bundled JSON. "Follow Foundry" leaves every string to
  // game.i18n, which already merges this module's lang file, the English fallback and community translations.
  return SUPPORTED_UI_LANGUAGES.includes(preferredLanguage) ? preferredLanguage : null;
}

async function loadModuleTranslations(language) {
  const normalized = normalizeUiLanguage(language);
  if (MODULE_TRANSLATION_CACHE.has(normalized)) return MODULE_TRANSLATION_CACHE.get(normalized);

  const response = await fetch(`modules/${MODULE_ID}/lang/${normalized}.json`);
  if (!response.ok) {
    throw new Error(`Failed to load ${normalized} translations (${response.status})`);
  }

  const translations = await response.json();
  MODULE_TRANSLATION_CACHE.set(normalized, translations);
  return translations;
}

async function ensureModuleTranslationsLoaded() {
  if (!MODULE_TRANSLATION_LOAD) {
    MODULE_TRANSLATION_LOAD = Promise.all(SUPPORTED_UI_LANGUAGES.map((language) => loadModuleTranslations(language)))
      .catch((error) => {
        console.warn(`${MODULE_ID} |`, error);
        return null;
      });
  }

  return MODULE_TRANSLATION_LOAD;
}

function resetModuleTranslationState() {
  MODULE_TRANSLATION_CACHE.clear();
  MODULE_TRANSLATION_LOAD = null;
}

function getThemePreference() {
  return getRegisteredSettingValue(UI_THEME_SETTING, "signature");
}

function isSafetyBackupEnabled() {
  return getRegisteredSettingValue(SAFETY_BACKUP_SETTING, true) !== false;
}

function getFoundryLocale() {
  const language = String(game.i18n?.lang ?? "").trim().replace(/_/g, "-");
  if (!language) return DEFAULT_UI_LANGUAGE;

  try {
    return Intl.getCanonicalLocales(language)[0] ?? DEFAULT_UI_LANGUAGE;
  } catch (_error) {
    return DEFAULT_UI_LANGUAGE;
  }
}

function getLocaleForModule(preferredLanguage=getPreferredLanguage()) {
  return getOverrideLanguage(preferredLanguage) ?? getFoundryLocale();
}

function getDocumentType(document) {
  return document?.documentName ?? document?.constructor?.metadata?.name ?? null;
}

function getSupportedDocumentConfig(documentName) {
  return SUPPORTED_DOCUMENTS.find((config) => config.documentName === documentName) ?? null;
}

function getDocumentCollection(documentName) {
  return getSupportedDocumentConfig(documentName)?.getCollection() ?? null;
}

function getDocumentTypeLabel(documentOrName) {
  const documentName = typeof documentOrName === "string" ? documentOrName : getDocumentType(documentOrName);
  if (!documentName) return localize("scbr.document.unknown", "Document");

  const key = `DOCUMENT.${documentName}`;
  const localized = game.i18n.localize(key);
  return localized === key ? documentName : localized;
}

// "All Actors" instead of "All Actor": core keeps the plural label in the document metadata.
function getDocumentTypePluralLabel(documentName) {
  const key = globalThis.CONFIG?.[documentName]?.documentClass?.metadata?.labelPlural ?? `DOCUMENT.${documentName}s`;
  const localized = game.i18n.localize(key);
  return localized === key ? getDocumentTypeLabel(documentName) : localized;
}

function getDocumentDisplayName(document) {
  const name = document?.name?.trim();
  if (name) return name;
  return `${getDocumentTypeLabel(document)} ${document?.id ?? ""}`.trim();
}

function getTimestampString(dateString, languageOverride) {
  if (!dateString) return null;

  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return dateString;
  return date.toLocaleString(getLocaleForModule(languageOverride));
}

function formatBackupLabel(backup, languageOverride) {
  const timestamp = getTimestampString(backup?.createdAt, languageOverride);
  const name = backup?.name?.trim() || localize("scbr.backup.unnamed", "Unnamed Backup", languageOverride);
  return timestamp ? `${name} (${timestamp})` : name;
}

function escapeHtml(value) {
  return foundry.utils.escapeHTML(String(value ?? ""));
}

function getBackupDisplayParts(backup, languageOverride) {
  return {
    name: backup?.name?.trim() || localize("scbr.backup.unnamed", "Unnamed Backup", languageOverride),
    timestamp: getTimestampString(backup?.createdAt, languageOverride) || localize("scbr.backup.noDate", "No timestamp", languageOverride)
  };
}

function ensureStylesLoaded() {
  const href = `modules/${MODULE_ID}/styles/scbr.css`;
  if (document.querySelector(`link[data-${MODULE_ID}-styles]`)) return;
  if (Array.from(document.styleSheets).some((sheet) => sheet.href?.includes(href))) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = `${href}?v=${encodeURIComponent(game.modules.get(MODULE_ID)?.version ?? Date.now())}`;
  link.setAttribute(`data-${MODULE_ID}-styles`, "true");
  document.head.append(link);
}

function applyDialogTheme(element, theme=getThemePreference()) {
  if (!element) return;

  const resolvedTheme = theme === "foundry" ? "foundry" : "signature";
  element.dataset.uiTheme = resolvedTheme;
  element.classList.toggle("is-theme-foundry", resolvedTheme === "foundry");
  element.classList.toggle("is-theme-signature", resolvedTheme !== "foundry");
}

function sanitizePathSegment(value, fallback="unknown") {
  const normalized = String(value ?? "").trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return normalized || fallback;
}

function isUsingTheForge() {
  // The Forge may declare ForgeVTT as a top-level class binding, which is global but not a globalThis property.
  return typeof ForgeVTT !== "undefined" && ForgeVTT?.usingTheForge === true;
}

function getStorageSource() {
  // On The Forge the user's Assets Library is the writable store; elsewhere the user data folder.
  return isUsingTheForge() ? FORGE_STORAGE_SOURCE : DATA_STORAGE_SOURCE;
}

function isAbsoluteUrl(value) {
  return /^https?:\/\//i.test(String(value ?? ""));
}

function getDataWorldStorageRoot() {
  return `worlds/${game.world.id}/${WORLD_STORAGE_ROOT}`;
}

function getForgeWorldStorageRoot() {
  return `${MODULE_ID}/${game.world.id}`;
}

function getWorldStorageRoot() {
  // Backup payloads belong to the world, so keep them under the world's data tree.
  // The Forge has no writable world folder, so there they live per world in the Assets Library.
  return isUsingTheForge() ? getForgeWorldStorageRoot() : getDataWorldStorageRoot();
}

function getLegacyWorldStorageRoot() {
  return `worlds/${game.world.id}/${MODULE_ID}`;
}

function getStorageRoots() {
  const roots = [getDataWorldStorageRoot(), getLegacyWorldStorageRoot(), LEGACY_STORAGE_ROOT];
  return isUsingTheForge() ? [getForgeWorldStorageRoot(), ...roots] : roots;
}

function normalizeStoragePath(path) {
  const normalized = String(path ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  for (const root of getStorageRoots()) {
    const prefix = `${root}/`;
    if (normalized.startsWith(prefix)) return normalized.slice(prefix.length);
    if (normalized === root) return "";
  }
  return normalized;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getDocumentTypeStoragePath(documentType) {
  return `${sanitizePathSegment(documentType, "Document")}.json`;
}

function parseBackupPath(path, backupId=null, documentType=null) {
  const normalized = normalizeStoragePath(path);
  const [filePart, hashPart] = normalized.split("#", 2);
  const filePath = filePart || getDocumentTypeStoragePath(documentType);
  const resolvedBackupId = hashPart || backupId || null;
  const resolvedType = documentType || filePath.replace(/\.json$/i, "") || null;
  return {
    normalized,
    filePath,
    backupId: resolvedBackupId,
    documentType: resolvedType
  };
}

function buildBackupStoragePath(backup) {
  const filePath = getDocumentTypeStoragePath(backup.documentType);
  return `${filePath}#${sanitizePathSegment(backup.id, "backup")}`;
}

function sortBackups(backups) {
  return [...backups]
    .filter(Boolean)
    .sort((left, right) => String(right?.createdAt ?? "").localeCompare(String(left?.createdAt ?? "")));
}

function getRootedStoragePath(path, root=getWorldStorageRoot()) {
  return `${root}/${normalizeStoragePath(path)}`;
}

function getBackupFetchUrl(path, root=getWorldStorageRoot()) {
  return getRootedStoragePath(path, root);
}

function getBackupFileName(path) {
  const { filePath } = parseBackupPath(path);
  const parts = normalizeStoragePath(filePath).split("/").filter(Boolean);
  return parts.at(-1) ?? "backup.json";
}

function getBackupDirectoryPath(path) {
  const { filePath } = parseBackupPath(path);
  const parts = normalizeStoragePath(filePath).split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

function getStorageDirectoryTarget(path, root=getWorldStorageRoot()) {
  return getRootedStoragePath(path, root).replace(/\/+$/, "");
}

function appendCacheBuster(url) {
  return `${url}${String(url).includes("?") ? "&" : "?"}ts=${encodeURIComponent(Date.now())}`;
}

async function getForgeAssetBaseUrl() {
  if (typeof ForgeVTT === "undefined" || typeof ForgeAPI === "undefined") return null;
  const prefix = String(ForgeVTT?.ASSETS_LIBRARY_URL_PREFIX ?? "");
  if (!prefix || typeof ForgeAPI?.getUserId !== "function") return null;

  try {
    const userId = await ForgeAPI.getUserId();
    return userId ? `${prefix.replace(/\/+$/, "")}/${userId}/` : null;
  } catch (error) {
    console.warn(`${MODULE_ID} | Could not resolve the Forge Assets Library URL.`, error);
    return null;
  }
}

async function getForgeAssetUrl(rootedPath) {
  const baseUrl = await getForgeAssetBaseUrl();
  return baseUrl ? `${baseUrl}${String(rootedPath ?? "").replace(/^\/+/, "")}` : null;
}

function rememberStorageFileUrl(rootedPath, url) {
  if (isUsingTheForge() && isAbsoluteUrl(url)) FORGE_FILE_URLS.set(rootedPath, url);
}

function getFileUrlHints(backups, filePath) {
  // A stored url always belongs to the world storage file named by the entry's own path.
  return (backups ?? [])
    .filter((backup) => backup?.path && isAbsoluteUrl(backup.url) && parseBackupPath(backup.path).filePath === filePath)
    .map((backup) => backup.url);
}

function getIndexedFileUrls(filePath) {
  try {
    return getFileUrlHints(getStoredBackupSetting(MODULE_ID)?.backups, filePath);
  } catch (_error) {
    return [];
  }
}

async function getStorageFileCandidates(filePath, { roots=getStorageRoots(), urls=[] } = {}) {
  if (!isUsingTheForge()) {
    return roots.map((root) => ({ root, url: getBackupFetchUrl(filePath, root), known: false }));
  }

  const worldRoot = getWorldStorageRoot();
  const assetBaseUrl = await getForgeAssetBaseUrl();
  const candidates = [];
  const addCandidate = (root, url, known=false) => {
    if (!url || candidates.some((candidate) => candidate.url === url)) return;
    candidates.push({ root, url, known });
  };

  for (const root of roots) {
    const rootedPath = getRootedStoragePath(filePath, root);
    if (root === worldRoot) {
      // Absolute URLs returned by uploads come first; the newest one from this session leads.
      addCandidate(root, FORGE_FILE_URLS.get(rootedPath), true);
      for (const url of [...urls, ...getIndexedFileUrls(filePath)]) {
        if (isAbsoluteUrl(url)) addCandidate(root, url, true);
      }
    }

    // Entries without a stored URL: computed Assets Library URL first, the relative path as last resort.
    // Files written with source "data" before Forge support also live in the Assets Library at that path.
    if (assetBaseUrl) addCandidate(root, `${assetBaseUrl}${rootedPath}`);
    addCandidate(root, rootedPath);
  }

  return candidates;
}

async function fetchStorageCandidate(candidate) {
  try {
    const response = await fetch(appendCacheBuster(candidate.url), { cache: "no-store" });
    if (!response.ok) return null;
    return { ...candidate, data: await response.json() };
  } catch (error) {
    // Off The Forge every failure stays fatal as before. On The Forge only URLs from our own uploads are,
    // because a write that cannot read its file would replace it with a partial copy.
    if (!isUsingTheForge() || candidate.known) throw error;
    console.warn(`${MODULE_ID} | Could not read '${candidate.url}'.`, error);
    return null;
  }
}

async function* iterateStorageFiles(filePath, options={}) {
  for (const candidate of await getStorageFileCandidates(filePath, options)) {
    const loaded = await fetchStorageCandidate(candidate);
    if (loaded) yield loaded;
  }
}

async function uploadStorageFile(serializedStore, filePath, root=getWorldStorageRoot()) {
  const file = new File([
    JSON.stringify(serializedStore, null, 2)
  ], getBackupFileName(filePath), {
    type: "application/json",
    lastModified: Date.now()
  });

  const response = await foundry.applications.apps.FilePicker.implementation.upload(getStorageSource(), getStorageDirectoryTarget(getBackupDirectoryPath(filePath), root), file, {}, { notify: false });
  if (response?.path) rememberStorageFileUrl(getRootedStoragePath(filePath, root), response.path);
  return response;
}

function withStoredFileUrl(backup, url) {
  // On The Forge, uploads answer with the absolute Assets Library URL; keep it next to the relative path.
  return backup && isAbsoluteUrl(url) ? { ...backup, url } : backup;
}

async function acquireBackupStoreLock({ timeoutMs=BACKUP_LOCK_TIMEOUT_MS, retryMs=BACKUP_LOCK_RETRY_MS } = {}) {
  const token = `${game.user.id}-${foundry.utils.randomID()}`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const current = game.settings.get(MODULE_ID, STORE_LOCK_SETTING);
    const expiresAt = Number(current?.expiresAt ?? 0);
    const active = current?.token && expiresAt > Date.now() && current.owner !== game.user.id;

    if (active) {
      await sleep(retryMs);
      continue;
    }

    const candidate = {
      token,
      owner: game.user.id,
      expiresAt: Date.now() + timeoutMs,
      acquiredAt: new Date().toISOString()
    };

    await game.settings.set(MODULE_ID, STORE_LOCK_SETTING, candidate);
    const written = game.settings.get(MODULE_ID, STORE_LOCK_SETTING);
    if (written?.token === token) return token;

    await sleep(retryMs);
  }

  throw new Error("Timed out while waiting for backup storage lock.");
}

async function releaseBackupStoreLock(token) {
  const current = game.settings.get(MODULE_ID, STORE_LOCK_SETTING);
  if (current?.token !== token) return;

  await game.settings.set(MODULE_ID, STORE_LOCK_SETTING, {
    token: null,
    owner: null,
    expiresAt: 0,
    acquiredAt: null
  });
}

async function withBackupStoreLock(fn, options={}) {
  const token = await acquireBackupStoreLock(options);
  try {
    return await fn();
  } finally {
    await releaseBackupStoreLock(token);
  }
}

async function ensureStorageDirectoryExists(path, root=getWorldStorageRoot()) {
  const filePicker = foundry.applications.apps.FilePicker.implementation;

  if (isUsingTheForge()) {
    // The Forge creates every missing parent in one call, and upload creates the target folder anyway.
    try {
      await filePicker.createDirectory(FORGE_STORAGE_SOURCE, getStorageDirectoryTarget(path, root), { notify: false });
    } catch (_error) {
      // Existing folders and Assets Library quirks are not fatal here.
    }
    return;
  }

  const target = getRootedStoragePath(path, root);
  const segments = target.split("/").filter(Boolean);
  let currentPath = "";

  for (const segment of segments) {
    currentPath = currentPath ? `${currentPath}/${segment}` : segment;
    try {
      await filePicker.createDirectory("data", currentPath, { notify: false });
    } catch (error) {
      const message = error?.message ?? String(error ?? "");
      if (!/EEXIST|already exists|FILES.ErrorCreateDirExists/i.test(message)) throw error;
    }
  }
}

async function writeBackupFile(backup, path=null) {
  return withBackupStoreLock(async () => {
    const resolvedPath = normalizeStoragePath(path ?? backup.path) || buildBackupStoragePath(backup);
    const parsedPath = parseBackupPath(resolvedPath, backup?.id, backup?.documentType);
    await ensureStorageDirectoryExists(getBackupDirectoryPath(parsedPath.filePath));

    let store = { version: BACKUP_STORAGE_VERSION, documentType: parsedPath.documentType, backups: [] };
    for await (const { data: loaded } of iterateStorageFiles(parsedPath.filePath, { urls: getFileUrlHints([backup], parsedPath.filePath) })) {
      if (Array.isArray(loaded?.backups)) {
        store = {
          version: loaded.version ?? BACKUP_STORAGE_VERSION,
          documentType: loaded.documentType ?? parsedPath.documentType,
          backups: loaded.backups.map((entry) => normalizeBackup(entry)).filter(Boolean)
        };
      }
      break;
    }

    // The file URL belongs in the index only, never inside the payload file.
    const { url: _fileUrl, ...backupData } = backup;
    const payload = {
      ...backupData,
      path: resolvedPath,
      data: foundry.utils.deepClone(backup.data)
    };

    const backupId = parsedPath.backupId || payload.id;
    if (!backupId) throw new Error("Cannot persist backup without an id.");

    const nextBackups = sortBackups([
      ...store.backups.filter((entry) => entry.id !== backupId),
      { ...payload, id: backupId, documentType: parsedPath.documentType, path: `${parsedPath.filePath}#${backupId}` }
    ]);

    const serializedStore = {
      version: BACKUP_STORAGE_VERSION,
      documentType: parsedPath.documentType,
      backups: nextBackups
    };

    const response = await uploadStorageFile(serializedStore, parsedPath.filePath);
    if (!response?.path) {
      throw new Error(`Failed to write backup file '${parsedPath.filePath}'.`);
    }

    return withStoredFileUrl(
      normalizeBackup({ ...payload, id: backupId, documentType: parsedPath.documentType, path: `${parsedPath.filePath}#${backupId}` }),
      response.path
    );
  });
}

/**
 * The backup is in the index, but its file or its entry in the file is gone (world copied without its scbr folder,
 * file removed by hand). The manager offers to remove such an entry.
 */
class MissingBackupError extends Error {
  constructor(message, backup) {
    super(message);
    this.name = "MissingBackupError";
    this.backup = backup ?? null;
  }
}

async function readBackupFile(backup, { includeSource=false } = {}) {
  const path = normalizeStoragePath(backup?.path);
  if (!path && !backup?.id) {
    throw new Error(format("scbr.notification.invalidBackup", { documentName: backup?.documentName ?? localize("scbr.document.unknown", "Document") }, `The stored backup for '${backup?.documentName ?? localize("scbr.document.unknown", "Document")}' is invalid.`));
  }

  const parsedPath = parseBackupPath(path, backup?.id, backup?.documentType);
  if (!parsedPath.filePath || !parsedPath.backupId) {
    throw new Error(format("scbr.notification.invalidBackup", { documentName: backup?.documentName ?? localize("scbr.document.unknown", "Document") }, `The stored backup for '${backup?.documentName ?? localize("scbr.document.unknown", "Document")}' is invalid.`));
  }

  let payload = null;
  let sourceRoot = null;
  let sourceUrl = null;

  for await (const { root, url, data: loaded } of iterateStorageFiles(parsedPath.filePath, { urls: [backup?.url] })) {
    // Storage format: one file per document type with a backups array.
    if (Array.isArray(loaded?.backups)) {
      const backups = loaded.backups.map((entry) => normalizeBackup(entry)).filter(Boolean);
      payload = backups.find((entry) => entry.id === parsedPath.backupId) ?? null;
    }

    if (!payload) continue;
    sourceRoot = root;
    sourceUrl = url;
    break;
  }

  if (!payload) {
    throw new MissingBackupError(format("scbr.notification.invalidBackup", { documentName: backup?.documentName ?? localize("scbr.document.unknown", "Document") }, `The stored backup for '${backup?.documentName ?? localize("scbr.document.unknown", "Document")}' is invalid.`), backup);
  }

  const normalized = normalizeBackup({ ...payload, path: `${parsedPath.filePath}#${parsedPath.backupId}` });
  const resolved = sourceRoot === getWorldStorageRoot() ? withStoredFileUrl(normalized, sourceUrl) : normalized;

  if (includeSource) {
    return {
      backup: resolved,
      sourceRoot,
      sourceUrl
    };
  }

  return resolved;
}

async function deleteBackupFile(path, { storageRoots=null, url=null } = {}) {
  return withBackupStoreLock(async () => {
    const normalizedPath = normalizeStoragePath(path);
    if (!normalizedPath) return { deleted: false, unsupported: false };

    const parsedPath = parseBackupPath(normalizedPath);
    if (!parsedPath.filePath || !parsedPath.backupId) return { deleted: false, unsupported: false };

    const roots = storageRoots ?? getStorageRoots();
    let deleted = false;

    // Foundry has no client-side delete: rewrite the type file without the entry, in the root it was found in.
    for await (const { root, data: loaded } of iterateStorageFiles(parsedPath.filePath, { roots, urls: [url] })) {
      const currentBackups = Array.isArray(loaded?.backups)
        ? loaded.backups.map((entry) => normalizeBackup(entry)).filter(Boolean)
        : [];
      const nextBackups = currentBackups.filter((entry) => entry.id !== parsedPath.backupId);
      if (nextBackups.length === currentBackups.length) continue;

      await ensureStorageDirectoryExists(getBackupDirectoryPath(parsedPath.filePath), root);

      const serializedStore = {
        version: BACKUP_STORAGE_VERSION,
        documentType: loaded?.documentType ?? parsedPath.documentType,
        backups: nextBackups
      };

      const upload = await uploadStorageFile(serializedStore, parsedPath.filePath, root);
      if (!upload?.path) {
        throw new Error(`Failed to update backup file '${parsedPath.filePath}'.`);
      }
      deleted = true;
      break;
    }

    return { deleted, unsupported: false };
  });
}

function pickBackupEnvironment(backup) {
  // Kept in the index too, so the restore confirmation can compare without reading the payload file.
  return {
    coreGeneration: backup?.coreGeneration ?? null,
    coreBuild: backup?.coreBuild ?? null,
    systemId: backup?.systemId || null,
    systemVersion: backup?.systemVersion || null
  };
}

function normalizeBackupIndex(backup) {
  const path = normalizeStoragePath(backup?.path ?? backup?.filePath);
  if (!path) return null;

  const index = {
    id: backup.id || foundry.utils.randomID(),
    name: backup.name?.trim() || backup.documentName || localize("scbr.backup.unnamed", "Unnamed Backup"),
    documentId: backup.documentId || null,
    documentName: backup.documentName || localize("scbr.backup.unnamed", "Unnamed Backup"),
    documentType: backup.documentType || null,
    createdAt: backup.createdAt || new Date().toISOString(),
    ...pickBackupEnvironment(backup),
    path
  };

  // Absolute file URL from The Forge, only present for files stored in its Assets Library.
  if (isAbsoluteUrl(backup.url)) index.url = backup.url;
  return index;
}

function normalizeBackup(backup) {
  if (!backup?.data || typeof backup.data !== "object") return null;

  return {
    id: backup.id || foundry.utils.randomID(),
    name: backup.name?.trim() || backup.documentName || localize("scbr.backup.unnamed", "Unnamed Backup"),
    documentId: backup.documentId || null,
    documentName: backup.documentName || localize("scbr.backup.unnamed", "Unnamed Backup"),
    documentType: backup.documentType || null,
    createdAt: backup.createdAt || new Date().toISOString(),
    ...pickBackupEnvironment(backup),
    path: normalizeStoragePath(backup.path ?? backup.filePath),
    data: foundry.utils.deepClone(backup.data)
  };
}

function getStoredBackupSetting(moduleId=MODULE_ID) {
  return game.settings.get(moduleId, STORE_SETTING);
}

function getBackupStore() {
  const stored = getStoredBackupSetting(MODULE_ID);
  if (!stored || !Array.isArray(stored.backups)) {
    return {
      version: BACKUP_STORAGE_VERSION,
      backups: []
    };
  }

  return {
    version: stored.version ?? BACKUP_STORAGE_VERSION,
    backups: stored.backups.map((backup) => normalizeBackupIndex(backup)).filter(Boolean)
  };
}

function getEmbeddedBackupsFromStore(moduleId=MODULE_ID) {
  const stored = getStoredBackupSetting(moduleId);
  if (!stored || !Array.isArray(stored.backups)) return [];
  return stored.backups.map((backup) => normalizeBackup(backup)).filter(Boolean);
}

function getLegacyBackupStore(moduleId) {
  const stored = getStoredBackupSetting(moduleId);
  if (!stored || !Array.isArray(stored.backups)) return [];
  return stored.backups.map((backup) => normalizeBackup(backup)).filter(Boolean);
}

async function listWorldStorageFileNames() {
  // One browse call off The Forge tells which type files exist, so the rescan does not probe missing ones (404s).
  // Any failure returns null and the rescan reads every type file as before.
  if (isUsingTheForge()) return null;

  try {
    const result = await foundry.applications.apps.FilePicker.implementation.browse(DATA_STORAGE_SOURCE, getWorldStorageRoot());
    if (!Array.isArray(result?.files)) return null;
    return new Set(result.files.map((file) => String(file ?? "").split("?")[0].split("/").pop()));
  } catch (_error) {
    return null;
  }
}

function getIndexedDocumentTypes(knownBackups=[]) {
  let indexed = [];
  try {
    indexed = getStoredBackupSetting(MODULE_ID)?.backups ?? [];
  } catch (_error) {
    indexed = [];
  }

  return new Set([...(knownBackups ?? []), ...(Array.isArray(indexed) ? indexed : [])]
    .map((backup) => backup?.documentType)
    .filter(Boolean));
}

async function collectBackupsFromTypeFiles(knownBackups=[]) {
  const collected = [];
  const existingFiles = await listWorldStorageFileNames();
  const indexedTypes = getIndexedDocumentTypes(knownBackups);

  for (const config of SUPPORTED_DOCUMENTS) {
    const filePath = getDocumentTypeStoragePath(config.documentName);
    // Skip only files the listing lacks and the index does not mention; reading too much is safe, skipping is not.
    if (existingFiles && !existingFiles.has(filePath) && !indexedTypes.has(config.documentName)) continue;

    let file = null;
    for await (const candidate of iterateStorageFiles(filePath, { roots: [getWorldStorageRoot()], urls: getFileUrlHints(knownBackups, filePath) })) {
      file = candidate;
      break;
    }
    if (!file) continue;

    const loaded = file.data;
    if (!Array.isArray(loaded?.backups)) continue;

    for (const raw of loaded.backups) {
      const normalized = normalizeBackup({ ...raw, documentType: raw.documentType || config.documentName });
      if (!normalized) continue;
      collected.push(normalizeBackupIndex(withStoredFileUrl({ ...normalized, path: `${filePath}#${normalized.id}` }, file.url)));
    }
  }

  return sortBackups(collected).filter(Boolean);
}

async function clearBackupStore(moduleId) {
  if (moduleId !== MODULE_ID) {
    await game.settings.set(moduleId, STORE_SETTING, {
      version: BACKUP_STORAGE_VERSION,
      backups: []
    });
    return;
  }

  await withBackupStoreLock(async () => {
    await game.settings.set(moduleId, STORE_SETTING, {
      version: BACKUP_STORAGE_VERSION,
      backups: []
    });
  });
}

async function unsetLegacyDocumentFlag(document, scope, key) {
  try {
    await document.unsetFlag(scope, key);
  } catch (error) {
    const message = error?.message ?? String(error ?? "");
    if (/not valid or not currently active/i.test(message)) return;
    throw error;
  }
}

async function saveBackupStore(backups) {
  await withBackupStoreLock(async () => {
    const fallbackIndex = sortBackups(backups ?? []).map((backup) => normalizeBackupIndex(backup)).filter(Boolean);
    const indexedFromFiles = await collectBackupsFromTypeFiles(fallbackIndex);
    const normalizedBackups = indexedFromFiles.length ? indexedFromFiles : fallbackIndex;

    await game.settings.set(MODULE_ID, STORE_SETTING, {
      version: BACKUP_STORAGE_VERSION,
      backups: normalizedBackups
    });
  });
}

function getAllBackups() {
  return sortBackups(getBackupStore().backups);
}

function getBackups(document) {
  const documentType = getDocumentType(document);
  return getAllBackups().filter((backup) => backup.documentType === documentType && backup.documentId === document.id);
}

function getBackupById(document, backupId) {
  return getBackups(document).find((backup) => backup.id === backupId) ?? null;
}

async function setBackups(document, backups) {
  const documentType = getDocumentType(document);
  const remaining = getAllBackups().filter((backup) => !(backup.documentType === documentType && backup.documentId === document.id));
  await saveBackupStore([...remaining, ...backups]);
}

function getLegacyBackups(document) {
  const namespaces = [MODULE_ID, ...LEGACY_MODULE_IDS];
  let stored = null;

  for (const namespace of namespaces) {
    stored = foundry.utils.getProperty(document, `flags.${namespace}.${LEGACY_FLAG}`);
    if (stored) break;
  }

  if (!stored && getDocumentType(document) === "Scene") {
    for (const namespace of namespaces) {
      stored = foundry.utils.getProperty(document, `flags.${namespace}.${LEGACY_SCENE_BACKUP_FLAG}`);
      if (stored) break;
    }
  }

  if (!stored) return [];

  const rawBackups = Array.isArray(stored?.backups)
    ? stored.backups
    : Array.isArray(stored)
      ? stored
      : [stored];

  return rawBackups
    .map((backup) => normalizeBackup({
      ...backup,
      documentId: backup.documentId || document.id,
      documentName: backup.documentName || getDocumentDisplayName(document),
      documentType: backup.documentType || getDocumentType(document)
    }))
    .filter(Boolean);
}

async function migrateLegacyBackups() {
  const embeddedBackups = getEmbeddedBackupsFromStore(MODULE_ID);
  const rawModuleStore = getStoredBackupSetting(MODULE_ID);
  const embeddedKeys = new Set((rawModuleStore?.backups ?? [])
    .filter((backup) => backup?.data && typeof backup.data === "object")
    .map((backup) => `${backup.documentType ?? null}|${backup.documentId ?? null}|${backup.id ?? null}`));
  const indexedBackups = getAllBackups().filter((backup) => !embeddedKeys.has(`${backup.documentType}|${backup.documentId}|${backup.id}`));
  const existing = [];
  const legacyStoresToClear = new Set();
  let migratedIndexedBackups = false;
  let migratedDocumentFlags = false;

  // Re-home indexed files into the world storage root when they still point to legacy module storage.
  for (const entry of indexedBackups) {
    let resolved;
    try {
      resolved = await readBackupFile(entry, { includeSource: true });
    } catch (error) {
      // An index entry whose file is gone (world copied without its scbr folder, file removed by hand) stays as it is.
      // It must not stop the migration of the others or the start of the module.
      console.warn(`${MODULE_ID} | Could not read backup '${entry.path || entry.id}' during migration.`, error);
      existing.push(entry);
      continue;
    }
    const canonicalPath = buildBackupStoragePath(resolved.backup);
    if (resolved.sourceRoot !== getWorldStorageRoot() || normalizeStoragePath(entry.path) !== canonicalPath) {
      const rewritten = await writeBackupFile(resolved.backup, canonicalPath);
      try {
        await deleteBackupFile(resolved.backup.path || entry.path, { storageRoots: [resolved.sourceRoot], url: resolved.sourceUrl });
      } catch (error) {
        // On The Forge legacy folders may not be writable; the copy above already lives in the Assets Library.
        if (!isUsingTheForge()) throw error;
        console.warn(`${MODULE_ID} | Could not clean up legacy backup file '${resolved.backup.path || entry.path}'.`, error);
      }
      existing.push(normalizeBackupIndex(rewritten));
      migratedIndexedBackups = true;
    } else {
      existing.push(entry);
    }
  }
  const seen = new Set(existing.map((backup) => `${backup.documentType}|${backup.documentId}|${backup.id}`));
  const merged = [...existing];
  let changed = embeddedBackups.length > 0 || migratedIndexedBackups;

  for (const backup of embeddedBackups) {
    const key = `${backup.documentType}|${backup.documentId}|${backup.id}`;
    if (seen.has(key)) continue;
    const persisted = await writeBackupFile(backup);
    seen.add(key);
    merged.push(normalizeBackupIndex(persisted));
  }

  for (const legacyModuleId of LEGACY_MODULE_IDS) {
    const legacyStoreBackups = getLegacyBackupStore(legacyModuleId);
    if (legacyStoreBackups.length) legacyStoresToClear.add(legacyModuleId);

    for (const backup of legacyStoreBackups) {
      const key = `${backup.documentType}|${backup.documentId}|${backup.id}`;
      if (seen.has(key)) continue;
      const persisted = await writeBackupFile(backup);
      seen.add(key);
      merged.push(normalizeBackupIndex(persisted));
      changed = true;
    }
  }

  for (const config of SUPPORTED_DOCUMENTS) {
    for (const document of config.getCollection()?.contents ?? []) {
      const legacyBackups = getLegacyBackups(document);
      if (!legacyBackups.length) continue;

      for (const backup of legacyBackups) {
        const key = `${backup.documentType}|${backup.documentId}|${backup.id}`;
        if (seen.has(key)) continue;
        const persisted = await writeBackupFile(backup);
        seen.add(key);
        merged.push(normalizeBackupIndex(persisted));
        changed = true;
      }

      for (const namespace of [MODULE_ID, ...LEGACY_MODULE_IDS]) {
        await unsetLegacyDocumentFlag(document, namespace, LEGACY_FLAG);
        if (config.documentName === "Scene") {
          await unsetLegacyDocumentFlag(document, namespace, LEGACY_SCENE_BACKUP_FLAG);
        }
      }
      migratedDocumentFlags = true;
    }
  }

  if (changed) {
    await saveBackupStore(merged);
  }

  if (migratedDocumentFlags || legacyStoresToClear.size) {
    for (const legacyModuleId of legacyStoresToClear) {
      await clearBackupStore(legacyModuleId);
    }
  }
}

function getContextDataset(target) {
  if (!target) return null;
  if (target instanceof HTMLElement) return target.dataset;
  if (typeof target.data === "function") {
    return {
      entryId: target.data("entryId"),
      sceneId: target.data("sceneId"),
      documentId: target.data("documentId")
    };
  }
  return null;
}

function getDocumentIdFromContext(target) {
  const dataset = getContextDataset(target);
  return dataset?.entryId ?? dataset?.sceneId ?? dataset?.documentId ?? null;
}

function getWorldEnvironment() {
  return {
    coreGeneration: game.release?.generation ?? null,
    coreBuild: game.release?.build ?? null,
    systemId: game.system?.id ?? null,
    systemVersion: game.system?.version ?? null
  };
}

function formatEnvironmentLabel(environment, { core=true, system=true, build=false } = {}) {
  const parts = [];
  if (core && environment?.coreGeneration != null) {
    const coreBuild = build && environment.coreBuild != null ? `.${environment.coreBuild}` : "";
    parts.push(`Foundry ${environment.coreGeneration}${coreBuild}`);
  }
  if (system && environment?.systemId) {
    parts.push([environment.systemId, environment.systemVersion].filter(Boolean).join(" "));
  }
  return parts.join(" / ");
}

function hasEnvironmentMismatch(backup, world=getWorldEnvironment()) {
  // Only what the backup recorded counts, so older backups without system data never warn about it.
  const generationDiffers = backup?.coreGeneration != null && world.coreGeneration != null
    && Number(backup.coreGeneration) !== Number(world.coreGeneration);
  const systemDiffers = Boolean(backup?.systemId && world.systemId)
    && (backup.systemId !== world.systemId || Boolean(backup.systemVersion && backup.systemVersion !== world.systemVersion));
  return generationDiffers || systemDiffers;
}

function getCompatibilityWarning(backup, world=getWorldEnvironment()) {
  if (!hasEnvironmentMismatch(backup, world)) return null;

  // Both sides name the same parts, so a backup without system data is not compared against the world system.
  const parts = { core: backup.coreGeneration != null, system: Boolean(backup.systemId) };
  const backupEnvironment = formatEnvironmentLabel(backup, parts);
  const worldEnvironment = formatEnvironmentLabel(world, parts);
  return format("scbr.backup.versionWarning", { backupEnvironment, worldEnvironment }, `This backup was made with ${backupEnvironment}, this world runs ${worldEnvironment}. Foundry migrates the data, but check the result.`);
}

function buildBackupPayload(document, name) {
  const data = document.toObject();
  if (data.flags?.[MODULE_ID]) {
    delete data.flags[MODULE_ID];
    if (!Object.keys(data.flags).length) delete data.flags;
  }

  return {
    id: foundry.utils.randomID(),
    name: name?.trim() || getDocumentDisplayName(document),
    documentId: document.id,
    documentName: getDocumentDisplayName(document),
    documentType: getDocumentType(document),
    createdAt: new Date().toISOString(),
    ...getWorldEnvironment(),
    data
  };
}

function sanitizeFlags(data) {
  if (!data.flags?.[MODULE_ID]) return;
  delete data.flags[MODULE_ID];
  if (!Object.keys(data.flags).length) delete data.flags;
}

function buildRestoreData(document, backup) {
  if (!backup?.data || typeof backup.data !== "object") {
    throw new Error(format("scbr.notification.invalidBackup", { documentName: getDocumentDisplayName(document) }, `The stored backup for '${getDocumentDisplayName(document)}' is invalid.`));
  }

  const restoreData = foundry.utils.deepClone(backup.data);
  restoreData._id = document.id;
  restoreData.name ??= getDocumentDisplayName(document);
  sanitizeFlags(restoreData);
  return restoreData;
}

function isValidDocumentId(id) {
  // Same rule as foundry.data.validators.isValidId in v13 and v14.
  return typeof id === "string" && /^[a-zA-Z0-9]{16}$/.test(id);
}

function getReconstructionId(backup, collection) {
  // The original id keeps @UUID links, linked tokens and combat references working.
  const id = backup?.documentId ?? backup?.data?._id ?? null;
  if (!isValidDocumentId(id)) return null;
  // Documents with invalid source data still occupy their id, so ask for those too.
  if (collection?.get?.(id, { invalid: true })) return null;
  return id;
}

function buildReconstructionData(backup, documentId=null) {
  const createData = foundry.utils.deepClone(backup.data);
  // Embedded documents keep their ids anyway: keepEmbeddedIds defaults to true on create.
  if (documentId) createData._id = documentId;
  else delete createData._id;
  createData.name ??= backup.documentName;
  sanitizeFlags(createData);

  if (createData.folder && !game.folders.get(createData.folder)) {
    createData.folder = null;
  }

  return createData;
}

function getDocumentBackupSummary(document) {
  const backups = getBackups(document);
  if (!backups.length) return null;
  return {
    count: backups.length,
    latest: backups[0]
  };
}

function resolveDocumentForBackup(backup) {
  return getDocumentCollection(backup.documentType)?.get(backup.documentId) ?? null;
}

function createEntryFromBackup(backup) {
  return {
    backup,
    document: resolveDocumentForBackup(backup)
  };
}

function buildCreateContent(document) {
  const defaultName = getDocumentDisplayName(document);
  return buildDialogLayout({
    eyebrow: getDocumentTypeLabel(document),
    title: localize("scbr.dialog.create.title", "Create Backup"),
    summary: format("scbr.dialog.create.summary", { documentName: getDocumentDisplayName(document) }, `Create a new backup for ${getDocumentDisplayName(document)}.`),
    count: getBackups(document).length,
    sectionLabel: localize("scbr.dialog.create.nameLabel", "Backup name"),
    sectionHint: localize("scbr.dialog.create.hint", "The current date and time are stored automatically."),
    showCount: false,
    showPanelHeader: false,
    rowsHtml: `
      <div class="scbr-input-panel">
        <div class="scbr-field-group">
          <label class="scbr-panel-title" for="scbr-name-input">${escapeHtml(localize("scbr.dialog.create.nameLabel", "Backup name"))}</label>
          <input id="scbr-name-input" class="scbr-text-input" type="text" name="backupName" value="${escapeHtml(defaultName)}" autofocus>
        </div>
      </div>
    `
  });
}

async function promptForBackupName(document) {
  const content = buildCreateContent(document);

  const name = await waitForBackupDialog({
    title: localize("scbr.dialog.create.title", "Create Backup"),
    content,
    dialogClass: "scbr-dialog scbr-create-dialog",
    width: 720,
    autoHeight: true,
    onRender: (dialog) => {
      const input = dialog.element.querySelector("#scbr-name-input");
      input?.focus();
      input?.select();
    },
    buttons: [
      {
        action: "submit",
        label: localize("scbr.dialog.create.submit", "Create Backup"),
        default: true,
        callback: (_event, button) => button.form.elements.backupName.value.trim()
      },
      {
        action: "cancel",
        label: localize("scbr.action.cancel", "Cancel")
      }
    ]
  });

  return name ?? null;
}

async function storeBackup(document, name) {
  const backups = getBackups(document);
  const payload = buildBackupPayload(document, name);
  const storedBackup = await writeBackupFile(payload);
  backups.unshift(normalizeBackupIndex(storedBackup));

  await setBackups(document, backups);
  return storedBackup;
}

async function createBackup(document) {
  const name = await promptForBackupName(document);
  if (name === null) return;

  const storedBackup = await storeBackup(document, name);
  countFeature(MODULE_ID, "backupCreate");
  tipUsed(MODULE_ID, "backupCreate");
  ui.notifications.info(format("scbr.notification.backupCreated", {
    backupName: formatBackupLabel(storedBackup),
    documentName: getDocumentDisplayName(document)
  }, `Backup '${formatBackupLabel(storedBackup)}' created for '${getDocumentDisplayName(document)}'.`));
}

// The list and the summary show the time of every backup, so the name leaves it out.
function getSafetyBackupName() {
  return localize("scbr.backup.safetyName", "Before restore");
}

function buildRestoreConfirmContent(document, backup, { safetyBackup=true } = {}) {
  const documentName = getDocumentDisplayName(document);
  const hint = safetyBackup
    ? localize("scbr.dialog.restoreConfirm.safetyHint", "The current state is saved as a backup first, so you can undo the restore.")
    : localize("scbr.dialog.restoreConfirm.noSafetyHint", "The automatic backup before a restore is turned off in the module settings.");
  const compatibilityWarning = getCompatibilityWarning(backup);
  const warningHtml = compatibilityWarning
    ? `<p class="scbr-compat-warning"><i class="fas fa-triangle-exclamation"></i> ${foundry.utils.escapeHTML(compatibilityWarning)}</p>`
    : "";

  return `<p>${foundry.utils.escapeHTML(format("scbr.dialog.restoreConfirm.body", {
      backupName: formatBackupLabel(backup),
      documentName
    }, `Restore backup '${formatBackupLabel(backup)}' for '${documentName}'? The current state of the document will be overwritten.`))}</p>${warningHtml}<p>${foundry.utils.escapeHTML(hint)}</p>`;
}

async function confirmRestore(document, backup, { safetyBackup=true } = {}) {
  return foundry.applications.api.DialogV2.confirm({
    window: {
      title: localize("scbr.dialog.restoreConfirm.title", "Restore Backup")
    },
    content: buildRestoreConfirmContent(document, backup, { safetyBackup }),
    yes: {
      label: localize("scbr.dialog.restoreConfirm.confirm", "Restore")
    },
    no: {
      label: localize("scbr.action.cancel", "Cancel")
    },
    rejectClose: false,
    modal: true
  });
}

async function restoreBackup(document, backupId, { confirm=true } = {}) {
  const backupIndex = getBackupById(document, backupId);
  if (!backupIndex) {
    ui.notifications.warn(format("scbr.notification.noBackup", { documentName: getDocumentDisplayName(document) }, `No backup exists for '${getDocumentDisplayName(document)}'.`));
    return false;
  }

  const safetyEnabled = isSafetyBackupEnabled();
  if (confirm) {
    const confirmed = await confirmRestore(document, backupIndex, { safetyBackup: safetyEnabled });
    if (!confirmed) return false;
  }

  const backup = await readBackupFile(backupIndex);
  const restoreData = buildRestoreData(document, backup);
  // Keep the current state one click away. If this copy cannot be saved, the restore does not run.
  const safetyBackup = safetyEnabled ? await storeBackup(document, getSafetyBackupName()) : null;
  // What this update removes from the document is part of the restore, not a deletion for the trash
  await trashService.suspend(() => document.update(restoreData, { diff: false, recursive: false, scbrRestore: true }));
  countFeature(MODULE_ID, "backupRestore");
  if (safetyBackup) {
    countFeature(MODULE_ID, "safetyBackup");
    tipUsed(MODULE_ID, "safetyBackup");
  }

  if (getDocumentType(document) === "Scene" && canvas?.scene?.id === document.id) {
    await canvas.draw();
  }

  // Without the confirmation dialog the version warning goes into a notification instead.
  const compatibilityWarning = confirm ? null : getCompatibilityWarning(backup);
  if (compatibilityWarning) ui.notifications.warn(compatibilityWarning);

  if (safetyBackup) {
    ui.notifications.info(format("scbr.notification.backupRestoredWithSafety", {
      backupName: formatBackupLabel(backup),
      documentName: getDocumentDisplayName(document),
      safetyName: safetyBackup.name
    }, `Backup '${formatBackupLabel(backup)}' restored for '${getDocumentDisplayName(document)}'. The previous state was saved as '${safetyBackup.name}'.`));
    return true;
  }

  ui.notifications.info(format("scbr.notification.backupRestored", {
    backupName: formatBackupLabel(backup),
    documentName: getDocumentDisplayName(document)
  }, `Backup '${formatBackupLabel(backup)}' restored for '${getDocumentDisplayName(document)}'.`));
  return true;
}

async function reconstructDocumentFromBackup(backup) {
  const storedBackup = await readBackupFile(backup);
  const collection = getDocumentCollection(storedBackup.documentType);
  if (!collection?.documentClass) {
    throw new Error(format("scbr.notification.unsupportedRecovery", { documentType: getDocumentTypeLabel(storedBackup.documentType) }, `Recovery is not supported for '${getDocumentTypeLabel(storedBackup.documentType)}'.`));
  }

  const keptId = getReconstructionId(storedBackup, collection);
  const createData = buildReconstructionData(storedBackup, keptId);
  const created = await collection.documentClass.create(createData, { renderSheet: true, keepId: Boolean(keptId) });
  if (!created) return null;
  countFeature(MODULE_ID, "documentReconstruct");

  // Reconstruct has no confirmation dialog, so a version difference is reported here.
  const compatibilityWarning = getCompatibilityWarning(storedBackup);
  if (compatibilityWarning) ui.notifications.warn(compatibilityWarning);

  // With the original id every backup still points to the document and the index stays valid.
  // Only when that id was taken do the backups move to the new document.
  if (created.id !== storedBackup.documentId) {
    const updatedBackups = [];
    for (const entry of getAllBackups()) {
      if (entry.documentType !== storedBackup.documentType || entry.documentId !== storedBackup.documentId) {
        updatedBackups.push(entry);
        continue;
      }

      let record;
      try {
        record = await readBackupFile(entry);
      } catch (error) {
        if (!(error instanceof MissingBackupError)) throw error;
        // The document already exists again: one lost file must not stop moving the other backups to it
        console.warn(`${MODULE_ID} | Backup '${entry.path || entry.id}' has no file and keeps its old document.`, error);
        updatedBackups.push(entry);
        continue;
      }
      const rewritten = await writeBackupFile({
        ...record,
        documentId: created.id,
        documentName: getDocumentDisplayName(created),
        data: {
          ...foundry.utils.deepClone(record.data),
          _id: created.id,
          name: getDocumentDisplayName(created)
        }
      }, entry.path);
      updatedBackups.push(normalizeBackupIndex(rewritten));
    }
    await saveBackupStore(updatedBackups);
  }

  ui.notifications.info(format("scbr.notification.reconstructed", {
    documentName: getDocumentDisplayName(created),
    backupName: formatBackupLabel(storedBackup)
  }, `Reconstructed '${getDocumentDisplayName(created)}' from backup '${formatBackupLabel(storedBackup)}'.`));

  return created;
}

async function removeBackupByEntry(backup) {
  const remaining = getAllBackups().filter((entry) => entry.id !== backup.id);
  await deleteBackupFile(backup.path, { url: backup.url });
  await saveBackupStore(remaining);
  countFeature(MODULE_ID, "backupDelete");
}

function buildDeleteConfirmContent(backup, documentName) {
  return `<p>${foundry.utils.escapeHTML(format("scbr.dialog.deleteConfirm.body", {
    backupName: formatBackupLabel(backup),
    documentName
  }, `Delete backup '${formatBackupLabel(backup)}' from '${documentName}'?`))}</p>`;
}

async function removeBackup(document, backupId) {
  const backup = getBackupById(document, backupId);
  if (!backup) {
    ui.notifications.warn(format("scbr.notification.noBackup", { documentName: getDocumentDisplayName(document) }, `No backup exists for '${getDocumentDisplayName(document)}'.`));
    return;
  }

  const confirmed = await foundry.applications.api.DialogV2.confirm({
    window: {
      title: localize("scbr.dialog.deleteConfirm.title", "Delete Backup")
    },
    content: buildDeleteConfirmContent(backup, getDocumentDisplayName(document)),
    yes: {
      label: localize("scbr.dialog.deleteConfirm.confirm", "Delete")
    },
    no: {
      label: localize("scbr.action.cancel", "Cancel")
    },
    rejectClose: false,
    modal: true
  });
  if (!confirmed) return;

  await removeBackupByEntry(backup);
  ui.notifications.info(format("scbr.notification.backupRemoved", {
    backupName: formatBackupLabel(backup),
    documentName: getDocumentDisplayName(document)
  }, `Backup '${formatBackupLabel(backup)}' removed for '${getDocumentDisplayName(document)}'.`));
}

async function removeBackupEntry(entry) {
  const documentName = entry.document ? getDocumentDisplayName(entry.document) : entry.backup.documentName;
  const confirmed = await foundry.applications.api.DialogV2.confirm({
    window: {
      title: localize("scbr.dialog.deleteConfirm.title", "Delete Backup")
    },
    content: buildDeleteConfirmContent(entry.backup, documentName),
    yes: {
      label: localize("scbr.dialog.deleteConfirm.confirm", "Delete")
    },
    no: {
      label: localize("scbr.action.cancel", "Cancel")
    },
    rejectClose: false,
    modal: true
  });
  if (!confirmed) return;

  await removeBackupByEntry(entry.backup);
  ui.notifications.info(format("scbr.notification.backupRemoved", {
    backupName: formatBackupLabel(entry.backup),
    documentName
  }, `Backup '${formatBackupLabel(entry.backup)}' removed for '${documentName}'.`));
}

/**
 * A backup whose file is gone cannot be restored. Say so and offer to remove the entry from the list.
 * @param {MissingBackupError} error
 */
function buildMissingFileContent(backup, documentName) {
  return `<p>${foundry.utils.escapeHTML(format("scbr.dialog.missingFile.body", {
    backupName: formatBackupLabel(backup),
    documentName
  }, `The file of backup '${formatBackupLabel(backup)}' for '${documentName}' is missing, so it cannot be restored. This happens when a world was copied without its backup folder. Remove the entry from the list?`))}</p>`;
}

async function offerMissingBackupRemoval(error) {
  const backup = error.backup;
  const documentName = backup?.documentName ?? localize("scbr.document.unknown", "Document");
  const confirmed = await foundry.applications.api.DialogV2.confirm({
    window: { title: localize("scbr.dialog.missingFile.title", "Backup File Missing") },
    content: buildMissingFileContent(backup, documentName),
    yes: { label: localize("scbr.dialog.missingFile.confirm", "Remove Entry") },
    no: { label: localize("scbr.action.cancel", "Cancel") },
    rejectClose: false,
    modal: true
  });
  if (!confirmed) return;
  await removeBackupByEntry(backup);
  ui.notifications.info(format("scbr.notification.backupRemoved", {
    backupName: formatBackupLabel(backup),
    documentName
  }, `Backup '${formatBackupLabel(backup)}' removed for '${documentName}'.`));
}

async function runDocumentAction(document, action) {
  try {
    await action(document);
  } catch (error) {
    if (error instanceof MissingBackupError && error.backup?.id) return offerMissingBackupRemoval(error);
    console.error(`${MODULE_ID} |`, error);
    ui.notifications.error(format("scbr.notification.error", { message: error.message ?? String(error) }, `Sephral’s Content Backup & Restore failed: ${error.message ?? String(error)}`));
  }
}

async function runRecoveryAction(action) {
  try {
    await action();
  } catch (error) {
    if (error instanceof MissingBackupError && error.backup?.id) return offerMissingBackupRemoval(error);
    console.error(`${MODULE_ID} |`, error);
    ui.notifications.error(format("scbr.notification.error", { message: error.message ?? String(error) }, `Sephral’s Content Backup & Restore failed: ${error.message ?? String(error)}`));
  }
}

function getEntryPrimaryAction(entry, { recoveryMode=false } = {}) {
  if (entry.document) {
    return {
      action: "restore",
      tooltip: localize("scbr.manager.restore", "Restore Backup"),
      icon: "fas fa-rotate-left"
    };
  }

  if (recoveryMode) {
    return {
      action: "reconstruct",
      tooltip: localize("scbr.manager.reconstruct", "Reconstruct Document"),
      icon: "fas fa-plus"
    };
  }

  return null;
}

function getDocumentPickerOptions(documentType, selectedDocumentId, preferredDocument=null) {
  const collection = getDocumentCollection(documentType);
  const liveDocuments = collection?.contents ?? [];
  const backupEntries = getAllBackups().filter((backup) => backup.documentType === documentType);
  const optionMap = new Map();

  for (const document of liveDocuments) {
    optionMap.set(document.id, {
      id: document.id,
      name: getDocumentDisplayName(document),
      deleted: false
    });
  }

  for (const backup of backupEntries) {
    if (!optionMap.has(backup.documentId)) {
      optionMap.set(backup.documentId, {
        id: backup.documentId,
        name: backup.documentName,
        deleted: true
      });
    }
  }

  if (preferredDocument && getDocumentType(preferredDocument) === documentType && !optionMap.has(preferredDocument.id)) {
    optionMap.set(preferredDocument.id, {
      id: preferredDocument.id,
      name: getDocumentDisplayName(preferredDocument),
      deleted: false
    });
  }

  const sortedOptions = Array.from(optionMap.values()).sort((left, right) => left.name.localeCompare(right.name, getLocaleForModule()));
  const allLabel = format("scbr.filter.document.all", { documentType: getDocumentTypePluralLabel(documentType) }, `All ${getDocumentTypePluralLabel(documentType)}`);

  return [
    `<option value="">${escapeHtml(allLabel)}</option>`,
    ...sortedOptions.map((option) => {
      const selected = option.id === selectedDocumentId ? " selected" : "";
      const suffix = option.deleted ? ` ${localize("scbr.manager.missing", "[deleted]")}` : "";
      return `<option value="${escapeHtml(option.id)}"${selected}>${escapeHtml(`${option.name}${suffix}`)}</option>`;
    })
  ].join("");
}

function buildRecoveryTypeOptions(selectedType) {
  const counts = new Map();
  for (const backup of getAllBackups()) {
    counts.set(backup.documentType, (counts.get(backup.documentType) ?? 0) + 1);
  }

  const visibleConfigs = SUPPORTED_DOCUMENTS.filter((config) => (counts.get(config.documentName) ?? 0) > 0);
  const fallbackConfig = SUPPORTED_DOCUMENTS.find((config) => config.documentName === selectedType) ?? SUPPORTED_DOCUMENTS[0] ?? null;
  const configs = visibleConfigs.length ? visibleConfigs : (fallbackConfig ? [fallbackConfig] : []);

  return configs.map((config) => {
    const count = counts.get(config.documentName) ?? 0;
    const selected = config.documentName === selectedType ? " selected" : "";
    return `<option value="${escapeHtml(config.documentName)}"${selected}>${escapeHtml(`${getDocumentTypeLabel(config.documentName)} (${count})`)}</option>`;
  }).join("");
}

function buildDialogLayout({ eyebrow, title, summary, count, sectionLabel, sectionHint, rowsHtml, toolbarHtml="", showCount=true, showPanelHeader=true }) {
  const countLabel = localize("scbr.manager.countLabel", "Backups");

  return `
    <div class="scbr-shell">
      <section class="scbr-hero">
        <div class="scbr-hero-copy">
          <div class="scbr-eyebrow">${escapeHtml(eyebrow)}</div>
          <div class="scbr-heading-row">
            <h2 class="scbr-heading scbr-dynamic-title">${escapeHtml(title)}</h2>
            ${showCount ? `<div class="scbr-stat-inline">
              <span class="scbr-stat-value scbr-dynamic-count">${escapeHtml(count)}</span>
              <span class="scbr-stat-label">${escapeHtml(countLabel)}</span>
            </div>` : ""}
          </div>
          <p class="scbr-summary">${escapeHtml(summary)}</p>
        </div>
      </section>
      <section class="scbr-panel">
        ${showPanelHeader ? `<div class="scbr-panel-header">
          <div class="scbr-panel-heading">
            <label class="scbr-panel-title scbr-dynamic-section-label">${escapeHtml(sectionLabel)}</label>
            <span class="scbr-panel-hint">${escapeHtml(sectionHint)}</span>
          </div>
          ${toolbarHtml}
        </div>` : ""}
        ${rowsHtml}
      </section>
    </div>
  `;
}

function getLanguageSettingChoices() {
  return Object.fromEntries([
    ["default", localize("scbr.settings.language.default", "Follow Foundry")],
    ...SUPPORTED_UI_LANGUAGES.map((language) => {
      const fallback = language === "de" ? "Deutsch" : language === "en" ? "English" : language;
      return [
        language,
        localize(`scbr.settings.language.${language}`, fallback)
      ];
    })
  ]);
}

function getThemeSettingChoices() {
  return {
    signature: localize("scbr.settings.theme.signature", "Signature"),
    foundry: localize("scbr.settings.theme.foundry", "Foundry Default")
  };
}

function getFilteredEntries(entries, { documentType, documentId }) {
  return entries.filter((entry) => {
    if (entry.backup.documentType !== documentType) return false;
    if (documentId && entry.backup.documentId !== documentId) return false;
    return true;
  });
}

function getSelectedDocument(documentType, documentId) {
  if (!documentId) return null;
  return getDocumentCollection(documentType)?.get(documentId) ?? null;
}

function getSelectedDocumentName(documentType, documentId, entries) {
  const document = getSelectedDocument(documentType, documentId);
  if (document) return getDocumentDisplayName(document);
  const entry = entries.find((currentEntry) => currentEntry.backup.documentType === documentType && currentEntry.backup.documentId === documentId);
  return entry?.backup.documentName ?? getDocumentTypeLabel(documentType);
}

function getUnifiedDialogState({ documentType, documentId, entries }) {
  const typeLabel = getDocumentTypeLabel(documentType);
  const filteredEntries = getFilteredEntries(entries, { documentType, documentId });
  const selectedDocument = getSelectedDocument(documentType, documentId);
  const selectedDocumentName = documentId ? getSelectedDocumentName(documentType, documentId, entries) : typeLabel;

  let title = selectedDocumentName;
  let summary = localize("scbr.manager.hint", "Choose a backup to restore it or delete it.");
  let sectionLabel = localize("scbr.manager.selectionLabel", "Saved backups");

  if (selectedDocument) {
    const summaryData = getDocumentBackupSummary(selectedDocument);
    summary = summaryData
      ? format("scbr.dialog.summary.latest", { latest: formatBackupLabel(summaryData.latest) }, `Latest backup: ${formatBackupLabel(summaryData.latest)}.`)
      : localize("scbr.dialog.summary.noneShort", "Create the first backup for this document.");
  } else if (documentId) {
    summary = format("scbr.recovery.list.hintDocument", { documentName: selectedDocumentName }, `Deleted document backups for ${selectedDocumentName}.`);
  } else {
    summary = format("scbr.recovery.list.hintType", { documentType: getDocumentTypePluralLabel(documentType) }, `All backups for ${getDocumentTypePluralLabel(documentType)}.`);
    title = typeLabel;
    sectionLabel = format("scbr.recovery.list.label", { documentType: typeLabel }, `${typeLabel} backups`);
  }

  return {
    typeLabel,
    filteredEntries,
    selectedDocument,
    selectedDocumentName,
    title,
    summary,
    sectionLabel
  };
}

function buildBackupRows(entries, { includeDocumentDetails=false, recoveryMode=false } = {}) {
  if (!entries.length) {
    return `
      <div class="scbr-empty-state">
        <div class="scbr-empty-icon"><i class="fas fa-box-open"></i></div>
        <div class="scbr-empty-title">${escapeHtml(localize("scbr.manager.emptyTitle", "No backups yet"))}</div>
        <p class="scbr-empty-copy">${escapeHtml(localize("scbr.manager.empty", "No document backups are available yet."))}</p>
      </div>
    `;
  }

  const deleteTooltip = foundry.utils.escapeHTML(localize("scbr.action.remove", "Delete Backup"));

  return `
    <div class="scbr-backup-list is-aligned">
      ${entries.map((entry) => {
        const primaryAction = getEntryPrimaryAction(entry, { recoveryMode });
        const parts = getBackupDisplayParts(entry.backup);
        const typeLabel = getDocumentTypeLabel(entry.backup.documentType);
        const documentLabel = entry.backup.documentName;
        const stateLabel = entry.document
          ? localize("scbr.manager.available", "Available")
          : localize("scbr.manager.missing", "[deleted]");
        const stateClass = entry.document ? "is-available" : "is-missing";
        const environmentLabel = formatEnvironmentLabel(entry.backup, { build: true });
        const environmentTitle = environmentLabel
          ? ` title="${escapeHtml(format("scbr.backup.madeWith", { environment: environmentLabel }, `Made with ${environmentLabel}`))}"`
          : "";
        const primaryButton = primaryAction
          ? `<button type="button" class="scbr-inline-action is-primary" data-backup-action="${foundry.utils.escapeHTML(primaryAction.action)}" data-document-id="${foundry.utils.escapeHTML(entry.backup.documentId ?? "")}" data-document-type="${foundry.utils.escapeHTML(entry.backup.documentType ?? "")}" data-backup-id="${foundry.utils.escapeHTML(entry.backup.id)}" aria-label="${foundry.utils.escapeHTML(primaryAction.tooltip)}" title="${foundry.utils.escapeHTML(primaryAction.tooltip)}"><i class="${primaryAction.icon}"></i></button>`
          : "";

        return `
          <div class="scbr-backup-row ${stateClass}" data-document-type="${escapeHtml(entry.backup.documentType ?? "")}" data-document-id="${escapeHtml(entry.backup.documentId ?? "")}">
            <div class="scbr-backup-main"${environmentTitle}>
              <div class="scbr-backup-line">
                <span class="scbr-backup-title">${escapeHtml(parts.name)}</span>
                <span class="scbr-pill is-type">${escapeHtml(typeLabel)}</span>
                ${includeDocumentDetails ? `<span class="scbr-backup-doc">${escapeHtml(documentLabel)}</span>` : ""}
                <span class="scbr-backup-time">${escapeHtml(parts.timestamp)}</span>
                <span class="scbr-pill ${stateClass}">${escapeHtml(stateLabel)}</span>
              </div>
            </div>
            <div class="scbr-actions">
              ${primaryButton}
              <button type="button" class="scbr-inline-action" data-backup-action="delete" data-document-id="${foundry.utils.escapeHTML(entry.backup.documentId ?? "")}" data-document-type="${foundry.utils.escapeHTML(entry.backup.documentType ?? "")}" data-backup-id="${foundry.utils.escapeHTML(entry.backup.id)}" aria-label="${deleteTooltip}" title="${deleteTooltip}">
                <i class="fas fa-trash"></i>
              </button>
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

function attachInlineBackupActions(dialog, onAction) {
  dialog.element.querySelectorAll(".scbr-inline-action").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      const actionButton = event.currentTarget;
      onAction({
        action: actionButton.dataset.backupAction,
        documentId: actionButton.dataset.documentId,
        documentType: actionButton.dataset.documentType,
        backupId: actionButton.dataset.backupId
      });
    });
  });
}

function updateUnifiedDialogFilter(dialog, state, entries) {
  const derived = getUnifiedDialogState({
    documentType: state.documentType,
    documentId: state.documentId,
    entries
  });
  const visibleRows = Array.from(dialog.element.querySelectorAll(".scbr-backup-row"));
  let visibleCount = 0;

  for (const row of visibleRows) {
    const matches = row.dataset.documentType === state.documentType && (!state.documentId || row.dataset.documentId === state.documentId);
    row.hidden = !matches;
    if (matches) visibleCount += 1;
  }

  // Without any backup the general empty state already says so
  const emptyState = dialog.element.querySelector(".scbr-filter-empty");
  if (emptyState) emptyState.hidden = (visibleCount > 0) || !visibleRows.length;
  const emptyCopy = dialog.element.querySelector(".scbr-filter-empty .scbr-empty-copy");
  if (emptyCopy) {
    emptyCopy.textContent = state.documentId
      ? format("scbr.recovery.list.emptyDocument", { documentName: derived.selectedDocumentName }, `No backups exist for ${derived.selectedDocumentName}.`)
      : format("scbr.recovery.list.empty", { documentType: getDocumentTypePluralLabel(state.documentType) }, `No backups exist for ${getDocumentTypePluralLabel(state.documentType)}.`);
  }

  const heading = dialog.element.querySelector(".scbr-dynamic-title");
  if (heading) heading.textContent = derived.title;

  const sectionLabel = dialog.element.querySelector(".scbr-dynamic-section-label");
  if (sectionLabel) {
    sectionLabel.textContent = derived.sectionLabel;
  }

  const summary = dialog.element.querySelector(".scbr-summary");
  if (summary) summary.textContent = derived.summary;

  const countLabel = dialog.element.querySelector(".scbr-dynamic-count");
  if (countLabel) countLabel.textContent = String(visibleCount);

  const windowTitle = dialog.element.querySelector(".window-title");
  if (windowTitle) {
    windowTitle.textContent = state.documentId
      ? `${localize("scbr.dialog.title", "Sephral’s Content Backup & Restore")} - ${derived.title}`
      : `${localize("scbr.dialog.title", "Sephral’s Content Backup & Restore")} - ${derived.typeLabel}`;
  }

  const documentSelect = dialog.element.querySelector(".scbr-document-select");
  if (documentSelect) {
    documentSelect.innerHTML = getDocumentPickerOptions(state.documentType, state.documentId, state.contextDocument ?? null);
    documentSelect.value = state.documentId ?? "";
  }

  const backupButton = Array.from(dialog.element.querySelectorAll(".form-footer button")).find((button) => button.textContent?.includes(localize("scbr.action.backup", "Create Backup")));
  if (backupButton) {
    backupButton.disabled = !derived.selectedDocument;
  }
}

async function waitForBackupDialog({ title, content, buttons, dialogClass="scbr-dialog", width=1080, height=null, autoHeight=false, onRender=null }) {
  ensureStylesLoaded();
  let inlineResult = null;

  return foundry.applications.api.DialogV2.wait({
    window: {
      title,
      positioned: true
    },
    content,
    buttons,
    modal: true,
    rejectClose: false,
    close: () => inlineResult,
    render: (_event, dialog) => {
      const resolvedHeight = height ?? Math.min(window.innerHeight - 48, 860);
      dialog.element.classList.add(...String(dialogClass).split(/\s+/).filter(Boolean));
      applyDialogTheme(dialog.element);
      dialog.element.style.setProperty("width", `${width}px`, "important");
      dialog.element.style.setProperty("max-width", "calc(100vw - 32px)", "important");
      dialog.element.style.setProperty("max-height", "calc(100vh - 32px)", "important");
      if (autoHeight) {
        dialog.element.style.removeProperty("height");
        if (typeof dialog.setPosition === "function") {
          dialog.setPosition({ width });
        }
      } else {
        dialog.element.style.setProperty("height", `${resolvedHeight}px`, "important");
        if (typeof dialog.setPosition === "function") {
          dialog.setPosition({ width, height: resolvedHeight });
        }
      }
      if (typeof onRender === "function") {
        onRender(dialog);
      }
      attachInlineBackupActions(dialog, (result) => {
        inlineResult = result;
        dialog.close();
      });
    }
  });
}

function buildUnifiedToolbar(state) {
  return `
    <div class="scbr-toolbar is-wide">
      <label class="scbr-filter-label" for="scbr-type-select">${escapeHtml(localize("scbr.recovery.type.label", "Document type"))}</label>
      <select id="scbr-type-select" class="scbr-select scbr-type-select" name="documentType">${buildRecoveryTypeOptions(state.documentType)}</select>
      <label class="scbr-filter-label" for="scbr-document-select">${escapeHtml(localize("scbr.filter.document.label", "Document"))}</label>
      <select id="scbr-document-select" class="scbr-select scbr-document-select" name="documentId">${getDocumentPickerOptions(state.documentType, state.documentId, state.contextDocument ?? null)}</select>
    </div>
  `;
}

async function openBackupToolDialog({ document=null } = {}) {
  markUsed(MODULE_ID);
  await ensureModuleTranslationsLoaded();
  const initialType = document ? getDocumentType(document) : await promptForRecoveryType();
  const state = {
    documentType: initialType,
    documentId: document?.id ?? "",
    contextDocument: document ?? null
  };

  while (true) {
    const entries = getManagerEntries();
    const derived = getUnifiedDialogState({
      documentType: state.documentType,
      documentId: state.documentId,
      entries
    });
    const content = buildDialogLayout({
      eyebrow: localize("scbr.dialog.title", "Sephral’s Content Backup & Restore"),
      title: derived.title,
      summary: derived.summary,
      count: derived.filteredEntries.length,
      sectionLabel: derived.sectionLabel,
      sectionHint: localize("scbr.manager.sortHint", "Newest first, actions on the right."),
      toolbarHtml: buildUnifiedToolbar(state),
      rowsHtml: `
        ${buildBackupRows(entries, { includeDocumentDetails: true, recoveryMode: true })}
        <div class="scbr-empty-state scbr-filter-empty"${(!entries.length || derived.filteredEntries.length) ? " hidden" : ""}>
          <div class="scbr-empty-icon"><i class="fas fa-box-open"></i></div>
          <div class="scbr-empty-title">${escapeHtml(localize("scbr.manager.emptyTitle", "No backups yet"))}</div>
          <p class="scbr-empty-copy">${escapeHtml(state.documentId
            ? format("scbr.recovery.list.emptyDocument", { documentName: derived.selectedDocumentName }, `No backups exist for ${derived.selectedDocumentName}.`)
            : format("scbr.recovery.list.empty", { documentType: getDocumentTypePluralLabel(state.documentType) }, `No backups exist for ${getDocumentTypePluralLabel(state.documentType)}.`))}</p>
        </div>
      `
    });

    const result = await waitForBackupDialog({
      title: `${localize("scbr.dialog.title", "Sephral’s Content Backup & Restore")} - ${derived.title}`,
      content,
      dialogClass: "scbr-dialog scbr-document-dialog",
      width: 1180,
      height: 820,
      onRender: (dialog) => {
        addSettingsGear(dialog);
        renderTip(dialog.element.querySelector(".window-content"), MODULE_ID, { app: dialog });
        const typeSelect = dialog.element.querySelector(".scbr-type-select");
        const documentSelect = dialog.element.querySelector(".scbr-document-select");

        typeSelect?.addEventListener("change", (event) => {
          state.documentType = event.currentTarget.value;
          state.documentId = "";
          updateUnifiedDialogFilter(dialog, state, entries);
        });

        documentSelect?.addEventListener("change", (event) => {
          state.documentId = event.currentTarget.value;
          updateUnifiedDialogFilter(dialog, state, entries);
        });

        updateUnifiedDialogFilter(dialog, state, entries);
      },
      buttons: [
        {
          action: "backup",
          label: localize("scbr.action.backup", "Create Backup"),
          default: !!derived.selectedDocument
        },
        {
          action: "encounters",
          label: localize("scbr.encounter.action.open", "Encounter states")
        },
        {
          action: "trash",
          label: trashButtonLabel()
        },
        {
          action: "cancel",
          label: localize("scbr.action.cancel", "Cancel")
        }
      ]
    });

    const selectedDocument = getSelectedDocument(state.documentType, state.documentId);
    if (result === "encounters") {
      await encounterUi.openEncounterManager();
      continue;
    }
    if (result === "trash") {
      await trashUi.openTrashManager();
      continue;
    }
    if (result === "backup") {
      if (!selectedDocument) {
        ui.notifications.warn(localize("scbr.notification.selectDocument", "Select a live document before creating a backup."));
        continue;
      }
      await runDocumentAction(selectedDocument, createBackup);
      continue;
    }

    if (result?.action === "restore" && result.backupId) {
      const entry = entries.find((currentEntry) => currentEntry.backup.id === result.backupId);
      if (entry?.document) {
        await runDocumentAction(entry.document, (currentDocument) => restoreBackup(currentDocument, result.backupId));
      }
      continue;
    }

    if (result?.action === "reconstruct" && result.backupId) {
      const entry = entries.find((currentEntry) => currentEntry.backup.id === result.backupId);
      if (entry) {
        await runRecoveryAction(() => reconstructDocumentFromBackup(entry.backup));
      }
      continue;
    }

    if (result?.action === "delete" && result.backupId) {
      await runRecoveryAction(async () => {
        const entry = entries.find((currentEntry) => currentEntry.backup.id === result.backupId);
        if (entry) await removeBackupEntry(entry);
      });
      continue;
    }

    return;
  }
}

// "Trash (3)": the number of deleted documents waiting
function trashButtonLabel() {
  const count = trashService.readIndex().length;
  const label = localize("scbr.trash.action.open", "Trash");
  return count ? `${label} (${count})` : label;
}

function getManagerEntries() {
  return getAllBackups().map((backup) => createEntryFromBackup(backup));
}

async function promptForRecoveryType() {
  return getAllBackups()[0]?.documentType ?? SUPPORTED_DOCUMENTS[0]?.documentName ?? "Scene";
}

// The "Did you know?" tips of the backup window (all GM only: players have no backup window)
const SCBR_TIPS = [
  { key: "trashRestore", text: "scbr.Tips.trash", player: false, highlight: "button[data-action='trash']" },
  { key: "encounterRestore", text: "scbr.Tips.encounters", player: false, highlight: "button[data-action='encounters']" },
  { key: "backupCreate", text: "scbr.Tips.context", player: false },
  { key: "safetyBackup", text: "scbr.Tips.safety", player: false, available: () => isSafetyBackupEnabled() },
  { key: "trashRestoreBatch", text: "scbr.Tips.trashBatch", player: false }
];

class BackupToolMenu extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: `${MODULE_ID}-tool-menu`,
    tag: "div",
    position: {
      width: 1,
      height: 1
    },
    window: {
      frame: false,
      positioned: false,
      minimizable: false
    }
  };

  async _renderHTML() {
    return document.createElement("div");
  }

  _replaceHTML(_result, _content) {}

  // The dialog is modal and stays open until the GM closes it, so the settings button does not wait for it.
  async render() {
    openBackupToolDialog().catch((error) => console.error(`${MODULE_ID} |`, error));
    return this;
  }
}

function createContextOption(documentName) {
  const label = localize("scbr.context.label", "Sephral’s Content Backup & Restore");
  const open = (target) => {
    const documentId = getDocumentIdFromContext(target);
    const document = getDocumentCollection(documentName)?.get(documentId);
    if (!document) {
      ui.notifications.error(localize("scbr.notification.documentMissing", "The selected document could not be found."));
      return;
    }

    openBackupToolDialog({ document });
  };
  // v13 keys (name, condition, callback) and v14 keys (label, visible, onClick) together: v13 works, v14 logs nothing.
  return {
    name: label,
    label,
    icon: '<i class="fas fa-box-archive"></i>',
    condition: () => game.user.isGM,
    visible: () => game.user.isGM,
    callback: (target) => open(target),
    onClick: (_event, target) => open(target)
  };
}

function assertApiAccess() {
  if (!game.user?.isGM) {
    throw new Error(localize("scbr.api.gmOnly", "Only a GM can use the Sephral’s Content Backup & Restore API."));
  }
}

function resolveApiDocument(document) {
  // Backups point to world documents. Embedded, compendium and synthetic token documents are a different instance.
  const worldDocument = getDocumentCollection(getDocumentType(document))?.get(document?.id) ?? null;
  if (!worldDocument || worldDocument !== document) {
    throw new Error(localize("scbr.api.unsupportedDocument", "Backups only work for scenes, actors, items, journal entries, roll tables, cards, playlists, macros and combats of this world."));
  }
  return worldDocument;
}

function getBackupNotFoundError(backupId) {
  return new Error(format("scbr.api.backupNotFound", { backupId }, `No backup with the id '${backupId}' was found.`));
}

// Self-test: the document collections, the storage folder, the backup index and its files, and the storage lock.
// Meant to be run after every Foundry update; the GM also gets a notice once when a newer Foundry is installed.
async function checkIntegrations() {
  const problems = [];
  let checks = 0;
  const check = (ok, key, data, fallback) => {
    checks++;
    if (!ok) problems.push(format(`scbr.selfTest.${key}`, data, fallback));
  };

  const missingTypes = SUPPORTED_DOCUMENTS.filter((config) => !config.getCollection()).map((config) => config.documentName);
  check(!missingTypes.length, "collections", { types: missingTypes.join(", ") }, "These document types are missing: {types}.");

  if (!isUsingTheForge()) {
    let storage = true;
    try {
      await ensureStorageDirectoryExists("");
    } catch (error) {
      storage = false;
      console.warn(`${MODULE_ID} | Self-test could not create the storage folder`, error);
    }
    check(storage, "storage", { folder: getWorldStorageRoot() }, "The storage folder {folder} could not be created.");
  }

  let indexed = null;
  try {
    indexed = getAllBackups();
  } catch (error) {
    console.warn(`${MODULE_ID} | Self-test could not read the backup index`, error);
  }
  check(Array.isArray(indexed), "index", {}, "The list of backups could not be read.");

  if (indexed?.length) {
    const found = new Set((await collectBackupsFromTypeFiles(indexed)).map((backup) => backup.id));
    const missing = indexed.filter((backup) => !found.has(backup.id)).length;
    check(!missing, "files", { count: missing }, "{count} backups are listed but missing from the backup files.");
  }

  // Encounter snapshots: the list is readable and the newest file is there
  let encounters = null;
  try {
    encounters = encounterService.listSnapshots();
  } catch (error) {
    console.warn(`${MODULE_ID} | Self-test could not read the encounter list`, error);
  }
  check(Array.isArray(encounters), "encounterIndex", {}, "The list of encounter states could not be read.");
  if (encounters?.length) {
    let readable = true;
    try {
      await encounterService.loadSnapshot(encounters[0]);
    } catch (error) {
      readable = false;
      console.warn(`${MODULE_ID} | Self-test could not read the newest encounter state`, error);
    }
    check(readable, "encounterFile", {}, "The newest encounter state is listed but its file could not be read.");
  }

  // Trash bin: the list is readable and the newest file is there
  let trashed = null;
  try {
    trashed = trashService.readIndex();
  } catch (error) {
    console.warn(`${MODULE_ID} | Self-test could not read the trash list`, error);
  }
  check(Array.isArray(trashed), "trashIndex", {}, "The list of the trash bin could not be read.");
  if (trashed?.length) {
    let readable = true;
    try {
      await trashService.load(trashed[0]);
    } catch (error) {
      readable = false;
      console.warn(`${MODULE_ID} | Self-test could not read the newest trash file`, error);
    }
    check(readable, "trashFile", {}, "The newest trashed document is listed but its file could not be read.");
  }

  let lock = true;
  try {
    await releaseBackupStoreLock(await acquireBackupStoreLock({ timeoutMs: 3000 }));
  } catch (error) {
    lock = false;
    console.warn(`${MODULE_ID} | Self-test could not take the storage lock`, error);
  }
  check(lock, "lock", {}, "The storage lock could not be taken. Another GM may be saving right now.");
  return { problems, checks, backups: indexed?.length ?? 0 };
}

// Content Backup & Restore's part of the debug file of Sephral's modules: where the backups are stored, the index in
// numbers, backups left over in the old module id and the storage lock. No backup names or document data.
function describeDebugState() {
  const details = {
    storage: { source: getStorageSource(), root: getWorldStorageRoot(), forge: isUsingTheForge() },
    index: null,
    legacy: {},
    lock: null
  };
  try {
    const store = getBackupStore();
    const byType = {};
    let withoutDocument = 0;
    for (const backup of store.backups) {
      const type = backup.documentType ?? "unknown";
      byType[type] = (byType[type] ?? 0) + 1;
      if (!resolveDocumentForBackup(backup)) withoutDocument++;
    }
    const latest = store.backups.map((backup) => backup.createdAt).filter(Boolean).sort().at(-1) ?? null;
    details.index = { version: store.version, backups: store.backups.length, byType, withoutDocument, latest };
  } catch (error) {
    details.index = { error: String(error?.message ?? error) };
  }
  for (const legacyModuleId of LEGACY_MODULE_IDS) {
    try {
      details.legacy[legacyModuleId] = getStoredBackupSetting(legacyModuleId)?.backups?.length ?? 0;
    } catch (error) {
      details.legacy[legacyModuleId] = String(error?.message ?? error);
    }
  }
  try {
    details.encounters = encounterService.describeState();
  } catch (error) {
    details.encounters = { error: String(error?.message ?? error) };
  }
  try {
    details.trash = trashService.describeState();
  } catch (error) {
    details.trash = { error: String(error?.message ?? error) };
  }
  try {
    const lock = game.settings.get(MODULE_ID, STORE_LOCK_SETTING);
    details.lock = { owner: lock?.owner ?? null, held: Boolean(lock?.token) && (lock?.expiresAt ?? 0) > Date.now(), acquiredAt: lock?.acquiredAt ?? null, expiresAt: lock?.expiresAt ?? 0 };
  } catch (error) {
    details.lock = { error: String(error?.message ?? error) };
  }
  return { details };
}

function buildSelfTestCard({ summary, versions, problems }) {
  let content = `<h3>${escapeHtml(localize("scbr.selfTest.title", "Content Backup & Restore self test"))}</h3><p>${escapeHtml(summary)}</p><p><small>${escapeHtml(versions)}</small></p>`;
  if (problems.length) content += `<ul>${problems.map((problem) => `<li>${escapeHtml(problem)}</li>`).join("")}</ul>`;
  return content;
}

// Runs the self-test and reports the result as a notification and a whispered chat message.
async function runSelfTest({ report=true } = {}) {
  await ensureModuleTranslationsLoaded();
  const { problems, checks, backups } = await checkIntegrations();
  const versions = format("scbr.selfTest.version", { current: game.version, tested: TESTED_VERSIONS.core }, "Foundry {current} (verified {tested})");
  const summary = problems.length
    ? format("scbr.selfTest.problems", { problems: problems.length, checks }, "Self test: {problems} of {checks} checks failed. See the chat message.")
    : format("scbr.selfTest.passed", { checks, backups }, "Self test passed: {checks} checks, {backups} backups.");

  if (problems.length) ui.notifications.warn(summary, { permanent: true });
  else ui.notifications.info(summary);

  if (report) {
    const content = buildSelfTestCard({ summary, versions, problems });
    await ChatMessage.implementation.create({ content, whisper: [game.user.id], speaker: { alias: game.modules.get(MODULE_ID)?.title } });
  }
  return { problems, checks };
}

// Tells the GM once when Foundry is newer than the version the module was verified against.
function noticeNewVersions() {
  if (!game.user?.isGM || !foundry.utils.isNewerVersion(game.version, TESTED_VERSIONS.core)) return;
  const signature = `core ${game.version}`;
  if (game.settings.get(MODULE_ID, ACKNOWLEDGED_VERSIONS_SETTING) === signature) return;
  game.settings.set(MODULE_ID, ACKNOWLEDGED_VERSIONS_SETTING, signature);
  ui.notifications.info(format("scbr.selfTest.newVersions", { versions: signature }, "Content Backup & Restore was verified with an older Foundry than {versions}. Run the self test in the module settings to check that everything still works."), { permanent: true });
}

// The menu button which runs the self-test. Foundry only accepts application classes as menus.
class SelfTestMenu extends foundry.applications.api.ApplicationV2 {
  async render() {
    if (game.user.isGM) await runSelfTest();
    return this;
  }
}

// Opens Foundry's settings on the tab of this module.
async function openModuleSettings() {
  const sheet = game.settings.sheet;
  await sheet.render({ force: true });
  try {
    sheet.changeTab(MODULE_ID, "categories");
  } catch (error) {
    console.warn(`${MODULE_ID} | The settings have no tab for this module`, error);
  }
  sheet.bringToFront?.();
}

// A gear in the title bar of the backup window. The window is modal, so it closes before the settings open.
function addSettingsGear(dialog) {
  const header = dialog.element?.querySelector(".window-header");
  if (!header || header.querySelector(".scbr-settings")) return;
  const label = localize("scbr.dialog.settings", "Settings");
  const gear = document.createElement("button");
  gear.type = "button";
  gear.className = "header-control icon fa-solid fa-gear scbr-settings";
  gear.dataset.tooltip = label;
  gear.setAttribute("aria-label", label);
  gear.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await dialog.close();
    await openModuleSettings();
  });
  const anchor = header.querySelector("[data-action=toggleControls]") ?? header.querySelector("[data-action=close]");
  if (anchor) anchor.before(gear);
  else header.append(gear);
}

// Counts a feature of the services and tells the tips that it has been used
function countAndTip(key) {
  countFeature(MODULE_ID, key);
  tipUsed(MODULE_ID, key);
}

// Snapshots of a fight: the service reads and applies, the ui owns the buttons and the list. Both reuse the storage,
// the lock and the dialog helpers above.
const encounterService = createEncounterService({
  MODULE_ID,
  INDEX_SETTING: ENCOUNTER_INDEX_SETTING,
  AUTO_SETTING: ENCOUNTER_AUTO_SETTING,
  KEEP_SETTING: ENCOUNTER_KEEP_SETTING,
  MUSIC_SETTING: ENCOUNTER_MUSIC_SETTING,
  localize,
  format,
  escapeHtml,
  isAbsoluteUrl,
  isSafetyBackupEnabled,
  getTimestampString,
  getWorldEnvironment,
  getCompatibilityWarning,
  withLock: (fn) => withBackupStoreLock(fn),
  upload: (file, path, root) => uploadStorageFile(file, path, root),
  iterate: (path, options) => iterateStorageFiles(path, options),
  ensureDirectory: (path) => ensureStorageDirectoryExists(path),
  worldRoot: () => getWorldStorageRoot(),
  count: countAndTip
});
const encounterUi = createEncounterUi({
  MODULE_ID,
  localize,
  format,
  escapeHtml,
  getTimestampString,
  buildDialogLayout,
  waitForBackupDialog,
  addSettingsGear,
  ensureTranslations: ensureModuleTranslationsLoaded,
  count: countAndTip
}, encounterService);

// The trash bin: the service catches and stores, the ui owns the list and the directory button.
const trashService = createTrashService({
  MODULE_ID,
  INDEX_SETTING: TRASH_INDEX_SETTING,
  ENABLED_SETTING: TRASH_ENABLED_SETTING,
  DAYS_SETTING: TRASH_DAYS_SETTING,
  EMBEDDED_SETTING: TRASH_EMBEDDED_SETTING,
  NOTICE_SETTING: TRASH_NOTICE_SETTING,
  localize,
  format,
  isAbsoluteUrl,
  sleep,
  getDocumentCollection,
  getDocumentTypeLabel,
  withLock: (fn) => withBackupStoreLock(fn),
  upload: (file, path, root) => uploadStorageFile(file, path, root),
  iterate: (path, options) => iterateStorageFiles(path, options),
  ensureDirectory: (path) => ensureStorageDirectoryExists(path),
  worldRoot: () => getWorldStorageRoot(),
  onChange: () => trashUi.refreshDirectories(),
  count: countAndTip
});
const trashUi = createTrashUi({
  MODULE_ID,
  localize,
  format,
  escapeHtml,
  getTimestampString,
  getLocale: () => getLocaleForModule(),
  getDocumentTypeLabel,
  buildDialogLayout,
  waitForBackupDialog,
  addSettingsGear,
  ensureTranslations: ensureModuleTranslationsLoaded
}, trashService);

// What the sample windows need from this file: the content builders of the dialogs and the helpers they use.
function sampleHelpers() {
  return {
    localize, format, escapeHtml, formatBackupLabel, getWorldEnvironment, getDocumentTypeLabel, getDocumentTypePluralLabel,
    applyDialogTheme, buildDialogLayout, buildBackupRows, buildCreateContent, buildRestoreConfirmContent,
    buildDeleteConfirmContent, buildMissingFileContent, buildSelfTestCard,
    ensureTranslations: async () => {
      await ensureModuleTranslationsLoaded();
      ensureStylesLoaded();
    },
    encounterUi, encounterService, trashUi
  };
}

function createApi() {
  // Same actions as the dialog, without prompts, for macros and world scripts. Errors are thrown, not shown.
  return {
    async createBackup(document, name) {
      assertApiAccess();
      resolveApiDocument(document);
      const storedBackup = await storeBackup(document, name == null ? undefined : String(name));
      countFeature(MODULE_ID, "apiCall");
      countFeature(MODULE_ID, "backupCreate");
      return normalizeBackupIndex(storedBackup);
    },
    listBackups(document) {
      assertApiAccess();
      return document == null ? getAllBackups() : getBackups(resolveApiDocument(document));
    },
    async restoreBackup(document, backupId, { confirm=true } = {}) {
      assertApiAccess();
      resolveApiDocument(document);
      if (!getBackupById(document, backupId)) throw getBackupNotFoundError(backupId);
      countFeature(MODULE_ID, "apiCall");
      return restoreBackup(document, backupId, { confirm });
    },
    async reconstruct(backupId) {
      assertApiAccess();
      const backup = getAllBackups().find((entry) => entry.id === backupId);
      if (!backup) throw getBackupNotFoundError(backupId);
      // A live document would lose its backups to the copy, so that case stays a restore.
      const existing = resolveDocumentForBackup(backup);
      if (existing) {
        throw new Error(format("scbr.api.documentExists", { documentName: getDocumentDisplayName(existing) }, `'${getDocumentDisplayName(existing)}' still exists. Restore the backup instead.`));
      }
      countFeature(MODULE_ID, "apiCall");
      return reconstructDocumentFromBackup(backup);
    },
    // Encounter snapshots: the state of a fight (hit points and resources, effects, tokens, doors, lights, music)
    async saveEncounterState(combat=null, { name } = {}) {
      assertApiAccess();
      const meta = await encounterService.saveCurrent(combat ?? game.combats?.viewed ?? game.combat ?? null, { kind: "manual", name: name == null ? null : String(name) });
      countFeature(MODULE_ID, "apiCall");
      countFeature(MODULE_ID, "encounterSave");
      return meta;
    },
    listEncounterStates() {
      assertApiAccess();
      return encounterService.listSnapshots();
    },
    // Resets the scene, the combat and the characters of the snapshot. Without a snapshot id: the newest one of the viewed combat.
    async restoreEncounterState(snapshotId=null, { confirm=true, removeAddedTokens=false } = {}) {
      assertApiAccess();
      const id = snapshotId ?? encounterService.latestForCombat((game.combats?.viewed ?? game.combat)?.id)?.id;
      if (!id) throw new Error(localize("scbr.encounter.notice.none", "There is no saved state for this combat yet."));
      countFeature(MODULE_ID, "apiCall");
      return encounterService.restoreSnapshot(id, { confirm, removeAddedTokens });
    },
    async deleteEncounterState(snapshotId) {
      assertApiAccess();
      countFeature(MODULE_ID, "apiCall");
      const deleted = await encounterService.deleteSnapshot(snapshotId);
      if (deleted) countFeature(MODULE_ID, "encounterDelete");
      return deleted;
    },
    // Trash bin: world documents that were deleted wait here for a restore (default 7 days)
    trash: {
      // The entries, newest first, with `daysLeft`. Nothing but data about them, the files stay where they are.
      list() {
        assertApiAccess();
        return trashService.list();
      },
      // Brings one entry back with its folder and embedded documents. Throws when the entry or the parent of an embedded one is gone.
      async restore(id) {
        assertApiAccess();
        countFeature(MODULE_ID, "apiCall");
        const result = await trashService.restore(id);
        if (result.ok) return result.document;
        throw new Error(result.reason === "parent"
          ? format("scbr.trash.api.parentGone", { name: result.entry?.name ?? "" }, `The parent of '${result.entry?.name}' no longer exists.`)
          : format("scbr.trash.api.notFound", { id }, `No trash entry with the id '${id}' was found.`));
      },
      // Everything one deletion took with it (a folder and its contents). Returns `{ restored: Document[], failed: {id, name, reason}[] }`.
      async restoreBatch(batchId) {
        assertApiAccess();
        countFeature(MODULE_ID, "apiCall");
        const outcome = await trashService.restoreBatch(batchId);
        return { restored: outcome.restored.map((result) => result.document), failed: outcome.failed };
      },
      // Removes every entry for good. Returns how many there were.
      async empty() {
        assertApiAccess();
        countFeature(MODULE_ID, "apiCall");
        return trashService.empty();
      },
      // Removes the entries older than the days to keep (also done at every start). Returns how many.
      async prune() {
        assertApiAccess();
        return trashService.prune();
      }
    },
    async runSelfTest(options) {
      assertApiAccess();
      return runSelfTest(options);
    },
    // The windows, questions and chat cards filled with made-up backups, nothing saved (translators, testing; see samples.mjs)
    samples: () => sampleWindows(sampleHelpers()),
    // One file for all of Sephral's modules, without a message id about their latest picture
    async saveDebugFile(messageId) {
      assertApiAccess();
      return saveSharedDebugFile(messageId ?? null, { moduleId: MODULE_ID });
    }
  };
}

Hooks.once("init", () => {
  console.log(`${MODULE_ID} | Initializing`);

  registerHubModule({ moduleId: MODULE_ID, tested: TESTED_VERSIONS });
  registerTools(MODULE_ID, { tools: [{ id: "backups", title: () => localize("scbr.menu.title", "Backups"), icon: "fa-solid fa-box-archive", category: "tech", order: 15, visible: () => game.user.isGM, open: () => openBackupToolDialog() }] });
  registerTips(MODULE_ID, SCBR_TIPS);

  for (const legacyModuleId of LEGACY_MODULE_IDS) {
    game.settings.register(legacyModuleId, STORE_SETTING, {
      scope: "world",
      config: false,
      type: Object,
      default: {
        version: BACKUP_STORAGE_VERSION,
        backups: []
      }
    });
  }

  game.settings.register(MODULE_ID, STORE_SETTING, {
    scope: "world",
    config: false,
    type: Object,
    default: {
      version: BACKUP_STORAGE_VERSION,
      backups: []
    }
  });

  game.settings.register(MODULE_ID, STORE_LOCK_SETTING, {
    scope: "world",
    config: false,
    type: Object,
    default: {
      token: null,
      owner: null,
      expiresAt: 0,
      acquiredAt: null
    }
  });

  game.settings.register(MODULE_ID, UI_LANGUAGE_SETTING, {
    scope: "client",
    config: true,
    type: String,
    name: localize("scbr.settings.language.label", "Language"),
    hint: localize("scbr.settings.language.hint", "Use the Foundry language or force this module to one of the supported module languages."),
    choices: getLanguageSettingChoices(),
    default: "default"
  });

  game.settings.register(MODULE_ID, UI_THEME_SETTING, {
    scope: "client",
    config: true,
    type: String,
    name: localize("scbr.settings.theme.label", "Design"),
    hint: localize("scbr.settings.theme.hint", "Switch between the current signature look and a Foundry-style default layout."),
    choices: getThemeSettingChoices(),
    default: "signature"
  });

  game.settings.register(MODULE_ID, SAFETY_BACKUP_SETTING, {
    scope: "world",
    config: true,
    type: Boolean,
    name: localize("scbr.settings.safetyBackup.label", "Backup before restore"),
    hint: localize("scbr.settings.safetyBackup.hint", "Save the current state of a document as a backup before a restore overwrites it, so the restore can be undone with one click."),
    default: true
  });

  game.settings.register(MODULE_ID, ENCOUNTER_INDEX_SETTING, {
    scope: "world",
    config: false,
    type: Object,
    default: { version: 1, snapshots: [] }
  });

  game.settings.register(MODULE_ID, ENCOUNTER_AUTO_SETTING, {
    scope: "world",
    config: true,
    type: Boolean,
    name: localize("scbr.settings.encounterAuto.label", "Save the state when a combat starts"),
    hint: localize("scbr.settings.encounterAuto.hint", "Saves hit points and resources, effects, token positions, doors, lights and the playing music when you start a combat. The combat tracker then has a button that brings the scene back to that state."),
    default: true
  });

  game.settings.register(MODULE_ID, ENCOUNTER_KEEP_SETTING, {
    scope: "world",
    config: true,
    type: Number,
    range: { min: MIN_KEEP, max: MAX_KEEP, step: 1 },
    name: localize("scbr.settings.encounterKeep.label", "Encounter states to keep"),
    hint: localize("scbr.settings.encounterKeep.hint", "The newest states stay, older ones are removed. Copies made before a reset count too."),
    default: DEFAULT_KEEP
  });

  game.settings.register(MODULE_ID, ENCOUNTER_MUSIC_SETTING, {
    scope: "world",
    config: true,
    type: Boolean,
    name: localize("scbr.settings.encounterMusic.label", "Include the playing music"),
    hint: localize("scbr.settings.encounterMusic.hint", "A reset also starts and stops sounds so the same music plays as at the start of the fight."),
    default: true
  });

  game.settings.register(MODULE_ID, TRASH_INDEX_SETTING, {
    scope: "world",
    config: false,
    type: Object,
    default: { version: 2, entries: [] }
  });

  game.settings.register(MODULE_ID, TRASH_ENABLED_SETTING, {
    scope: "world",
    config: true,
    type: Boolean,
    name: localize("scbr.settings.trashEnabled.label", "Trash bin"),
    hint: localize("scbr.settings.trashEnabled.hint", "Deleted actors, items, scenes, journals, roll tables, macros, playlists and card decks wait in a trash for a few days and come back with one click. The data is saved as files in the world folder. Turn it off and nothing new is saved."),
    default: true
  });

  game.settings.register(MODULE_ID, TRASH_DAYS_SETTING, {
    scope: "world",
    config: true,
    type: Number,
    range: { min: MIN_DAYS, max: MAX_DAYS, step: 1 },
    name: localize("scbr.settings.trashDays.label", "Days in the trash"),
    hint: localize("scbr.settings.trashDays.hint", "How long a deleted document stays in the trash. After that it is removed for good."),
    default: DEFAULT_DAYS
  });

  game.settings.register(MODULE_ID, TRASH_EMBEDDED_SETTING, {
    scope: "world",
    config: true,
    type: Boolean,
    name: localize("scbr.settings.trashEmbedded.label", "Also catch items on characters and journal pages"),
    hint: localize("scbr.settings.trashEmbedded.hint", "An item taken off a character or a page taken out of a journal entry goes to the trash too. A player who deletes an item from their own character is covered while a GM is online."),
    default: true
  });

  game.settings.register(MODULE_ID, TRASH_NOTICE_SETTING, {
    scope: "world",
    config: true,
    type: Boolean,
    name: localize("scbr.settings.trashNotice.label", "Notice after deleting"),
    hint: localize("scbr.settings.trashNotice.hint", "Shows a short message to the GM that a deleted document is in the trash. One message for everything deleted together."),
    default: true
  });

  game.settings.register(MODULE_ID, ACKNOWLEDGED_VERSIONS_SETTING, {
    scope: "client",
    config: false,
    type: String,
    default: ""
  });

  game.settings.registerMenu(MODULE_ID, "backupTool", {
    name: localize("scbr.settings.tool.name", "Sephral’s Content Backup & Restore"),
    label: localize("scbr.settings.tool.label", "Open SCBR"),
    hint: localize("scbr.settings.tool.hint", "Open the unified backup dialog for all supported world documents."),
    icon: "fas fa-box-archive",
    type: BackupToolMenu,
    restricted: true
  });

  game.settings.registerMenu(MODULE_ID, "selfTest", {
    name: localize("scbr.selfTest.title", "Content Backup & Restore self test"),
    label: localize("scbr.selfTest.run", "Run self test"),
    hint: localize("scbr.selfTest.hint", "Checks the storage folder, the list of backups and their files. Run it after an update of Foundry."),
    icon: "fa-solid fa-stethoscope",
    type: SelfTestMenu,
    restricted: true
  });

  registerDebugMenu(MODULE_ID, {
    name: localize("scbr.debug.Title", "Debug file"),
    label: localize("scbr.debug.Save", "Save debug file"),
    hint: localize("scbr.debug.Hint", "Saves one file for bug reports about all of Sephral’s modules in this world.")
  });
  // The index setting holds backup and document names, the debug file gets its numbers instead.
  registerDebugProvider({
    moduleId: MODULE_ID,
    label: () => localize("scbr.debug.Entry", "Save Debug File (Sephral’s Modules)"),
    notice: (file) => format("scbr.debug.Saved", { file }, `Debug file ${file} saved.`),
    recent: describeDebugState,
    omitSettings: [STORE_SETTING, ENCOUNTER_INDEX_SETTING, TRASH_INDEX_SETTING]
  });

  registerUsage(MODULE_ID, {
    features: ["backupCreate", "backupRestore", "safetyBackup", "documentReconstruct", "backupDelete", "apiCall",
      "encounterAutoSave", "encounterSave", "encounterRestore", "encounterSafety", "encounterDelete",
      "trashStore", "trashRestore", "trashRestoreBatch", "trashEmpty"],
    settings: [UI_THEME_SETTING, UI_LANGUAGE_SETTING, SAFETY_BACKUP_SETTING, ENCOUNTER_AUTO_SETTING, ENCOUNTER_KEEP_SETTING, ENCOUNTER_MUSIC_SETTING,
      TRASH_ENABLED_SETTING, TRASH_DAYS_SETTING, TRASH_EMBEDDED_SETTING, TRASH_NOTICE_SETTING]
  });

  const module = game.modules.get(MODULE_ID);
  if (module) module.api = createApi();
});

Hooks.once("ready", async () => {
  await ensureModuleTranslationsLoaded();
  // Backups are GM-only; the migration rewrites world settings and files players may not write.
  if (game.user?.isGM) {
    try {
      await migrateLegacyBackups();
    } catch (error) {
      // The migration runs again at the next start; the error hook keeps it visible without an unhandled rejection.
      Hooks.onError(`${MODULE_ID}.migrateLegacyBackups`, error, { log: "error" });
    }
  }
  if (game.user) {
    // GMs listen for what players delete; the active GM clears what has run out
    trashService.listen();
    if (game.user.isGM) {
      try {
        await trashService.ensureDetails();
      } catch (error) {
        Hooks.onError(`${MODULE_ID}.trashDetails`, error, { log: "error" });
      }
    }
    if (game.users?.activeGM?.id === game.user.id) {
      try {
        await trashService.migrate();
        await trashService.prune();
      } catch (error) {
        Hooks.onError(`${MODULE_ID}.trashPrune`, error, { log: "error" });
      }
    }
  }
  noticeNewVersions();
});

// Registered at the top level, like the context menus below: the tracker renders before ready.
Hooks.on("combatStart", (combat, updateData) => {
  // Only the client that clicked runs this hook, and only a GM saves. The state is read before the combat updates.
  encounterService.onCombatStart(combat, updateData).catch((error) => {
    Hooks.onError(`${MODULE_ID}.encounterAutoSave`, error, { log: "error" });
  });
});
Hooks.on("renderCombatTracker", (app, html) => encounterUi.injectTrackerButtons(app, html));
Hooks.on("getCombatContextOptions", (app, entries) => encounterUi.addContextEntries(app, entries));

for (const config of SUPPORTED_DOCUMENTS) {
  Hooks.on(`get${config.documentName}ContextOptions`, (_application, contextOptions) => {
    contextOptions.push(createContextOption(config.documentName));
  });
}

// Deleted documents go to the trash (the client that deleted acts). Items and journal pages also fire for world documents only.
for (const documentName of ["Actor", "Item", "Scene", "JournalEntry", "JournalEntryPage", "RollTable", "Macro", "Playlist", "Cards"]) {
  Hooks.on(`delete${documentName}`, (document, options, userId) => {
    try {
      trashService.onDelete(document, options, userId);
    } catch (error) {
      Hooks.onError(`${MODULE_ID}.trashCatch`, error, { log: "error" });
    }
  });
}
for (const documentName of trashUi.DIRECTORIES) {
  Hooks.on(`render${documentName}Directory`, (app, html) => trashUi.injectDirectoryButton(app, html));
}

export const __test__ = {
  MODULE_ID,
  SCBR_TIPS,
  LEGACY_MODULE_IDS,
  STORE_SETTING,
  STORE_LOCK_SETTING,
  UI_LANGUAGE_SETTING,
  UI_THEME_SETTING,
  SAFETY_BACKUP_SETTING,
  LEGACY_FLAG,
  LEGACY_SCENE_BACKUP_FLAG,
  BACKUP_STORAGE_VERSION,
  SUPPORTED_UI_LANGUAGES,
  DEFAULT_UI_LANGUAGE,
  MODULE_TRANSLATION_CACHE,
  LEGACY_STORAGE_ROOT,
  WORLD_STORAGE_ROOT,
  DATA_STORAGE_SOURCE,
  FORGE_STORAGE_SOURCE,
  FORGE_FILE_URLS,
  BACKUP_LOCK_TIMEOUT_MS,
  BACKUP_LOCK_RETRY_MS,
  SUPPORTED_DOCUMENTS,
  localize,
  format,
  interpolateTemplate,
  getRegisteredSettingValue,
  getPreferredLanguage,
  normalizeUiLanguage,
  getModuleLanguage,
  getOverrideLanguage,
  getModuleTranslationOverride,
  describeDebugState,
  loadModuleTranslations,
  ensureModuleTranslationsLoaded,
  resetModuleTranslationState,
  getThemePreference,
  isSafetyBackupEnabled,
  getFoundryLocale,
  getLocaleForModule,
  getDocumentType,
  getSupportedDocumentConfig,
  getDocumentCollection,
  getDocumentTypeLabel,
  getDocumentDisplayName,
  getTimestampString,
  formatBackupLabel,
  escapeHtml,
  getBackupDisplayParts,
  ensureStylesLoaded,
  applyDialogTheme,
  sanitizePathSegment,
  isUsingTheForge,
  getStorageSource,
  isAbsoluteUrl,
  getDataWorldStorageRoot,
  getForgeWorldStorageRoot,
  getWorldStorageRoot,
  getLegacyWorldStorageRoot,
  getStorageRoots,
  normalizeStoragePath,
  sleep,
  getDocumentTypeStoragePath,
  parseBackupPath,
  buildBackupStoragePath,
  sortBackups,
  getRootedStoragePath,
  getBackupFetchUrl,
  getBackupFileName,
  getBackupDirectoryPath,
  getStorageDirectoryTarget,
  appendCacheBuster,
  getForgeAssetBaseUrl,
  getForgeAssetUrl,
  rememberStorageFileUrl,
  getFileUrlHints,
  getIndexedFileUrls,
  getStorageFileCandidates,
  fetchStorageCandidate,
  iterateStorageFiles,
  uploadStorageFile,
  withStoredFileUrl,
  acquireBackupStoreLock,
  releaseBackupStoreLock,
  withBackupStoreLock,
  ensureStorageDirectoryExists,
  writeBackupFile,
  readBackupFile,
  deleteBackupFile,
  pickBackupEnvironment,
  normalizeBackupIndex,
  normalizeBackup,
  getStoredBackupSetting,
  getBackupStore,
  getEmbeddedBackupsFromStore,
  getLegacyBackupStore,
  listWorldStorageFileNames,
  getIndexedDocumentTypes,
  collectBackupsFromTypeFiles,
  clearBackupStore,
  unsetLegacyDocumentFlag,
  saveBackupStore,
  getAllBackups,
  getBackups,
  getBackupById,
  setBackups,
  getLegacyBackups,
  migrateLegacyBackups,
  getContextDataset,
  getDocumentIdFromContext,
  getWorldEnvironment,
  formatEnvironmentLabel,
  hasEnvironmentMismatch,
  getCompatibilityWarning,
  buildBackupPayload,
  sanitizeFlags,
  buildRestoreData,
  isValidDocumentId,
  getReconstructionId,
  buildReconstructionData,
  getDocumentBackupSummary,
  resolveDocumentForBackup,
  createEntryFromBackup,
  promptForBackupName,
  storeBackup,
  createBackup,
  getSafetyBackupName,
  confirmRestore,
  restoreBackup,
  reconstructDocumentFromBackup,
  removeBackupByEntry,
  removeBackup,
  removeBackupEntry,
  runDocumentAction,
  runRecoveryAction,
  getEntryPrimaryAction,
  getDocumentPickerOptions,
  buildRecoveryTypeOptions,
  buildDialogLayout,
  getLanguageSettingChoices,
  getThemeSettingChoices,
  getFilteredEntries,
  getSelectedDocument,
  getSelectedDocumentName,
  getUnifiedDialogState,
  buildBackupRows,
  attachInlineBackupActions,
  updateUnifiedDialogFilter,
  waitForBackupDialog,
  buildUnifiedToolbar,
  openBackupToolDialog,
  getManagerEntries,
  promptForRecoveryType,
  BackupToolMenu,
  createContextOption,
  assertApiAccess,
  resolveApiDocument,
  getBackupNotFoundError,
  createApi,
  encounterService,
  encounterUi,
  trashService,
  trashUi,
  TRASH_INDEX_SETTING,
  TRASH_ENABLED_SETTING,
  TRASH_DAYS_SETTING,
  TRASH_EMBEDDED_SETTING,
  TRASH_NOTICE_SETTING,
  ENCOUNTER_INDEX_SETTING,
  ENCOUNTER_AUTO_SETTING,
  ENCOUNTER_KEEP_SETTING,
  ENCOUNTER_MUSIC_SETTING
};
