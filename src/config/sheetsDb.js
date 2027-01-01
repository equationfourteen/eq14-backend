import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getGoogleSpreadsheetId, googleFetch } from "./googleAuth.js";

export const TABLE_SCHEMAS = {
  training_inquiries: [
    "id",
    "full_name",
    "company",
    "email",
    "phone",
    "designation",
    "industry",
    "employees",
    "training_required",
    "topics",
    "training_mode",
    "location",
    "expected_date",
    "duration",
    "message",
    "status",
    "notes",
    "created_at",
  ],
  event_inquiries: [
    "id",
    "full_name",
    "company",
    "email",
    "phone",
    "designation",
    "event_type",
    "attendees",
    "preferred_date",
    "location",
    "duration",
    "budget_range",
    "message",
    "status",
    "notes",
    "created_at",
  ],
  resource_applications: [
    "id",
    "full_name",
    "email",
    "mobile",
    "current_location",
    "current_designation",
    "current_organization",
    "total_experience",
    "training_experience",
    "expertise",
    "topics",
    "industries",
    "engagement_type",
    "training_mode",
    "availability",
    "linkedin",
    "resume_file_name",
    "bio",
    "status",
    "notes",
    "created_at",
  ],
  general_inquiries: [
    "id",
    "full_name",
    "phone",
    "email",
    "message",
    "status",
    "notes",
    "created_at",
  ],
  catalog_items: [
    "id",
    "division",
    "code",
    "title",
    "track_or_category",
    "format_or_scope",
    "summary",
    "featured",
    "status",
    "created_at",
  ],
  docs_items: [
    "id",
    "category",
    "slug",
    "title",
    "summary",
    "content",
    "author",
    "tag",
    "cover_image_url",
    "published_date",
    "featured",
    "show_in_updates",
    "status",
    "created_at",
    "updated_at",
    "cover_position",
    "gallery_images",
  ],
  site_content: [
    "section_key",
    "payload",
    "payload_overflow_1",
    "payload_overflow_2",
    "updated_at",
  ],
  admin_settings: [
    "id",
    "contact_email",
    "webhook_endpoint",
    "enable_honeypot",
    "rate_limit_seconds",
    "maintenance_banner",
    "maintenance_message",
    "email_config",
  ],
  audit_log: ["id", "timestamp", "actor", "action", "target"],
  visitor_sessions: [
    "session_id",
    "ip_address",
    "country",
    "city",
    "device_type",
    "browser",
    "os",
    "user_agent",
    "referrer",
    "landing_page",
    "last_page",
    "page_count",
    "total_time_seconds",
    "lead_id",
    "lead_type",
    "lead_name",
    "lead_email",
    "lead_phone",
    "lead_company",
    "consent_given",
    "first_seen_at",
    "last_seen_at",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "search_query",
  ],
  visitor_page_views: [
    "id",
    "session_id",
    "page_path",
    "page_title",
    "time_spent_seconds",
    "viewed_at",
  ],
  admin_users: [
    "id",
    "full_name",
    "email",
    "password_hash",
    "role_name",
    "permissions",
    "is_active",
    "is_root",
    "last_login_at",
    "created_by",
    "created_at",
    "avatar_url",
    "active_seconds",
    "last_seen_at",
    "last_page_path",
  ],
  seo_keyword_metrics: [
    "id",
    "keyword",
    "page_path",
    "source",
    "impressions",
    "clicks",
    "avg_position",
    "ctr",
    "last_seen_at",
    "updated_at",
  ],
  crm_leads: [
    "id",
    "full_name",
    "company",
    "phone",
    "email",
    "source",
    "status",
    "notes",
    "note_history",
    "created_by_id",
    "created_by_name",
    "created_by_email",
    "updated_by_name",
    "updated_by_email",
    "created_at",
    "updated_at",
    "call_status",
    "assigned_to_id",
    "assigned_to_name",
    "assigned_to_email",
  ],
  email_queue: [
    "id",
    "recipient_email",
    "recipient_name",
    "company",
    "context_summary",
    "subject",
    "body",
    "status",
    "approved",
    "source_file",
    "ai_engine",
    "error",
    "created_at",
    "sent_at",
    "created_by",
  ],
  email_templates: [
    "id",
    "name",
    "category",
    "subject",
    "html_body",
    "accent_color",
    "created_at",
    "updated_at",
    "created_by",
  ],
};

// Internal table keys stay stable for API compatibility; only the Google Sheet
// tab name is user-facing and can be renamed independently.
const SHEET_TAB_NAMES = {
  general_inquiries: "Contact Message",
  crm_leads: "CRM Leads",
  email_queue: "Email Queue",
  email_templates: "Email Templates",
};

function sheetTab(tabName) {
  return SHEET_TAB_NAMES[tabName] || tabName;
}

const CACHE_TTL_MS = 15_000;
const CHUNK_CHAR_LIMIT = 45_000;
const MAX_CELL_SAFE = 49_000;

let tableCache = null;
let lastLoadedAt = 0;
let reloadPromise = null;
const tabWriteChains = new Map();
const debouncedTimers = new Map();

// Local file store used as a fallback when Google credentials are unavailable
// or revoked. Keeps form submissions visible in admin even while Sheets/Drive
// are offline. Stored in os.tmpdir() by default so writes never trigger Node's
// `--watch` server restart mid-request in local development.
const LOCAL_DB_PATH = process.env.LOCAL_DB_PATH
  ? path.resolve(process.env.LOCAL_DB_PATH)
  : path.join(os.tmpdir(), "eq14-backend-local-store.json");
let offlineMode = false;
let persistTimer = null;
let lastGoogleError = "";

export function isOfflineMode() {
  return offlineMode;
}

export function getLastGoogleError() {
  return lastGoogleError;
}

function emptyTableCache() {
  const nextCache = new Map();
  for (const tabName of Object.keys(TABLE_SCHEMAS)) nextCache.set(tabName, []);
  return nextCache;
}

function readLocalCache() {
  try {
    if (!fs.existsSync(LOCAL_DB_PATH)) return emptyTableCache();
    const parsed = JSON.parse(fs.readFileSync(LOCAL_DB_PATH, "utf8"));
    const tables = parsed && typeof parsed.tables === "object" ? parsed.tables : {};
    const nextCache = emptyTableCache();
    for (const tabName of Object.keys(TABLE_SCHEMAS)) {
      const rows = Array.isArray(tables[tabName]) ? tables[tabName] : [];
      nextCache.set(
        tabName,
        rows.map((row) => arrayToRowObject(tabName, rowObjectToArray(tabName, row)))
      );
    }
    return nextCache;
  } catch (error) {
    console.warn("[sheetsDb] Could not read local store:", error?.message || error);
    return emptyTableCache();
  }
}

function writeLocalCache() {
  if (!tableCache) return;
  const tables = {};
  for (const tabName of Object.keys(TABLE_SCHEMAS)) {
    tables[tabName] = tableCache.get(tabName) || [];
  }
  try {
    fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
    fs.writeFileSync(LOCAL_DB_PATH, JSON.stringify({ savedAt: new Date().toISOString(), tables }, null, 2));
  } catch (error) {
    console.warn("[sheetsDb] Could not persist local store:", error?.message || error);
  }
}

function persistLocalCache() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    writeLocalCache();
  }, 300);
}

function flushLocalCache() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  writeLocalCache();
}

process.once("SIGINT", flushLocalCache);
process.once("SIGTERM", flushLocalCache);

function colIndexToLetter(index) {
  let n = index + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function serializeCell(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "1" : "0";
  const str = String(value);
  // Prevent Google Sheets formula injection on raw user strings starting with =, +, -, @
  // Note: preserve valid JSON objects/arrays and negative numbers cleanly
  if (
    str.length > 0 &&
    (str[0] === "=" || str[0] === "@") &&
    !(str.startsWith("{") || str.startsWith("["))
  ) {
    return `'${str}`;
  }
  return str.length > MAX_CELL_SAFE ? str.slice(0, MAX_CELL_SAFE) : str;
}

function rowObjectToArray(tabName, rowObj) {
  const cols = TABLE_SCHEMAS[tabName];
  return cols.map((col) => serializeCell(rowObj[col]));
}

function arrayToRowObject(tabName, rawValues) {
  const cols = TABLE_SCHEMAS[tabName];
  const obj = {};
  for (let i = 0; i < cols.length; i += 1) {
    let val = rawValues?.[i] !== undefined ? String(rawValues[i]) : "";
    if (val.startsWith("'=") || val.startsWith("'@")) {
      val = val.slice(1);
    }
    obj[cols[i]] = val;
  }
  return obj;
}

export function encodeChunkedPayload(jsonStr) {
  const text = String(jsonStr || "");
  return {
    payload: text.slice(0, CHUNK_CHAR_LIMIT),
    payload_overflow_1: text.slice(CHUNK_CHAR_LIMIT, CHUNK_CHAR_LIMIT * 2),
    payload_overflow_2: text.slice(CHUNK_CHAR_LIMIT * 2, CHUNK_CHAR_LIMIT * 3),
  };
}

export function decodeChunkedPayload(rowObj) {
  return (
    String(rowObj?.payload || "") +
    String(rowObj?.payload_overflow_1 || "") +
    String(rowObj?.payload_overflow_2 || "")
  );
}

function enqueueTabWrite(tabName, taskFn) {
  const prev = tabWriteChains.get(tabName) || Promise.resolve();
  const next = prev.then(taskFn, taskFn).catch((err) => {
    console.error(`[sheetsDb] Write failed for tab "${tabName}":`, err?.message || err);
    throw err;
  });
  tabWriteChains.set(tabName, next);
  return next;
}

async function rewriteEntireTab(tabName) {
  const rows = tableCache?.get(tabName) || [];
  const cols = TABLE_SCHEMAS[tabName];
  const spreadsheetId = getGoogleSpreadsheetId();
  const sheetName = sheetTab(tabName);
  const lastCol = colIndexToLetter(cols.length - 1);
  const values = [cols, ...rows.map((r) => rowObjectToArray(tabName, r))];

  const clearRes = await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
      `${sheetName}!A:${lastCol}`
    )}:clear`,
    { method: "POST" }
  );
  if (!clearRes.ok) {
    const errText = await clearRes.text().catch(() => "");
    throw new Error(`Failed clearing Google Sheet tab ${sheetName}: ${clearRes.status} ${errText}`);
  }

  const updateRes = await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
      `${sheetName}!A1:${lastCol}${values.length}`
    )}?valueInputOption=RAW`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ range: `${sheetName}!A1:${lastCol}${values.length}`, values }),
    }
  );
  if (!updateRes.ok) {
    const errText = await updateRes.text().catch(() => "");
    throw new Error(`Failed writing Google Sheet tab ${sheetName}: ${updateRes.status} ${errText}`);
  }
}

async function appendManyRowsToSheet(tabName, rowObjs) {
  if (!Array.isArray(rowObjs) || rowObjs.length === 0) return;
  const cols = TABLE_SCHEMAS[tabName];
  const spreadsheetId = getGoogleSpreadsheetId();
  const sheetName = sheetTab(tabName);
  const lastCol = colIndexToLetter(cols.length - 1);
  const chunkSize = 500;

  for (let i = 0; i < rowObjs.length; i += chunkSize) {
    const chunk = rowObjs.slice(i, i + chunkSize);
    const res = await googleFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
        `${sheetName}!A:${lastCol}`
      )}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          range: `${sheetName}!A:${lastCol}`,
          values: chunk.map((rowObj) => rowObjectToArray(tabName, rowObj)),
        }),
      }
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Failed appending batch rows to ${sheetName}: ${res.status} ${errText}`);
    }
  }
}

async function appendSingleRowToSheet(tabName, rowObj) {
  return appendManyRowsToSheet(tabName, [rowObj]);
}

async function updateSingleRowInSheet(tabName, oneBasedSheetRow, rowObj) {
  const cols = TABLE_SCHEMAS[tabName];
  const spreadsheetId = getGoogleSpreadsheetId();
  const sheetName = sheetTab(tabName);
  const lastCol = colIndexToLetter(cols.length - 1);
  const range = `${sheetName}!A${oneBasedSheetRow}:${lastCol}${oneBasedSheetRow}`;
  const res = await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(
      range
    )}?valueInputOption=RAW`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        range,
        values: [rowObjectToArray(tabName, rowObj)],
      }),
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Failed updating row ${oneBasedSheetRow} in ${sheetName}: ${res.status} ${errText}`);
  }
}

async function updateSingleRowByKeyInSheet(tabName, keyCol, keyVal, rowObj) {
  const cols = TABLE_SCHEMAS[tabName];
  const keyColIdx = cols.indexOf(keyCol);
  if (keyColIdx < 0) {
    throw new Error(`Unknown key column "${keyCol}" for table "${tabName}".`);
  }
  const spreadsheetId = getGoogleSpreadsheetId();
  const sheetName = sheetTab(tabName);
  const colLetter = colIndexToLetter(keyColIdx);
  const keyRange = `${sheetName}!${colLetter}:${colLetter}`;
  const readRes = await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(keyRange)}`
  );
  if (!readRes.ok) {
    const errText = await readRes.text().catch(() => "");
    throw new Error(`Failed locating key ${keyVal} in ${sheetName}: ${readRes.status} ${errText}`);
  }

  const readJson = await readRes.json();
  const rawColValues = Array.isArray(readJson.values) ? readJson.values : [];
  const targetStr = String(keyVal);
  const matchRows = [];
  for (let i = 1; i < rawColValues.length; i += 1) {
    const cellVal = String(rawColValues[i]?.[0] ?? "");
    if (cellVal === targetStr) {
      matchRows.push(i + 1);
    }
  }

  if (matchRows.length === 1) {
    return updateSingleRowInSheet(tabName, matchRows[0], rowObj);
  }
  if (matchRows.length > 1) {
    // Clean up duplicate keyed rows in remote sheet using the deduplicated cache state.
    return rewriteEntireTab(tabName);
  }
  return appendSingleRowToSheet(tabName, rowObj);
}

export async function loadAllTabsFromSheet(force = false) {
  if (!force && tableCache && Date.now() - lastLoadedAt < CACHE_TTL_MS) {
    return tableCache;
  }
  if (!force && reloadPromise) {
    return reloadPromise;
  }

  const doLoad = async () => {
    const spreadsheetId = getGoogleSpreadsheetId();
    const metaRes = await googleFetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=properties.title,sheets.properties(sheetId,title)`
    );
    if (!metaRes.ok) {
      const errText = await metaRes.text().catch(() => "");
      throw new Error(`Google Sheets connection failed (${metaRes.status}): ${errText.slice(0, 220)}`);
    }
    const metaJson = await metaRes.json();
    const existingTabs = new Set(
      (metaJson.sheets || []).map((s) => String(s?.properties?.title || ""))
    );

    const missingTabs = Object.keys(TABLE_SCHEMAS).filter(
      (tab) => !existingTabs.has(sheetTab(tab))
    );
    if (missingTabs.length > 0) {
      const batchRes = await googleFetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requests: missingTabs.map((tab) => ({
              addSheet: {
                properties: {
                  title: sheetTab(tab),
                  gridProperties: { frozenRowCount: 1 },
                },
              },
            })),
          }),
        }
      );
      if (!batchRes.ok) {
        const errText = await batchRes.text().catch(() => "");
        throw new Error(`Failed creating Google Sheet tabs (${batchRes.status}): ${errText}`);
      }
    }

    const batchGetUrl = new URL(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet`
    );
    for (const [tabName, cols] of Object.entries(TABLE_SCHEMAS)) {
      const lastCol = colIndexToLetter(cols.length - 1);
      batchGetUrl.searchParams.append("ranges", `${sheetTab(tabName)}!A:${lastCol}`);
    }

    const dataRes = await googleFetch(batchGetUrl.toString());
    if (!dataRes.ok) {
      const errText = await dataRes.text().catch(() => "");
      throw new Error(`Failed reading Google Sheets values (${dataRes.status}): ${errText}`);
    }
    const dataJson = await dataRes.json();
    const valueRanges = Array.isArray(dataJson.valueRanges) ? dataJson.valueRanges : [];

    const nextCache = new Map();
    const headerUpdates = [];
    const tabNames = Object.keys(TABLE_SCHEMAS);

    tabNames.forEach((tabName, idx) => {
      const vr = valueRanges[idx];
      const rawRows = Array.isArray(vr?.values) ? vr.values : [];
      const cols = TABLE_SCHEMAS[tabName];

      if (rawRows.length === 0) {
        const lastCol = colIndexToLetter(cols.length - 1);
        headerUpdates.push({
          range: `${sheetTab(tabName)}!A1:${lastCol}1`,
          values: [cols],
        });
        nextCache.set(tabName, []);
      } else {
        const headerRow = rawRows[0].map((c) => String(c || "").trim());
        const headerMatches = cols.every((col, cIdx) => headerRow[cIdx] === col);
        if (!headerMatches) {
          // Only the header cells are rewritten; existing row data is preserved.
          // This also appends newly introduced columns to older spreadsheets.
          const lastCol = colIndexToLetter(cols.length - 1);
          headerUpdates.push({
            range: `${sheetTab(tabName)}!A1:${lastCol}1`,
            values: [cols],
          });
        }
        const objects = rawRows
          .slice(1)
          .filter((r) => Array.isArray(r) && r.some((cell) => String(cell ?? "").trim() !== ""))
          .map((r) => arrayToRowObject(tabName, r));
        nextCache.set(tabName, objects);
      }
    });

    if (headerUpdates.length > 0) {
      await googleFetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchUpdate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            valueInputOption: "RAW",
            data: headerUpdates,
          }),
        }
      );
    }

    tableCache = nextCache;
    lastLoadedAt = Date.now();
    offlineMode = false;
    lastGoogleError = "";
    writeLocalCache();
    return nextCache;
  };

  reloadPromise = doLoad()
    .catch((error) => {
      lastGoogleError = error instanceof Error ? error.message : String(error);
      if (!tableCache) tableCache = readLocalCache();
      if (!offlineMode) {
        console.warn(`[sheetsDb] Google Sheets unavailable, using local file store: ${lastGoogleError}`);
      }
      offlineMode = true;
      lastLoadedAt = Date.now();
      return tableCache;
    })
    .finally(() => {
      reloadPromise = null;
    });
  return reloadPromise;
}

export function getCachedRows(tabName) {
  return tableCache?.get(tabName) || [];
}

export async function insertTabRow(tabName, rowObj, { deferSheetSync = false } = {}) {
  if (!tableCache) await loadAllTabsFromSheet();
  const rows = tableCache.get(tabName) || [];
  const normalized = arrayToRowObject(tabName, rowObjectToArray(tabName, rowObj));
  rows.push(normalized);
  tableCache.set(tabName, rows);
  lastLoadedAt = Date.now();
  persistLocalCache();

  if (deferSheetSync || offlineMode) {
    if (!offlineMode) scheduleDebouncedRewrite(tabName);
    return normalized;
  }

  await enqueueTabWrite(tabName, () => appendSingleRowToSheet(tabName, normalized));
  return normalized;
}

export async function insertManyTabRows(tabName, rowObjs, { deferSheetSync = false } = {}) {
  if (!Array.isArray(rowObjs) || rowObjs.length === 0) return [];
  if (!tableCache) await loadAllTabsFromSheet();
  const rows = tableCache.get(tabName) || [];
  const normalizedList = rowObjs.map((rowObj) =>
    arrayToRowObject(tabName, rowObjectToArray(tabName, rowObj))
  );
  rows.push(...normalizedList);
  tableCache.set(tabName, rows);
  lastLoadedAt = Date.now();
  persistLocalCache();

  if (deferSheetSync || offlineMode) {
    if (!offlineMode) scheduleDebouncedRewrite(tabName);
    return normalizedList;
  }

  await enqueueTabWrite(tabName, () => appendManyRowsToSheet(tabName, normalizedList));
  return normalizedList;
}

export async function upsertTabRow(
  tabName,
  keyCol,
  rowObj,
  { deferSheetSync = false, requireRemote = false } = {}
) {
  if (!tableCache) await loadAllTabsFromSheet();
  if (!deferSheetSync && offlineMode && process.env.GOOGLE_SPREADSHEET_ID) {
    // Recover from transient read errors before computing row positions for Google Sheets writes.
    await loadAllTabsFromSheet(true);
    if (offlineMode && requireRemote) {
      throw new Error(lastGoogleError || "Google Sheets is currently unreachable. Changes were not published.");
    }
  }

  const rows = tableCache.get(tabName) || [];
  const keyVal = String(rowObj[keyCol] ?? "");
  const existingIdx = rows.findIndex((r) => String(r[keyCol]) === keyVal);
  const normalized = arrayToRowObject(tabName, rowObjectToArray(tabName, rowObj));

  if (existingIdx >= 0) {
    const updatedRow = { ...rows[existingIdx], ...normalized };
    if (deferSheetSync || offlineMode) {
      rows[existingIdx] = updatedRow;
      tableCache.set(tabName, rows);
      lastLoadedAt = Date.now();
      persistLocalCache();
      if (!offlineMode) scheduleDebouncedRewrite(tabName);
    } else {
      await enqueueTabWrite(tabName, () =>
        updateSingleRowByKeyInSheet(tabName, keyCol, keyVal, updatedRow)
      );
      rows[existingIdx] = updatedRow;
      tableCache.set(tabName, rows);
      lastLoadedAt = Date.now();
      offlineMode = false;
      lastGoogleError = "";
      persistLocalCache();
    }
    return updatedRow;
  }

  if (deferSheetSync || offlineMode) {
    rows.push(normalized);
    tableCache.set(tabName, rows);
    lastLoadedAt = Date.now();
    persistLocalCache();
    if (!offlineMode) scheduleDebouncedRewrite(tabName);
  } else {
    await enqueueTabWrite(tabName, () => appendSingleRowToSheet(tabName, normalized));
    rows.push(normalized);
    tableCache.set(tabName, rows);
    lastLoadedAt = Date.now();
    offlineMode = false;
    lastGoogleError = "";
    persistLocalCache();
  }
  return normalized;
}

export async function updateTabRowByKey(
  tabName,
  keyCol,
  keyVal,
  patchObjOrFn,
  { deferSheetSync = false } = {}
) {
  if (!tableCache) await loadAllTabsFromSheet();
  const rows = tableCache.get(tabName) || [];
  const idx = rows.findIndex((r) => String(r[keyCol]) === String(keyVal));
  if (idx < 0) return null;

  const patch =
    typeof patchObjOrFn === "function" ? patchObjOrFn(rows[idx]) : patchObjOrFn;
  const merged = arrayToRowObject(
    tabName,
    rowObjectToArray(tabName, { ...rows[idx], ...patch })
  );
  rows[idx] = merged;
  tableCache.set(tabName, rows);
  lastLoadedAt = Date.now();
  persistLocalCache();

  if (deferSheetSync || offlineMode) {
    if (!offlineMode) scheduleDebouncedRewrite(tabName);
  } else {
    await enqueueTabWrite(tabName, () => updateSingleRowByKeyInSheet(tabName, keyCol, keyVal, merged));
  }
  return merged;
}

export async function deleteSingleTabRowByKey(tabName, keyCol, keyVal) {
  if (!tableCache) await loadAllTabsFromSheet();
  const rows = [...(tableCache.get(tabName) || [])];
  const idx = rows.findIndex((r) => String(r[keyCol]) === String(keyVal));
  if (idx < 0) return 0;
  rows.splice(idx, 1);
  tableCache.set(tabName, rows);
  lastLoadedAt = Date.now();
  persistLocalCache();
  if (!offlineMode) await enqueueTabWrite(tabName, () => rewriteEntireTab(tabName));
  return 1;
}

export async function deleteTabRowsWhere(tabName, predicate) {
  if (!tableCache) await loadAllTabsFromSheet();
  const rows = tableCache.get(tabName) || [];
  const kept = rows.filter((r) => !predicate(r));
  if (kept.length === rows.length) return 0;
  const removed = rows.length - kept.length;
  tableCache.set(tabName, kept);
  lastLoadedAt = Date.now();
  persistLocalCache();
  if (!offlineMode) await enqueueTabWrite(tabName, () => rewriteEntireTab(tabName));
  return removed;
}

export async function replaceAllTabRows(tabName, newRows) {
  if (!tableCache) await loadAllTabsFromSheet();
  const normalized = newRows.map((r) => arrayToRowObject(tabName, rowObjectToArray(tabName, r)));
  tableCache.set(tabName, normalized);
  lastLoadedAt = Date.now();
  persistLocalCache();
  if (!offlineMode) await enqueueTabWrite(tabName, () => rewriteEntireTab(tabName));
}

function scheduleDebouncedRewrite(tabName) {
  if (offlineMode) {
    persistLocalCache();
    return;
  }
  if (debouncedTimers.has(tabName)) {
    clearTimeout(debouncedTimers.get(tabName));
  }
  const timer = setTimeout(() => {
    debouncedTimers.delete(tabName);
    void enqueueTabWrite(tabName, () => rewriteEntireTab(tabName));
  }, 2500);
  debouncedTimers.set(tabName, timer);
}

export async function exportFullDatabaseSnapshot() {
  if (!offlineMode) await loadAllTabsFromSheet(true);
  const tables = {};
  for (const tabName of Object.keys(TABLE_SCHEMAS)) {
    tables[tabName] = getCachedRows(tabName);
  }
  return {
    exportedAt: new Date().toISOString(),
    spreadsheetId: getGoogleSpreadsheetId(),
    tables,
  };
}
