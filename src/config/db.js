import crypto from "node:crypto";
import { DEFAULT_SEO_CONFIG, DEFAULT_SETTINGS, DEFAULT_SITE_CONTENT } from "./defaults.js";
import { hashPassword, hasUserPermission, normalizePermissions } from "./permissions.js";
import { getGoogleAuthMetadata } from "./googleAuth.js";
import { normalizeImapHostInput, normalizeSmtpHost } from "./imapReader.js";
import {
  decodeChunkedPayload,
  deleteSingleTabRowByKey,
  deleteTabRowsWhere,
  encodeChunkedPayload,
  exportFullDatabaseSnapshot,
  getCachedRows,
  getLastGoogleError,
  insertManyTabRows,
  insertTabRow,
  isOfflineMode,
  loadAllTabsFromSheet,
  replaceAllTabRows,
  updateTabRowByKey,
  upsertTabRow,
} from "./sheetsDb.js";

let initPromise = null;
let initializedOnce = false;

function boolFlag(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

function normalizePagePath(raw) {
  const s = String(raw || "/").trim().split("?")[0].split("#")[0];
  if (!s || s === "/") return "/";
  const withLead = s.startsWith("/") ? s : `/${s}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

export function normalizeSeoConfig(raw) {
  const fallback = DEFAULT_SEO_CONFIG;
  if (!raw || typeof raw !== "object") return fallback;

  const pagesInput = Array.isArray(raw.pages) ? raw.pages : fallback.pages;
  const pagesByPath = new Map();
  for (const def of fallback.pages) {
    pagesByPath.set(def.path, def);
  }
  const mergedPages = fallback.pages.map((def) => {
    const incoming = pagesInput.find((p) => normalizePagePath(p?.path) === def.path);
    if (!incoming || typeof incoming !== "object") return def;
    return {
      ...def,
      ...incoming,
      path: def.path,
      keywords: Array.isArray(incoming.keywords) ? incoming.keywords : def.keywords,
    };
  });
  for (const p of pagesInput) {
    const norm = normalizePagePath(p?.path);
    if (norm && !pagesByPath.has(norm) && typeof p?.title === "string") {
      mergedPages.push({
        path: norm,
        label: String(p.label || norm),
        title: String(p.title),
        description: String(p.description || ""),
        ogTitle: String(p.ogTitle || p.title),
        ogDescription: String(p.ogDescription || p.description || ""),
        ogImage: String(p.ogImage || "/images/canvas-events-hero.jpg"),
        indexable: p.indexable !== false,
        follow: p.follow !== false,
        priority: Number(p.priority ?? 0.7),
        changeFrequency: String(p.changeFrequency || "monthly"),
        keywords: Array.isArray(p.keywords) ? p.keywords : [],
      });
    }
  }

  return {
    pages: mergedPages,
    aeo: {
      organization: {
        ...fallback.aeo.organization,
        ...(raw.aeo?.organization || {}),
      },
      faqs: {
        home: raw.aeo?.faqs?.home?.items ? raw.aeo.faqs.home : fallback.aeo.faqs.home,
        training: raw.aeo?.faqs?.training?.items ? raw.aeo.faqs.training : fallback.aeo.faqs.training,
        canvas: raw.aeo?.faqs?.canvas?.items ? raw.aeo.faqs.canvas : fallback.aeo.faqs.canvas,
      },
    },
    geo: {
      llmsTxt:
        typeof raw.geo?.llmsTxt === "string" && raw.geo.llmsTxt.trim().length > 20
          ? raw.geo.llmsTxt
          : fallback.geo.llmsTxt,
      aiCrawlers: Array.isArray(raw.geo?.aiCrawlers)
        ? raw.geo.aiCrawlers
        : fallback.geo.aiCrawlers,
      rebuildWebhookUrl:
        typeof raw.geo?.rebuildWebhookUrl === "string" ? raw.geo.rebuildWebhookUrl.trim() : "",
    },
    gscConfig: {
      ...fallback.gscConfig,
      ...(raw.gscConfig || {}),
      siteUrl:
        (raw.gscConfig?.siteUrl || "").trim() ||
        (process.env.GSC_SITE_URL || fallback.gscConfig.siteUrl).trim(),
    },
    ga4Config: {
      ...fallback.ga4Config,
      ...(raw.ga4Config || {}),
      propertyId:
        (raw.ga4Config?.propertyId || "").trim() || (process.env.GA4_PROPERTY_ID || "").trim(),
      measurementId:
        (raw.ga4Config?.measurementId || "").trim() ||
        (process.env.GA4_MEASUREMENT_ID || fallback.ga4Config.measurementId).trim(),
    },
  };
}

async function seedDefaultsIfNeeded() {
  const existingUsers = getCachedRows("admin_users");
  const rootEmail = (process.env.ADMIN_EMAIL || "admin@equation14.com").trim().toLowerCase();
  const rootPass = (process.env.ADMIN_PASSCODE || "EQ14-Operations").trim();
  const hasRoot = existingUsers.some(
    (u) => String(u.email).trim().toLowerCase() === rootEmail || boolFlag(u.is_root)
  );
  if (!hasRoot) {
    await insertTabRow("admin_users", {
      id: "USR-ROOT",
      full_name: "Main Administrator",
      email: rootEmail,
      password_hash: hashPassword(rootPass),
      role_name: "super_admin",
      permissions: JSON.stringify(["*"]),
      is_active: "1",
      is_root: "1",
      last_login_at: "",
      created_by: "System",
      created_at: new Date().toISOString(),
    });
  }

  const existingSettings = getCachedRows("admin_settings");
  if (existingSettings.length === 0) {
    await insertTabRow("admin_settings", {
      id: "1",
      contact_email: DEFAULT_SETTINGS.contactEmail,
      webhook_endpoint: DEFAULT_SETTINGS.webhookEndpoint,
      enable_honeypot: DEFAULT_SETTINGS.enableHoneypot ? "1" : "0",
      rate_limit_seconds: String(DEFAULT_SETTINGS.rateLimitSeconds),
      maintenance_banner: DEFAULT_SETTINGS.maintenanceBanner ? "1" : "0",
      maintenance_message: DEFAULT_SETTINGS.maintenanceMessage,
      email_config: "",
    });
  }

  const existingContent = getCachedRows("site_content");
  const contentKeys = new Set(existingContent.map((r) => String(r.section_key)));
  const defaults = [
    ["hero", DEFAULT_SITE_CONTENT.hero],
    ["about", DEFAULT_SITE_CONTENT.about],
    ["contact", DEFAULT_SITE_CONTENT.contact],
    ["seo_config", DEFAULT_SEO_CONFIG],
  ];
  for (const [key, payload] of defaults) {
    if (!contentKeys.has(key)) {
      const encoded = encodeChunkedPayload(JSON.stringify(payload));
      await insertTabRow("site_content", {
        section_key: key,
        ...encoded,
        updated_at: new Date().toISOString(),
      });
    }
  }
}

function databaseMeta() {
  const offline = isOfflineMode();
  return {
    provider: offline ? "local-file" : "google-sheets",
    offline,
    googleError: offline ? getLastGoogleError() : "",
    ...getGoogleAuthMetadata(),
  };
}

export async function ensureDatabaseReady(forceReload = false) {
  if (initializedOnce && !forceReload) {
    await loadAllTabsFromSheet(false);
    return databaseMeta();
  }

  if (!initPromise || forceReload) {
    initPromise = (async () => {
      await loadAllTabsFromSheet(forceReload);
      if (!initializedOnce) {
        await seedDefaultsIfNeeded();
        initializedOnce = true;
      }
      return databaseMeta();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }

  return initPromise;
}

export async function appendAuditEntry(_store, actor, action, target) {
  const id = `AUD-${Date.now().toString().slice(-4)}-${Math.floor(10 + Math.random() * 89)}`;
  await insertTabRow("audit_log", {
    id,
    timestamp: new Date().toISOString(),
    actor: String(actor).slice(0, 80),
    action: String(action).slice(0, 255),
    target: String(target).slice(0, 240),
  });
}

// =========================================================================
// SUBMISSIONS CRUD
// =========================================================================

export async function createGeneralInquiry(record) {
  await insertTabRow("general_inquiries", {
    id: record.id,
    full_name: record.fullName,
    phone: record.phone,
    email: record.email,
    message: record.message,
    status: "New",
    notes: "",
    created_at: new Date().toISOString(),
  });
}

export async function createTrainingInquiry(record) {
  await insertTabRow("training_inquiries", {
    id: record.id,
    full_name: record.fullName,
    company: record.company,
    email: record.email,
    phone: record.phone,
    designation: record.designation,
    industry: record.industry,
    employees: record.employees,
    training_required: record.trainingRequired,
    topics: record.topics,
    training_mode: record.trainingMode,
    location: record.location,
    expected_date: record.expectedDate,
    duration: record.duration,
    message: record.message,
    status: "New",
    notes: "",
    created_at: new Date().toISOString(),
  });
}

export async function createEventInquiry(record) {
  await insertTabRow("event_inquiries", {
    id: record.id,
    full_name: record.fullName,
    company: record.company,
    email: record.email,
    phone: record.phone,
    designation: record.designation,
    event_type: record.eventType,
    attendees: record.attendees,
    preferred_date: record.preferredDate,
    location: record.location,
    duration: record.duration,
    budget_range: record.budgetRange,
    message: record.message,
    status: "New",
    notes: "",
    created_at: new Date().toISOString(),
  });
}

export async function createResourceApplication(record) {
  await insertTabRow("resource_applications", {
    id: record.id,
    full_name: record.fullName,
    email: record.email,
    mobile: record.mobile,
    current_location: record.currentLocation,
    current_designation: record.currentDesignation,
    current_organization: record.currentOrganization,
    total_experience: record.totalExperience,
    training_experience: record.trainingExperience,
    expertise: record.expertise,
    topics: record.topics,
    industries: record.industries,
    engagement_type: record.engagementType,
    training_mode: record.trainingMode,
    availability: record.availability,
    linkedin: record.linkedin,
    resume_file_name: record.resumeFileName,
    bio: record.bio,
    status: "Pending Review",
    notes: "",
    created_at: new Date().toISOString(),
  });
}

export async function updateSubmissionRow(tabName, id, patch) {
  await updateTabRowByKey(tabName, "id", id, patch);
}

export async function deleteSubmissionRow(tabName, id) {
  await deleteSingleTabRowByKey(tabName, "id", id);
}

// =========================================================================
// EXTERNAL CRM LEADS (IAM-attributed external outreach & notes)
// =========================================================================

function parseCrmNoteHistory(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function mapCrmLeadRow(row) {
  return {
    id: String(row.id),
    fullName: String(row.full_name ?? ""),
    company: String(row.company ?? ""),
    phone: String(row.phone ?? ""),
    email: String(row.email ?? ""),
    source: String(row.source || "External"),
    status: String(row.status || "New"),
    callStatus: String(row.call_status || "Not Called"),
    notes: String(row.notes ?? ""),
    noteHistory: parseCrmNoteHistory(row.note_history),
    createdById: String(row.created_by_id ?? ""),
    createdByName: String(row.created_by_name ?? ""),
    createdByEmail: String(row.created_by_email ?? ""),
    updatedByName: String(row.updated_by_name ?? ""),
    updatedByEmail: String(row.updated_by_email ?? ""),
    assignedToId: String(row.assigned_to_id ?? ""),
    assignedToName: String(row.assigned_to_name ?? ""),
    assignedToEmail: String(row.assigned_to_email ?? ""),
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || row.created_at || new Date().toISOString()),
  };
}

export function canUserAccessCrmLead(leadOrRow, user) {
  if (!user) return true;
  if (user.isRoot || user.roleName === "super_admin" || hasUserPermission(user, "iam:manage")) {
    return true;
  }
  const assignedEmail = String(
    leadOrRow?.assignedToEmail ?? leadOrRow?.assigned_to_email ?? ""
  )
    .trim()
    .toLowerCase();
  if (!assignedEmail) return true;
  return assignedEmail === String(user.email || "").trim().toLowerCase();
}

export async function findCrmLeadById(id) {
  const row = getCachedRows("crm_leads").find((r) => String(r.id) === String(id));
  return row ? mapCrmLeadRow(row) : null;
}

function buildCrmLeadRowObject(item, actorUser = null, { now = new Date().toISOString(), actionLabel = "Created lead" } = {}) {
  const actorName = String(actorUser?.fullName || actorUser?.email || "Admin Desk");
  const actorEmail = String(actorUser?.email || "admin@equation14.com");
  const actorId = String(actorUser?.id || "");
  const initialNote = String(item.notes || "").trim();
  const history = [
    {
      id: `note-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
      authorName: actorName,
      authorEmail: actorEmail,
      action: actionLabel,
      note: initialNote || `Added ${item.fullName} (${item.company || "External"})`,
      createdAt: now,
    },
  ];
  return {
    id: item.id,
    full_name: item.fullName,
    company: item.company || "",
    phone: item.phone || "",
    email: item.email || "",
    source: item.source || "External",
    status: item.status || "New",
    notes: initialNote,
    note_history: JSON.stringify(history),
    created_by_id: actorId,
    created_by_name: actorName,
    created_by_email: actorEmail,
    updated_by_name: actorName,
    updated_by_email: actorEmail,
    created_at: now,
    updated_at: now,
    call_status: item.callStatus || "Not Called",
    assigned_to_id: String(item.assignedToId || ""),
    assigned_to_name: String(item.assignedToName || ""),
    assigned_to_email: String(item.assignedToEmail || ""),
  };
}

export async function createCrmLeadRow(item, actorUser = null) {
  const rowObj = buildCrmLeadRowObject(item, actorUser);
  await insertTabRow("crm_leads", rowObj);
  return mapCrmLeadRow(rowObj);
}

export async function createCrmLeadsBulk(
  items,
  actorUser = null,
  { skipDuplicateEmails = true, fileName = "" } = {}
) {
  const now = new Date().toISOString();
  const existingRows = getCachedRows("crm_leads");
  const seenEmails = new Set(
    existingRows.map((r) => String(r.email || "").trim().toLowerCase()).filter(Boolean)
  );
  const existingIds = new Set(existingRows.map((r) => String(r.id || "")));

  const toInsert = [];
  const skipped = [];
  const actionLabel = fileName ? `Imported (${fileName})` : "Imported via Excel/CSV";

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const cleanEmail = String(item.email || "").trim().toLowerCase();

    if (skipDuplicateEmails && cleanEmail && seenEmails.has(cleanEmail)) {
      skipped.push({
        rowNumber: i + 1,
        fullName: item.fullName,
        email: item.email || "",
        reason: `Duplicate email (${item.email})`,
      });
      continue;
    }

    if (cleanEmail) seenEmails.add(cleanEmail);

    let id = String(item.id || "").trim();
    if (!id || existingIds.has(id)) {
      id = `CRM-${Date.now().toString(36).toUpperCase()}-${crypto
        .randomBytes(3)
        .toString("hex")
        .toUpperCase()}`;
    }
    existingIds.add(id);

    toInsert.push(
      buildCrmLeadRowObject(
        { ...item, id },
        actorUser,
        { now, actionLabel }
      )
    );
  }

  if (toInsert.length > 0) {
    await insertManyTabRows("crm_leads", toInsert);
  }

  return {
    created: toInsert.map(mapCrmLeadRow),
    skipped,
  };
}

export async function updateCrmLeadRow(id, patch, actorUser = null) {
  const existing = await findCrmLeadById(id);
  if (!existing) return null;

  const now = new Date().toISOString();
  const actorName = String(actorUser?.fullName || actorUser?.email || "Admin Desk");
  const actorEmail = String(actorUser?.email || "admin@equation14.com");
  const dbPatch = {
    updated_at: now,
    updated_by_name: actorName,
    updated_by_email: actorEmail,
  };

  const changeParts = [];
  if (patch.fullName !== undefined && patch.fullName !== existing.fullName) {
    dbPatch.full_name = patch.fullName;
    changeParts.push("name");
  }
  if (patch.company !== undefined && patch.company !== existing.company) {
    dbPatch.company = patch.company;
    changeParts.push("company");
  }
  if (patch.phone !== undefined && patch.phone !== existing.phone) {
    dbPatch.phone = patch.phone;
    changeParts.push("number");
  }
  if (patch.email !== undefined && patch.email !== existing.email) {
    dbPatch.email = patch.email;
    changeParts.push("email");
  }
  if (patch.source !== undefined && patch.source !== existing.source) {
    dbPatch.source = patch.source;
    changeParts.push(`source (${patch.source})`);
  }
  if (patch.status !== undefined && patch.status !== existing.status) {
    dbPatch.status = patch.status;
    changeParts.push(`status → ${patch.status}`);
  }
  if (patch.callStatus !== undefined && patch.callStatus !== existing.callStatus) {
    dbPatch.call_status = patch.callStatus;
    changeParts.push(`call → ${patch.callStatus}`);
  }
  if (patch.assignedToEmail !== undefined && patch.assignedToEmail !== existing.assignedToEmail) {
    dbPatch.assigned_to_id = String(patch.assignedToId || "");
    dbPatch.assigned_to_name = String(patch.assignedToName || "");
    dbPatch.assigned_to_email = String(patch.assignedToEmail || "");
    changeParts.push(
      patch.assignedToName || patch.assignedToEmail
        ? `assigned → ${patch.assignedToName || patch.assignedToEmail}`
        : "unassigned"
    );
  }

  const nextHistory = [...(existing.noteHistory || [])];
  const appendNoteText = typeof patch.appendNote === "string" ? patch.appendNote.trim() : "";
  const directNotesText = typeof patch.notes === "string" ? patch.notes.trim() : undefined;

  if (appendNoteText) {
    dbPatch.notes = appendNoteText;
    nextHistory.unshift({
      id: `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      authorName: actorName,
      authorEmail: actorEmail,
      action: changeParts.length > 0 ? `Note + ${changeParts.join(", ")}` : "Added note",
      note: appendNoteText,
      createdAt: now,
    });
  } else if (directNotesText !== undefined && directNotesText !== existing.notes) {
    dbPatch.notes = directNotesText;
    nextHistory.unshift({
      id: `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      authorName: actorName,
      authorEmail: actorEmail,
      action: changeParts.length > 0 ? `Edited notes & ${changeParts.join(", ")}` : "Updated note",
      note: directNotesText,
      createdAt: now,
    });
  } else if (changeParts.length > 0) {
    nextHistory.unshift({
      id: `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      authorName: actorName,
      authorEmail: actorEmail,
      action: `Updated ${changeParts.join(", ")}`,
      note: "",
      createdAt: now,
    });
  }

  dbPatch.note_history = JSON.stringify(nextHistory.slice(0, 60));
  await updateTabRowByKey("crm_leads", "id", id, dbPatch);
  return findCrmLeadById(id);
}

export async function deleteCrmLeadRow(id) {
  return deleteSingleTabRowByKey("crm_leads", "id", id);
}

export async function assignCrmLeadsBulk(leadIds, targetUser = null, actorUser = null) {
  const idSet = new Set((leadIds || []).map((id) => String(id)));
  if (idSet.size === 0) return { updatedCount: 0 };

  const now = new Date().toISOString();
  const actorName = String(actorUser?.fullName || actorUser?.email || "Admin Desk");
  const actorEmail = String(actorUser?.email || "admin@equation14.com");
  const assigneeId = String(targetUser?.id || "");
  const assigneeName = String(targetUser?.fullName || targetUser?.email || "");
  const assigneeEmail = String(targetUser?.email || "");
  const actionLabel = assigneeEmail ? `Assigned to ${assigneeName}` : "Unassigned lead";

  const rows = [...getCachedRows("crm_leads")];
  let updatedCount = 0;

  const nextRows = rows.map((row) => {
    if (!idSet.has(String(row.id))) return row;
    updatedCount += 1;
    const prevHistory = parseCrmNoteHistory(row.note_history);
    const nextHistory = [
      {
        id: `note-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`,
        authorName: actorName,
        authorEmail: actorEmail,
        action: actionLabel,
        note: "",
        createdAt: now,
      },
      ...prevHistory,
    ].slice(0, 60);

    return {
      ...row,
      assigned_to_id: assigneeId,
      assigned_to_name: assigneeName,
      assigned_to_email: assigneeEmail,
      updated_by_name: actorName,
      updated_by_email: actorEmail,
      updated_at: now,
      note_history: JSON.stringify(nextHistory),
    };
  });

  if (updatedCount > 0) {
    await replaceAllTabRows("crm_leads", nextRows);
  }
  return { updatedCount };
}

// =========================================================================
// CATALOG & SITE CONTENT & SETTINGS
// =========================================================================

export async function createCatalogItemRow(item) {
  await insertTabRow("catalog_items", {
    id: item.id,
    division: item.division,
    code: item.code,
    title: item.title,
    track_or_category: item.trackOrCategory,
    format_or_scope: item.formatOrScope,
    summary: item.summary,
    featured: item.featured ? "1" : "0",
    status: item.status,
    created_at: new Date().toISOString(),
  });
}

export async function updateCatalogItemRow(id, patch) {
  const dbPatch = {};
  if (patch.division !== undefined) dbPatch.division = patch.division;
  if (patch.code !== undefined) dbPatch.code = patch.code;
  if (patch.title !== undefined) dbPatch.title = patch.title;
  if (patch.trackOrCategory !== undefined) dbPatch.track_or_category = patch.trackOrCategory;
  if (patch.formatOrScope !== undefined) dbPatch.format_or_scope = patch.formatOrScope;
  if (patch.summary !== undefined) dbPatch.summary = patch.summary;
  if (patch.status !== undefined) dbPatch.status = patch.status;
  if (patch.featured !== undefined) dbPatch.featured = patch.featured ? "1" : "0";
  await updateTabRowByKey("catalog_items", "id", id, dbPatch);
}

export async function deleteCatalogItemRow(id) {
  await deleteSingleTabRowByKey("catalog_items", "id", id);
}

function parseDocsGallery(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapDocsRow(r) {
  return {
    id: String(r.id),
    category: String(r.category || "Article"),
    slug: String(r.slug || ""),
    title: String(r.title || ""),
    summary: String(r.summary || ""),
    content: String(r.content || ""),
    author: String(r.author || "EQ14 Editorial Desk"),
    tag: String(r.tag || ""),
    coverImageUrl: String(r.cover_image_url || ""),
    coverPosition: String(r.cover_position || "top-banner"),
    galleryImages: parseDocsGallery(r.gallery_images),
    publishedDate: String(r.published_date || ""),
    featured: boolFlag(r.featured),
    showInUpdates:
      r.show_in_updates === "" || r.show_in_updates === undefined
        ? true
        : boolFlag(r.show_in_updates),
    status: String(r.status || "Draft"),
    createdAt: String(r.created_at || new Date().toISOString()),
    updatedAt: String(r.updated_at || r.created_at || new Date().toISOString()),
  };
}

function sortDocsRows(rows) {
  return [...rows].sort((a, b) => {
    const dateDiff = String(b.published_date || "").localeCompare(String(a.published_date || ""));
    if (dateDiff !== 0) return dateDiff;
    return String(b.created_at || "").localeCompare(String(a.created_at || ""));
  });
}

export async function findDocsItemById(id) {
  const row = getCachedRows("docs_items").find((r) => String(r.id) === String(id));
  return row ? mapDocsRow(row) : null;
}

export async function createDocsItemRow(item) {
  const now = new Date().toISOString();
  const rowObj = {
    id: item.id,
    category: item.category,
    slug: item.slug,
    title: item.title,
    summary: item.summary,
    content: item.content,
    author: item.author,
    tag: item.tag,
    cover_image_url: item.coverImageUrl || "",
    published_date: item.publishedDate || now.slice(0, 10),
    featured: item.featured ? "1" : "0",
    show_in_updates: item.showInUpdates !== false ? "1" : "0",
    status: item.status,
    created_at: now,
    updated_at: now,
    cover_position: item.coverPosition || "top-banner",
    gallery_images: JSON.stringify(Array.isArray(item.galleryImages) ? item.galleryImages : []),
  };
  await insertTabRow("docs_items", rowObj);
  return mapDocsRow(rowObj);
}

export async function updateDocsItemRow(id, patch) {
  const dbPatch = { updated_at: new Date().toISOString() };
  if (patch.category !== undefined) dbPatch.category = patch.category;
  if (patch.slug !== undefined) dbPatch.slug = patch.slug;
  if (patch.title !== undefined) dbPatch.title = patch.title;
  if (patch.summary !== undefined) dbPatch.summary = patch.summary;
  if (patch.content !== undefined) dbPatch.content = patch.content;
  if (patch.author !== undefined) dbPatch.author = patch.author;
  if (patch.tag !== undefined) dbPatch.tag = patch.tag;
  if (patch.coverImageUrl !== undefined) dbPatch.cover_image_url = patch.coverImageUrl;
  if (patch.coverPosition !== undefined) dbPatch.cover_position = patch.coverPosition;
  if (patch.galleryImages !== undefined) {
    dbPatch.gallery_images = JSON.stringify(
      Array.isArray(patch.galleryImages) ? patch.galleryImages : []
    );
  }
  if (patch.publishedDate !== undefined) dbPatch.published_date = patch.publishedDate;
  if (patch.featured !== undefined) dbPatch.featured = patch.featured ? "1" : "0";
  if (patch.showInUpdates !== undefined) dbPatch.show_in_updates = patch.showInUpdates ? "1" : "0";
  if (patch.status !== undefined) dbPatch.status = patch.status;
  await updateTabRowByKey("docs_items", "id", id, dbPatch);
  return findDocsItemById(id);
}

export async function deleteDocsItemRow(id) {
  await deleteSingleTabRowByKey("docs_items", "id", id);
}

export async function saveSiteContentSections(sectionsObj) {
  const now = new Date().toISOString();
  const requireRemote = Boolean(process.env.GOOGLE_SPREADSHEET_ID);
  for (const [key, payload] of Object.entries(sectionsObj)) {
    const encoded = encodeChunkedPayload(JSON.stringify(payload));
    await upsertTabRow(
      "site_content",
      "section_key",
      {
        section_key: key,
        ...encoded,
        updated_at: now,
      },
      { requireRemote }
    );
  }

  // Keep site_builder aligned if /content updates Hero, About, or Contact.
  const existingBuilder = parseSiteBuilderRow(getCachedRows("site_content"));
  if (existingBuilder && Object.keys(existingBuilder).length > 0) {
    const nextBuilder = { ...existingBuilder };
    if (sectionsObj.hero) {
      const prevHero = (existingBuilder.heroContent && typeof existingBuilder.heroContent === "object")
        ? existingBuilder.heroContent
        : {};
      nextBuilder.heroContent = {
        ...prevHero,
        headlineLines: sectionsObj.hero.headlineLines ?? prevHero.headlineLines,
        supportingCopy: sectionsObj.hero.supportingCopy ?? prevHero.supportingCopy,
        primaryCta: {
          ...(prevHero.primaryCta || {}),
          label: sectionsObj.hero.primaryCtaLabel ?? prevHero.primaryCta?.label,
        },
        secondaryCta: {
          ...(prevHero.secondaryCta || {}),
          label: sectionsObj.hero.secondaryCtaLabel ?? prevHero.secondaryCta?.label,
        },
      };
    }
    if (sectionsObj.about) {
      const prevUi = (existingBuilder.ui && typeof existingBuilder.ui === "object") ? existingBuilder.ui : {};
      const prevAboutUi = (prevUi.aboutSection && typeof prevUi.aboutSection === "object") ? prevUi.aboutSection : {};
      nextBuilder.ui = {
        ...prevUi,
        aboutSection: {
          ...prevAboutUi,
          eyebrow: sectionsObj.about.eyebrow ?? prevAboutUi.eyebrow,
          heading: sectionsObj.about.title ?? prevAboutUi.heading,
          updatesHeading: sectionsObj.about.updatesHeading ?? prevAboutUi.updatesHeading,
        },
      };
      if (Array.isArray(sectionsObj.about.statementParagraphs)) {
        const prevCfg = (existingBuilder.siteConfig && typeof existingBuilder.siteConfig === "object")
          ? existingBuilder.siteConfig
          : {};
        nextBuilder.siteConfig = {
          ...prevCfg,
          brandStatementParagraphs: sectionsObj.about.statementParagraphs,
        };
      }
    }
    if (sectionsObj.contact) {
      const prevCfg = (existingBuilder.siteConfig && typeof existingBuilder.siteConfig === "object")
        ? existingBuilder.siteConfig
        : {};
      nextBuilder.siteConfig = {
        ...prevCfg,
        contact: {
          ...(prevCfg.contact || {}),
          emailPlaceholder: sectionsObj.contact.email ?? prevCfg.contact?.emailPlaceholder,
          phonePlaceholder: sectionsObj.contact.phone ?? prevCfg.contact?.phonePlaceholder,
          locationPlaceholder: sectionsObj.contact.address ?? prevCfg.contact?.locationPlaceholder,
        },
      };
    }
    const encodedBuilder = encodeChunkedPayload(JSON.stringify(nextBuilder));
    await upsertTabRow(
      "site_content",
      "section_key",
      {
        section_key: "site_builder",
        ...encodedBuilder,
        updated_at: now,
      },
      { requireRemote }
    );
  }
}

export function parseEmailConfig(rawValue, includeSecrets = true) {
  const str = String(rawValue ?? "").trim();
  if (!str) return undefined;
  try {
    const parsed = JSON.parse(str);
    if (!parsed || typeof parsed !== "object") return undefined;
    const mode = parsed.mode === "oauth" ? "oauth" : "smtp";
    const rate = Number(parsed.rateLimitSeconds);
    const rateLimitSeconds =
      Number.isFinite(rate) && rate >= 1 && rate <= 60 ? Math.round(rate) : 20;

    const smtpRaw = parsed.smtp && typeof parsed.smtp === "object" ? parsed.smtp : undefined;
    const oauthRaw = parsed.oauth && typeof parsed.oauth === "object" ? parsed.oauth : undefined;

    return {
      mode,
      rateLimitSeconds,
      ...(smtpRaw
        ? {
            smtp: {
              host: normalizeSmtpHost(smtpRaw.host || ""),
              port: Number(smtpRaw.port || 465),
              secure: smtpRaw.secure !== false,
              username: String(smtpRaw.username || ""),
              password: includeSecrets ? String(smtpRaw.password || "") : "",
              fromName: String(smtpRaw.fromName || ""),
              fromEmail: String(smtpRaw.fromEmail || ""),
              imapHost: normalizeImapHostInput(smtpRaw.imapHost || ""),
              imapPort: Number(smtpRaw.imapPort || 993),
            },
          }
        : {}),
      ...(oauthRaw
        ? {
            oauth: {
              provider:
                oauthRaw.provider === "google" || oauthRaw.provider === "other"
                  ? oauthRaw.provider
                  : "zoho",
              clientId: String(oauthRaw.clientId || ""),
              clientSecret: includeSecrets ? String(oauthRaw.clientSecret || "") : "",
              redirectUri: String(oauthRaw.redirectUri || ""),
              refreshToken: includeSecrets ? String(oauthRaw.refreshToken || "") : "",
              fromEmail: String(oauthRaw.fromEmail || ""),
              fromName: String(oauthRaw.fromName || ""),
            },
          }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function getStoredEmailConfig() {
  const settingsRow = getCachedRows("admin_settings")[0] || null;
  const emailConfig = settingsRow ? parseEmailConfig(settingsRow.email_config, true) : undefined;
  return {
    contactEmail: String(settingsRow?.contact_email || DEFAULT_SETTINGS.contactEmail),
    emailConfig,
  };
}

export async function saveAdminSettings(body) {
  const existingRow = getCachedRows("admin_settings")[0] || null;
  const existingConfig = parseEmailConfig(existingRow?.email_config, true);

  let serializedEmailConfig = existingRow?.email_config ? String(existingRow.email_config) : "";
  if (body.emailConfig !== undefined) {
    const incoming = body.emailConfig || {};
    const merged = {
      mode: incoming.mode === "oauth" ? "oauth" : "smtp",
      rateLimitSeconds:
        Number.isFinite(Number(incoming.rateLimitSeconds))
          ? Math.max(1, Math.min(60, Math.round(Number(incoming.rateLimitSeconds))))
          : existingConfig?.rateLimitSeconds ?? 20,
      smtp: incoming.smtp
        ? {
            host: normalizeSmtpHost(incoming.smtp.host ?? existingConfig?.smtp?.host ?? ""),
            port: Number(incoming.smtp.port ?? existingConfig?.smtp?.port ?? 465),
            secure: incoming.smtp.secure !== false,
            username: String(incoming.smtp.username ?? existingConfig?.smtp?.username ?? "").trim(),
            password:
              incoming.smtp.password !== undefined
                ? String(incoming.smtp.password)
                : String(existingConfig?.smtp?.password ?? ""),
            fromName: String(incoming.smtp.fromName ?? existingConfig?.smtp?.fromName ?? "").trim(),
            fromEmail: String(incoming.smtp.fromEmail ?? existingConfig?.smtp?.fromEmail ?? "").trim(),
            imapHost: normalizeImapHostInput(
              incoming.smtp.imapHost ?? existingConfig?.smtp?.imapHost ?? ""
            ),
            imapPort: Number(incoming.smtp.imapPort ?? existingConfig?.smtp?.imapPort ?? 993),
          }
        : existingConfig?.smtp,
      oauth: incoming.oauth
        ? {
            provider: incoming.oauth.provider || existingConfig?.oauth?.provider || "zoho",
            clientId: String(incoming.oauth.clientId ?? existingConfig?.oauth?.clientId ?? "").trim(),
            clientSecret:
              incoming.oauth.clientSecret !== undefined
                ? String(incoming.oauth.clientSecret)
                : String(existingConfig?.oauth?.clientSecret ?? ""),
            redirectUri: String(incoming.oauth.redirectUri ?? existingConfig?.oauth?.redirectUri ?? "").trim(),
            refreshToken:
              incoming.oauth.refreshToken !== undefined
                ? String(incoming.oauth.refreshToken)
                : String(existingConfig?.oauth?.refreshToken ?? ""),
            fromEmail: String(incoming.oauth.fromEmail ?? existingConfig?.oauth?.fromEmail ?? "").trim(),
            fromName: String(incoming.oauth.fromName ?? existingConfig?.oauth?.fromName ?? "").trim(),
          }
        : existingConfig?.oauth,
    };
    serializedEmailConfig = JSON.stringify(merged);
  }

  await upsertTabRow("admin_settings", "id", {
    id: "1",
    contact_email: body.contactEmail,
    webhook_endpoint: body.webhookEndpoint,
    enable_honeypot: body.enableHoneypot ? "1" : "0",
    rate_limit_seconds: String(body.rateLimitSeconds),
    maintenance_banner: body.maintenanceBanner ? "1" : "0",
    maintenance_message: body.maintenanceMessage,
    email_config: serializedEmailConfig,
  });
}

// =========================================================================
// VISITOR TELEMETRY & SEO ATTRIBUTION
// =========================================================================

export async function recordVisitorHit(
  _store,
  {
    sessionId,
    viewId,
    pagePath,
    pageTitle,
    referrer,
    timeSpentSeconds,
    consentGiven,
    ipAddress,
    country,
    city,
    deviceType,
    browser,
    os,
    userAgent,
    utmSource = "",
    utmMedium = "",
    utmCampaign = "",
    utmTerm = "",
    searchQuery = "",
  }
) {
  const nowIso = new Date().toISOString();

  await upsertTabRow(
    "visitor_page_views",
    "id",
    {
      id: viewId,
      session_id: sessionId,
      page_path: pagePath,
      page_title: pageTitle,
      time_spent_seconds: String(timeSpentSeconds),
      viewed_at: nowIso,
    },
    { deferSheetSync: true }
  );

  const sessionViews = getCachedRows("visitor_page_views").filter(
    (v) => String(v.session_id) === String(sessionId)
  );
  const pageCount = Math.max(1, sessionViews.length);
  const totalTime = sessionViews.reduce(
    (sum, v) => sum + Number(v.time_spent_seconds || 0),
    0
  );

  const existingSession = getCachedRows("visitor_sessions").find(
    (s) => String(s.session_id) === String(sessionId)
  );

  await upsertTabRow(
    "visitor_sessions",
    "session_id",
    {
      session_id: sessionId,
      ip_address:
        ipAddress && ipAddress !== "unknown"
          ? ipAddress
          : existingSession?.ip_address || ipAddress,
      country: country || existingSession?.country || "",
      city: city || existingSession?.city || "",
      device_type: existingSession?.device_type || deviceType,
      browser: existingSession?.browser || browser,
      os: existingSession?.os || os,
      user_agent: existingSession?.user_agent || userAgent,
      referrer: existingSession?.referrer || referrer,
      landing_page: existingSession?.landing_page || pagePath,
      last_page: pagePath,
      page_count: String(pageCount),
      total_time_seconds: String(totalTime),
      lead_id: existingSession?.lead_id || "",
      lead_type: existingSession?.lead_type || "",
      lead_name: existingSession?.lead_name || "",
      lead_email: existingSession?.lead_email || "",
      lead_phone: existingSession?.lead_phone || "",
      lead_company: existingSession?.lead_company || "",
      consent_given: consentGiven ? "1" : "0",
      first_seen_at: existingSession?.first_seen_at || nowIso,
      last_seen_at: nowIso,
      utm_source: existingSession?.utm_source || utmSource,
      utm_medium: existingSession?.utm_medium || utmMedium,
      utm_campaign: existingSession?.utm_campaign || utmCampaign,
      utm_term: existingSession?.utm_term || utmTerm,
      search_query: existingSession?.search_query || searchQuery,
    },
    { deferSheetSync: true }
  );

  const capturedTerm = (searchQuery || utmTerm || "").trim().slice(0, 200);
  if (capturedTerm && timeSpentSeconds === 0) {
    const cleanPath = normalizePagePath(pagePath);
    const metricId = `kw-live-${Buffer.from(`${cleanPath}::${capturedTerm.toLowerCase()}`)
      .toString("base64url")
      .slice(0, 48)}`;
    const existingMetric = getCachedRows("seo_keyword_metrics").find(
      (m) => String(m.id) === metricId
    );
    await upsertTabRow(
      "seo_keyword_metrics",
      "id",
      {
        id: metricId,
        keyword: capturedTerm,
        page_path: cleanPath,
        source: searchQuery ? "referrer" : "utm",
        impressions: String(Number(existingMetric?.impressions || 0) + 1),
        clicks: String(Number(existingMetric?.clicks || 0) + 1),
        avg_position: existingMetric?.avg_position || "",
        ctr: "1",
        last_seen_at: nowIso,
        updated_at: nowIso,
      },
      { deferSheetSync: true }
    );
  }
}

export async function linkVisitorLead(_store, sessionId, lead) {
  if (!sessionId) return;
  await updateTabRowByKey("visitor_sessions", "session_id", sessionId, {
    lead_id: String(lead.id || "").slice(0, 32),
    lead_type: String(lead.leadType || "").slice(0, 32),
    lead_name: String(lead.fullName || "").slice(0, 160),
    lead_email: String(lead.email || "").slice(0, 254),
    lead_phone: String(lead.phone || "").slice(0, 32),
    lead_company: String(lead.company || "").slice(0, 160),
    last_seen_at: new Date().toISOString(),
  });
}

export async function deleteVisitorSessionById(sessionId) {
  await deleteTabRowsWhere("visitor_page_views", (v) => String(v.session_id) === String(sessionId));
  await deleteTabRowsWhere("visitor_sessions", (s) => String(s.session_id) === String(sessionId));
}

export async function clearAllVisitorTelemetry() {
  await replaceAllTabRows("visitor_page_views", []);
  await replaceAllTabRows("visitor_sessions", []);
}

// =========================================================================
// SEO, AEO & GEO CONFIG + INSIGHTS
// =========================================================================

function parseSiteContentRows(rows) {
  const result = {
    hero: DEFAULT_SITE_CONTENT.hero,
    about: DEFAULT_SITE_CONTENT.about,
    contact: DEFAULT_SITE_CONTENT.contact,
  };
  for (const row of rows) {
    try {
      const key = String(row.section_key);
      if (key !== "hero" && key !== "about" && key !== "contact") continue;
      const parsed = JSON.parse(decodeChunkedPayload(row));
      if (parsed) {
        result[key] = key === "about" ? { ...DEFAULT_SITE_CONTENT.about, ...parsed } : parsed;
      }
    } catch {
      // Keep default fallback
    }
  }
  return result;
}

function parseSeoConfigRow(rows) {
  for (const row of rows) {
    if (String(row.section_key) === "seo_config") {
      try {
        return normalizeSeoConfig(JSON.parse(decodeChunkedPayload(row)));
      } catch {
        return DEFAULT_SEO_CONFIG;
      }
    }
  }
  return DEFAULT_SEO_CONFIG;
}

export async function getSeoConfig() {
  await ensureDatabaseReady();
  return parseSeoConfigRow(getCachedRows("site_content"));
}

function parseSiteBuilderRow(rows) {
  for (const row of rows) {
    if (String(row.section_key) === "site_builder") {
      try {
        const parsed = JSON.parse(decodeChunkedPayload(row));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
  }
  return {};
}

export async function getSiteBuilderConfig() {
  await ensureDatabaseReady();
  return parseSiteBuilderRow(getCachedRows("site_content"));
}

export async function saveSiteBuilderConfig(_store, config) {
  const now = new Date().toISOString();
  const requireRemote = Boolean(process.env.GOOGLE_SPREADSHEET_ID);
  const encoded = encodeChunkedPayload(JSON.stringify(config));
  await upsertTabRow(
    "site_content",
    "section_key",
    {
      section_key: "site_builder",
      ...encoded,
      updated_at: now,
    },
    { requireRemote }
  );

  // Mirror Hero, About, and Contact overrides back into site_content so both views match.
  const currentContent = parseSiteContentRows(getCachedRows("site_content"));
  const syncedSections = {};
  if (config.heroContent && typeof config.heroContent === "object") {
    syncedSections.hero = {
      ...currentContent.hero,
      headlineLines: Array.isArray(config.heroContent.headlineLines)
        ? config.heroContent.headlineLines
        : currentContent.hero.headlineLines,
      supportingCopy: config.heroContent.supportingCopy ?? currentContent.hero.supportingCopy,
      primaryCtaLabel: config.heroContent.primaryCta?.label ?? currentContent.hero.primaryCtaLabel,
      secondaryCtaLabel: config.heroContent.secondaryCta?.label ?? currentContent.hero.secondaryCtaLabel,
    };
  }
  const aboutUi = config.ui?.aboutSection;
  const statementParagraphs = config.siteConfig?.brandStatementParagraphs;
  if (
    (aboutUi && typeof aboutUi === "object") ||
    Array.isArray(statementParagraphs)
  ) {
    syncedSections.about = {
      ...currentContent.about,
      ...(aboutUi?.eyebrow !== undefined ? { eyebrow: aboutUi.eyebrow } : {}),
      ...(aboutUi?.heading !== undefined ? { title: aboutUi.heading } : {}),
      ...(aboutUi?.updatesHeading !== undefined ? { updatesHeading: aboutUi.updatesHeading } : {}),
      ...(Array.isArray(statementParagraphs) ? { statementParagraphs } : {}),
    };
  }
  const contactCfg = config.siteConfig?.contact;
  if (contactCfg && typeof contactCfg === "object") {
    syncedSections.contact = {
      ...currentContent.contact,
      ...(contactCfg.emailPlaceholder !== undefined ? { email: contactCfg.emailPlaceholder } : {}),
      ...(contactCfg.phonePlaceholder !== undefined ? { phone: contactCfg.phonePlaceholder } : {}),
      ...(contactCfg.locationPlaceholder !== undefined ? { address: contactCfg.locationPlaceholder } : {}),
    };
  }
  for (const [key, payload] of Object.entries(syncedSections)) {
    const sectionEncoded = encodeChunkedPayload(JSON.stringify(payload));
    await upsertTabRow(
      "site_content",
      "section_key",
      {
        section_key: key,
        ...sectionEncoded,
        updated_at: now,
      },
      { requireRemote }
    );
  }
  return config;
}

export async function saveSeoConfig(_store, seoConfig) {
  const normalized = normalizeSeoConfig(seoConfig);
  const encoded = encodeChunkedPayload(JSON.stringify(normalized));
  const requireRemote = Boolean(process.env.GOOGLE_SPREADSHEET_ID);
  await upsertTabRow(
    "site_content",
    "section_key",
    {
      section_key: "seo_config",
      ...encoded,
      updated_at: new Date().toISOString(),
    },
    { requireRemote }
  );
  return normalized;
}

export async function upsertKeywordMetrics(_store, rows, replaceGsc = false) {
  await ensureDatabaseReady();
  const existing = replaceGsc
    ? getCachedRows("seo_keyword_metrics").filter((r) => String(r.source) !== "gsc")
    : [...getCachedRows("seo_keyword_metrics")];

  const byId = new Map(existing.map((r) => [String(r.id), r]));
  const nowIso = new Date().toISOString();
  let count = 0;

  for (const item of rows) {
    const keyword = String(item.keyword || "").trim().slice(0, 200);
    if (!keyword) continue;
    const pagePath = normalizePagePath(item.pagePath || "/");
    const source = item.source === "utm" || item.source === "referrer" ? item.source : "gsc";
    const id = `kw-${source}-${Buffer.from(`${pagePath}::${keyword.toLowerCase()}`)
      .toString("base64url")
      .slice(0, 48)}`;
    const impressions = Math.max(0, Math.round(Number(item.impressions || 0)));
    const clicks = Math.max(0, Math.round(Number(item.clicks || 0)));
    const position =
      item.position !== null && item.position !== undefined && Number.isFinite(Number(item.position))
        ? Number(Number(item.position).toFixed(2))
        : null;
    const ctr =
      Number.isFinite(Number(item.ctr)) && Number(item.ctr) > 0
        ? Number(Number(item.ctr).toFixed(4))
        : impressions > 0
          ? Number((clicks / impressions).toFixed(4))
          : 0;

    byId.set(id, {
      id,
      keyword,
      page_path: pagePath,
      source,
      impressions: String(impressions),
      clicks: String(clicks),
      avg_position: position !== null ? String(position) : "",
      ctr: String(ctr),
      last_seen_at: nowIso,
      updated_at: nowIso,
    });
    count += 1;
  }

  await replaceAllTabRows("seo_keyword_metrics", [...byId.values()]);
  return count;
}

function classifyReferrerChannel(rawRef) {
  const ref = String(rawRef || "").trim().toLowerCase();
  if (!ref || ref === "direct") return "Direct";
  if (ref.includes("perplexity.ai")) return "Perplexity AI (GEO)";
  if (ref.includes("chatgpt.com") || ref.includes("chat.openai.com")) return "ChatGPT Search (GEO)";
  if (ref.includes("claude.ai")) return "Claude (GEO)";
  if (ref.includes("gemini.google") || ref.includes("bard.google")) return "Gemini (GEO)";
  if (ref.includes("google.")) return "Google Search (SEO)";
  if (ref.includes("bing.com")) return "Bing Search (SEO)";
  if (ref.includes("duckduckgo.com")) return "DuckDuckGo (SEO)";
  if (ref.includes("linkedin.com") || ref.includes("lnkd.in")) return "LinkedIn";
  if (ref.includes("whatsapp") || ref.includes("wa.me")) return "WhatsApp";
  return "Referral / Other";
}

async function saveSnapshotSection(sectionKey, data) {
  const requireRemote = Boolean(process.env.GOOGLE_SPREADSHEET_ID);
  const encoded = encodeChunkedPayload(JSON.stringify(data));
  await upsertTabRow(
    "site_content",
    "section_key",
    {
      section_key: sectionKey,
      ...encoded,
      updated_at: new Date().toISOString(),
    },
    { requireRemote }
  );
  return data;
}

function parseSnapshotSection(rows, sectionKey) {
  for (const row of rows) {
    if (String(row.section_key) === sectionKey) {
      try {
        const parsed = JSON.parse(decodeChunkedPayload(row));
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function saveGa4Insights(_store, ga4Data) {
  return saveSnapshotSection("ga4_insights", ga4Data);
}

export function parseGa4InsightsRow(rows) {
  return parseSnapshotSection(rows, "ga4_insights");
}

export async function saveGscInsights(_store, gscData) {
  return saveSnapshotSection("gsc_insights", gscData);
}

export function parseGscInsightsRow(rows) {
  return parseSnapshotSection(rows, "gsc_insights");
}

export async function fetchSeoInsights() {
  const metricRows = [...getCachedRows("seo_keyword_metrics")].sort(
    (a, b) =>
      Number(b.clicks || 0) - Number(a.clicks || 0) ||
      Number(b.impressions || 0) - Number(a.impressions || 0)
  );
  const sessionRows = [...getCachedRows("visitor_sessions")].slice(-1000).reverse();
  const pageViewRows = [...getCachedRows("visitor_page_views")].slice(-3000).reverse();

  const channelMap = new Map();
  const landingLeadMap = new Map();
  const capturedQueriesMap = new Map();
  const countryMap = new Map();
  const dailySessionMap = new Map();
  const deviceMap = new Map();
  const browserMap = new Map();
  const cityMap = new Map();
  const hourMap = new Map();
  const botMap = new Map();
  const istHourFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    hour12: false,
  });

  for (const s of sessionRows) {
    const channel = classifyReferrerChannel(s.referrer);
    const entry = channelMap.get(channel) || { channel, sessions: 0, leads: 0 };
    entry.sessions += 1;
    if (s.lead_id) entry.leads += 1;
    channelMap.set(channel, entry);

    const countryName = String(s.country || "").trim() || "Unknown";
    const cityName = String(s.city || "").trim();
    const countryEntry = countryMap.get(countryName) || {
      country: countryName,
      sessions: 0,
      leads: 0,
      cities: new Map(),
    };
    countryEntry.sessions += 1;
    if (s.lead_id) countryEntry.leads += 1;
    if (cityName) {
      countryEntry.cities.set(cityName, (countryEntry.cities.get(cityName) || 0) + 1);
      const cityKey = `${cityName}::${countryName}`;
      const cityEntry = cityMap.get(cityKey) || {
        city: cityName,
        country: countryName,
        sessions: 0,
        leads: 0,
      };
      cityEntry.sessions += 1;
      if (s.lead_id) cityEntry.leads += 1;
      cityMap.set(cityKey, cityEntry);
    }
    countryMap.set(countryName, countryEntry);

    const deviceName = String(s.device_type || "").trim() || "Desktop";
    const devEntry = deviceMap.get(deviceName) || { device: deviceName, sessions: 0, leads: 0 };
    devEntry.sessions += 1;
    if (s.lead_id) devEntry.leads += 1;
    deviceMap.set(deviceName, devEntry);

    const browserName = String(s.browser || "").trim() || "Other";
    browserMap.set(browserName, (browserMap.get(browserName) || 0) + 1);

    const uaRaw = String(s.user_agent || "");
    const uaLower = uaRaw.toLowerCase();
    let botName = "";
    let botCat = "automation";
    if (uaLower.includes("gptbot")) { botName = "GPTBot"; botCat = "ai"; }
    else if (uaLower.includes("oai-searchbot")) { botName = "OAI-SearchBot"; botCat = "ai"; }
    else if (uaLower.includes("chatgpt-user")) { botName = "ChatGPT-User"; botCat = "ai"; }
    else if (uaLower.includes("perplexitybot")) { botName = "PerplexityBot"; botCat = "ai"; }
    else if (uaLower.includes("claudebot") || uaLower.includes("claude-")) { botName = "ClaudeBot"; botCat = "ai"; }
    else if (uaLower.includes("google-extended")) { botName = "Google-Extended"; botCat = "ai"; }
    else if (uaLower.includes("googlebot")) { botName = "Googlebot"; botCat = "search"; }
    else if (uaLower.includes("bingbot")) { botName = "Bingbot"; botCat = "search"; }
    else if (uaLower.includes("applebot")) { botName = "Applebot"; botCat = "search"; }
    else if (uaLower.includes("headless") || uaLower.includes("curl") || uaLower.includes("python")) {
      botName = "Automated / Headless";
      botCat = "automation";
    } else if (deviceName.toLowerCase() === "bot") {
      botName = "Crawler / Bot";
      botCat = "automation";
    }
    if (botName) {
      const prevBot = botMap.get(botName) || { bot: botName, hits: 0, category: botCat };
      prevBot.hits += 1;
      botMap.set(botName, prevBot);
    }

    const seenDate = new Date(s.first_seen_at || s.last_seen_at || "");
    if (!Number.isNaN(seenDate.getTime())) {
      const hr = Number.parseInt(istHourFmt.format(seenDate), 10) % 24;
      if (Number.isFinite(hr)) {
        hourMap.set(hr, (hourMap.get(hr) || 0) + 1);
      }
    }

    const dayKey = toIstDateKey(s.first_seen_at || s.last_seen_at);
    if (dayKey) {
      const dayEntry = dailySessionMap.get(dayKey) || { sessions: 0, leads: 0 };
      dayEntry.sessions += 1;
      if (s.lead_id) dayEntry.leads += 1;
      dailySessionMap.set(dayKey, dayEntry);
    }

    const lp = normalizePagePath(s.landing_page || "/");
    if (s.lead_id) {
      landingLeadMap.set(lp, (landingLeadMap.get(lp) || 0) + 1);
    }

    const q = String(s.search_query || s.utm_term || "").trim();
    if (q) {
      const qKey = `${lp}::${q.toLowerCase()}`;
      const existingQ = capturedQueriesMap.get(qKey) || {
        query: q,
        pagePath: lp,
        source: s.search_query ? "Search Referrer" : `UTM (${s.utm_source || "term"})`,
        hits: 0,
        leads: 0,
      };
      existingQ.hits += 1;
      if (s.lead_id) existingQ.leads += 1;
      capturedQueriesMap.set(qKey, existingQ);
    }
  }

  const countryBreakdown = [...countryMap.values()]
    .map((c) => {
      let topCity = "";
      let topCityCount = 0;
      for (const [city, count] of c.cities.entries()) {
        if (count > topCityCount) {
          topCityCount = count;
          topCity = city;
        }
      }
      return {
        country: c.country,
        sessions: c.sessions,
        leads: c.leads,
        topCity,
      };
    })
    .sort((a, b) => b.sessions - a.sessions || b.leads - a.leads);

  const dayLabelFmt = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
  });
  const dailySessions = [];
  const nowMs = Date.now();
  for (let offset = 13; offset >= 0; offset -= 1) {
    const d = new Date(nowMs - offset * 24 * 60 * 60 * 1000);
    const dateKey = toIstDateKey(d);
    const counts = dailySessionMap.get(dateKey) || { sessions: 0, leads: 0 };
    dailySessions.push({
      dateKey,
      label: dayLabelFmt.format(d),
      sessions: counts.sessions,
      leads: counts.leads,
    });
  }

  const pageMap = new Map();
  for (const pv of pageViewRows) {
    const path = normalizePagePath(pv.page_path || "/");
    const row = pageMap.get(path) || { pagePath: path, views: 0, totalTimeSeconds: 0, leads: 0 };
    row.views += 1;
    row.totalTimeSeconds += Number(pv.time_spent_seconds || 0);
    row.leads = landingLeadMap.get(path) || 0;
    pageMap.set(path, row);
  }

  const hourlyActivity = [];
  for (let hr = 0; hr < 24; hr += 1) {
    hourlyActivity.push({
      hour: hr,
      label: `${String(hr).padStart(2, "0")}:00`,
      sessions: hourMap.get(hr) || 0,
    });
  }

  return {
    keywordMetrics: metricRows.slice(0, 300).map((r) => ({
      id: String(r.id),
      keyword: String(r.keyword),
      pagePath: String(r.page_path),
      source: String(r.source),
      impressions: Number(r.impressions || 0),
      clicks: Number(r.clicks || 0),
      position: r.avg_position ? Number(r.avg_position) : null,
      ctr: Number(r.ctr || 0),
      lastSeenAt: r.last_seen_at || new Date().toISOString(),
    })),
    referrerBreakdown: [...channelMap.values()].sort((a, b) => b.sessions - a.sessions),
    countryBreakdown,
    cityBreakdown: [...cityMap.values()].sort((a, b) => b.sessions - a.sessions || b.leads - a.leads).slice(0, 15),
    deviceBreakdown: [...deviceMap.values()].sort((a, b) => b.sessions - a.sessions),
    browserBreakdown: [...browserMap.entries()]
      .map(([browser, sessions]) => ({ browser, sessions }))
      .sort((a, b) => b.sessions - a.sessions),
    botBreakdown: [...botMap.values()].sort((a, b) => b.hits - a.hits),
    hourlyActivity,
    dailySessions,
    pagePerformance: [...pageMap.values()]
      .map((p) => ({
        pagePath: p.pagePath,
        views: p.views,
        avgTimeSeconds: p.views > 0 ? Math.round(p.totalTimeSeconds / p.views) : 0,
        leads: p.leads,
      }))
      .sort((a, b) => b.views - a.views),
    capturedQueries: [...capturedQueriesMap.values()].sort((a, b) => b.hits - a.hits),
    totalTrackedSessions: sessionRows.length,
    ga4Insights: parseGa4InsightsRow(getCachedRows("site_content")),
    gscInsights: parseGscInsightsRow(getCachedRows("site_content")),
    integrationHealth: {
      databaseProvider: isOfflineMode() ? "local-file" : "google-sheets",
      spreadsheetId: (process.env.GOOGLE_SPREADSHEET_ID || "").trim(),
      serviceAccountEmail: getGoogleAuthMetadata().clientEmail || "",
      googleError: isOfflineMode() ? getLastGoogleError() : "",
      gscSiteUrl: (process.env.GSC_SITE_URL || "https://www.equation14.com/").trim(),
      ga4MeasurementId: (process.env.GA4_MEASUREMENT_ID || "G-3V20G0TXMF").trim(),
      ga4PropertyId: (process.env.GA4_PROPERTY_ID || "").trim(),
      hasEnvGscToken: Boolean((process.env.GSC_ACCESS_TOKEN || "").trim()),
      hasEnvGa4Token: Boolean((process.env.GA4_ACCESS_TOKEN || "").trim()),
    },
  };
}

// =========================================================================
// WEEKLY VELOCITY & IAM ADMIN USERS
// =========================================================================

const IST_DATE_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const IST_WEEKDAY_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Kolkata",
  weekday: "short",
});

function toIstDateKey(raw) {
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  return IST_DATE_FORMAT.format(d);
}

export async function fetchWeeklyVelocity() {
  const countByDay = (rows) => {
    const map = new Map();
    for (const r of rows) {
      const key = toIstDateKey(r.created_at);
      if (key) map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  };

  const tMap = countByDay(getCachedRows("training_inquiries"));
  const eMap = countByDay(getCachedRows("event_inquiries"));
  const fMap = countByDay(getCachedRows("resource_applications"));

  const points = [];
  const nowMs = Date.now();
  for (let offset = 6; offset >= 0; offset -= 1) {
    const d = new Date(nowMs - offset * 24 * 60 * 60 * 1000);
    const dateKey = toIstDateKey(d);
    points.push({
      dateKey,
      label: IST_WEEKDAY_FORMAT.format(d),
      training: tMap.get(dateKey) ?? 0,
      events: eMap.get(dateKey) ?? 0,
      faculty: fMap.get(dateKey) ?? 0,
    });
  }
  return points;
}

export function parseAdminUserRow(row, includeSecrets = false) {
  if (!row) return null;
  let perms;
  try {
    const parsed = JSON.parse(String(row.permissions || "[]"));
    perms = Array.isArray(parsed) && parsed.includes("*")
      ? ["*"]
      : normalizePermissions(parsed);
  } catch {
    perms = [];
  }
  const base = {
    id: String(row.id),
    fullName: String(row.full_name),
    email: String(row.email),
    roleName: String(row.role_name || "custom"),
    permissions: perms,
    isActive: boolFlag(row.is_active),
    isRoot: boolFlag(row.is_root),
    lastLoginAt: row.last_login_at ? String(row.last_login_at) : "",
    createdBy: String(row.created_by || ""),
    createdAt: String(row.created_at || new Date().toISOString()),
    avatarUrl: String(row.avatar_url || ""),
    activeSeconds: Number(row.active_seconds || 0),
    lastSeenAt: String(row.last_seen_at || ""),
    lastPagePath: String(row.last_page_path || ""),
  };
  if (includeSecrets) {
    return { ...base, passwordHash: String(row.password_hash || "") };
  }
  return base;
}

function pickPreferredAdminRow(a, b) {
  const score = (row) => {
    let s = 0;
    if (boolFlag(row.is_root)) s += 1000;
    if (String(row.last_login_at || "").trim()) s += 50;
    if (String(row.last_seen_at || "").trim()) s += 20;
    if (String(row.role_name || "") === "custom") s += 10;
    s += String(row.permissions || "").length * 0.001;
    return s;
  };
  return score(b) >= score(a) ? b : a;
}

export function getDeduplicatedAdminUserRows() {
  const byId = new Map();
  for (const row of getCachedRows("admin_users")) {
    const id = String(row.id || "").trim();
    if (!id) continue;
    const prev = byId.get(id);
    byId.set(id, prev ? pickPreferredAdminRow(prev, row) : row);
  }
  return [...byId.values()];
}

export async function findAdminUserByEmail(_store, email) {
  const norm = String(email || "").trim().toLowerCase();
  const row = getDeduplicatedAdminUserRows().find(
    (u) => String(u.email || "").trim().toLowerCase() === norm
  );
  return parseAdminUserRow(row, true);
}

export async function findAdminUserById(_store, id) {
  const row = getDeduplicatedAdminUserRows().find((u) => String(u.id) === String(id));
  return parseAdminUserRow(row, false);
}

export async function listAdminUsers() {
  return getDeduplicatedAdminUserRows()
    .sort((a, b) => Number(boolFlag(b.is_root)) - Number(boolFlag(a.is_root)))
    .map((r) => parseAdminUserRow(r, false));
}

export async function scrubDuplicateAdminUsersInSheet() {
  const raw = getCachedRows("admin_users");
  const deduped = getDeduplicatedAdminUserRows();
  if (deduped.length < raw.length) {
    await replaceAllTabRows("admin_users", deduped);
    return raw.length - deduped.length;
  }
  return 0;
}

export async function createAdminUserRow(userRow) {
  await insertTabRow("admin_users", userRow);
}

export async function updateAdminUserRow(id, patch) {
  await updateTabRowByKey("admin_users", "id", id, patch);
}

export async function deleteAdminUserRow(id) {
  await deleteSingleTabRowByKey("admin_users", "id", id);
}

export async function recordAdminLoginTimestamp(id) {
  await updateTabRowByKey("admin_users", "id", id, {
    last_login_at: new Date().toISOString(),
  });
}

// =========================================================================
// BOOTSTRAP & PUBLIC AGGREGATORS
// =========================================================================

function sortByCreatedDesc(rows) {
  return [...rows].sort((a, b) =>
    String(b.created_at || "").localeCompare(String(a.created_at || ""))
  );
}

export async function fetchAllAdminData(_store, currentUser = null) {
  await ensureDatabaseReady(false);
  const canRead = (perm) => !currentUser || hasUserPermission(currentUser, perm);

  const trainingRows = canRead("inquiries:read")
    ? sortByCreatedDesc(getCachedRows("training_inquiries"))
    : [];
  const generalRows = canRead("messages:read")
    ? sortByCreatedDesc(getCachedRows("general_inquiries"))
    : [];
  const eventRows = canRead("events:read")
    ? sortByCreatedDesc(getCachedRows("event_inquiries"))
    : [];
  const facultyRows = canRead("faculty:read")
    ? sortByCreatedDesc(getCachedRows("resource_applications"))
    : [];
  const crmRows = canRead("crm:read")
    ? sortByCreatedDesc(getCachedRows("crm_leads")).filter((r) =>
        canUserAccessCrmLead(r, currentUser)
      )
    : [];
  const catalogRows = canRead("catalog:read") ? [...getCachedRows("catalog_items")] : [];
  const docsRows = canRead("docs:read") ? sortDocsRows(getCachedRows("docs_items")) : [];
  const contentRows =
    canRead("content:read") || canRead("seo:read") ? getCachedRows("site_content") : [];
  const settingsRow = getCachedRows("admin_settings")[0] || null;
  const auditRows =
    canRead("iam:manage")
      ? [...getCachedRows("audit_log")].reverse().slice(0, 400)
      : [];
  const visitorRows = canRead("visitors:read")
    ? [...getCachedRows("visitor_sessions")]
        .sort((a, b) => String(b.last_seen_at || "").localeCompare(String(a.last_seen_at || "")))
        .slice(0, 200)
    : [];
  const pageViewRows = canRead("visitors:read")
    ? [...getCachedRows("visitor_page_views")].slice(-800)
    : [];

  const adminUsers = canRead("iam:manage") ? await listAdminUsers() : [];
  const weeklyVelocity = canRead("overview:view")
    ? (await fetchWeeklyVelocity()).map((point) => ({
        ...point,
        training: canRead("inquiries:read") ? point.training : 0,
        events: canRead("events:read") ? point.events : 0,
        faculty: canRead("faculty:read") ? point.faculty : 0,
      }))
    : [];
  const seoInsights = canRead("seo:read") ? await fetchSeoInsights() : null;

  const pageViewsBySession = new Map();
  for (const pv of pageViewRows) {
    const sid = String(pv.session_id);
    const list = pageViewsBySession.get(sid) ?? [];
    list.push({
      id: String(pv.id),
      pagePath: String(pv.page_path),
      pageTitle: String(pv.page_title ?? ""),
      timeSpentSeconds: Number(pv.time_spent_seconds || 0),
      viewedAt: String(pv.viewed_at || new Date().toISOString()),
    });
    pageViewsBySession.set(sid, list);
  }

  return {
    trainingInquiries: trainingRows.map((r) => ({
      id: String(r.id),
      fullName: String(r.full_name),
      company: String(r.company),
      email: String(r.email),
      phone: String(r.phone),
      designation: String(r.designation),
      industry: String(r.industry),
      employees: String(r.employees),
      trainingRequired: String(r.training_required),
      topics: String(r.topics),
      trainingMode: String(r.training_mode),
      location: String(r.location ?? ""),
      expectedDate: String(r.expected_date),
      duration: String(r.duration),
      message: String(r.message ?? ""),
      status: String(r.status),
      notes: String(r.notes ?? ""),
      createdAt: String(r.created_at || new Date().toISOString()),
    })),
    generalInquiries: generalRows.map((r) => ({
      id: String(r.id),
      fullName: String(r.full_name),
      phone: String(r.phone),
      email: String(r.email),
      message: String(r.message ?? ""),
      status: String(r.status),
      notes: String(r.notes ?? ""),
      createdAt: String(r.created_at || new Date().toISOString()),
    })),
    eventInquiries: eventRows.map((r) => ({
      id: String(r.id),
      fullName: String(r.full_name),
      company: String(r.company),
      email: String(r.email),
      phone: String(r.phone),
      designation: String(r.designation ?? ""),
      eventType: String(r.event_type),
      attendees: String(r.attendees),
      preferredDate: String(r.preferred_date),
      location: String(r.location),
      duration: String(r.duration ?? ""),
      budgetRange: String(r.budget_range ?? ""),
      message: String(r.message),
      status: String(r.status),
      notes: String(r.notes ?? ""),
      createdAt: String(r.created_at || new Date().toISOString()),
    })),
    resourceApplications: facultyRows.map((r) => ({
      id: String(r.id),
      fullName: String(r.full_name),
      email: String(r.email),
      mobile: String(r.mobile),
      currentLocation: String(r.current_location),
      currentDesignation: String(r.current_designation),
      currentOrganization: String(r.current_organization ?? ""),
      totalExperience: String(r.total_experience),
      trainingExperience: String(r.training_experience ?? ""),
      expertise: String(r.expertise),
      topics: String(r.topics),
      industries: String(r.industries ?? ""),
      engagementType: String(r.engagement_type),
      trainingMode: String(r.training_mode),
      availability: String(r.availability),
      linkedin: String(r.linkedin ?? ""),
      resumeFileName: String(r.resume_file_name ?? ""),
      bio: String(r.bio),
      status: String(r.status),
      notes: String(r.notes ?? ""),
      createdAt: String(r.created_at || new Date().toISOString()),
    })),
    catalog: catalogRows.map((r) => ({
      id: String(r.id),
      division: String(r.division),
      code: String(r.code),
      title: String(r.title),
      trackOrCategory: String(r.track_or_category),
      formatOrScope: String(r.format_or_scope),
      summary: String(r.summary),
      featured: boolFlag(r.featured),
      status: String(r.status),
    })),
    docs: docsRows.map(mapDocsRow),
    crmLeads: crmRows.map(mapCrmLeadRow),
    siteContent: parseSiteContentRows(contentRows),
    siteBuilder: canRead("content:read") ? parseSiteBuilderRow(contentRows) : {},
    seoConfig: canRead("seo:read") ? parseSeoConfigRow(contentRows) : DEFAULT_SEO_CONFIG,
    seoInsights,
    settings: canRead("settings:read") && settingsRow
      ? {
          contactEmail: String(settingsRow.contact_email),
          webhookEndpoint: String(settingsRow.webhook_endpoint),
          enableHoneypot: boolFlag(settingsRow.enable_honeypot),
          rateLimitSeconds: Number(settingsRow.rate_limit_seconds || 10),
          maintenanceBanner: boolFlag(settingsRow.maintenance_banner),
          maintenanceMessage: String(settingsRow.maintenance_message),
          emailConfig: parseEmailConfig(
            settingsRow.email_config,
            hasUserPermission(currentUser, "settings:write")
          ),
        }
      : DEFAULT_SETTINGS,
    auditLog: auditRows.map((r) => ({
      id: String(r.id),
      timestamp: String(r.timestamp || new Date().toISOString()),
      actor: String(r.actor),
      action: String(r.action),
      target: String(r.target),
    })),
    visitorLogs: visitorRows.map((r) => ({
      sessionId: String(r.session_id),
      ipAddress: String(r.ip_address),
      country: String(r.country ?? ""),
      city: String(r.city ?? ""),
      deviceType: String(r.device_type ?? "Desktop"),
      browser: String(r.browser ?? ""),
      os: String(r.os ?? ""),
      userAgent: String(r.user_agent ?? ""),
      referrer: String(r.referrer ?? ""),
      landingPage: String(r.landing_page ?? "/"),
      lastPage: String(r.last_page ?? "/"),
      pageCount: Number(r.page_count || 0),
      totalTimeSeconds: Number(r.total_time_seconds || 0),
      leadId: String(r.lead_id ?? ""),
      leadType: String(r.lead_type ?? ""),
      leadName: String(r.lead_name ?? ""),
      leadEmail: String(r.lead_email ?? ""),
      leadPhone: String(r.lead_phone ?? ""),
      leadCompany: String(r.lead_company ?? ""),
      consentGiven: boolFlag(r.consent_given),
      firstSeenAt: String(r.first_seen_at || new Date().toISOString()),
      lastSeenAt: String(r.last_seen_at || new Date().toISOString()),
      pageViews: (pageViewsBySession.get(String(r.session_id)) ?? []).reverse(),
    })),
    adminUsers,
    currentUser,
    weeklyVelocity,
  };
}

function toPublicSiteBuilder(config) {
  return Object.fromEntries(
    Object.entries(config || {}).filter(
      ([key]) => key !== "rebuildWebhookUrl" && !key.startsWith("_")
    )
  );
}

export async function fetchPublicData() {
  await ensureDatabaseReady(false);
  const catalogRows = getCachedRows("catalog_items").filter((r) => String(r.status) === "Active");
  const docsRows = sortDocsRows(
    getCachedRows("docs_items").filter((r) => String(r.status) === "Published")
  ).sort((a, b) => Number(boolFlag(b.featured)) - Number(boolFlag(a.featured)));
  const contentRows = getCachedRows("site_content");
  const settingsRow = getCachedRows("admin_settings")[0] || null;
  const weeklyVelocity = await fetchWeeklyVelocity();

  const siteContent = parseSiteContentRows(contentRows);
  const siteBuilder = toPublicSiteBuilder(parseSiteBuilderRow(contentRows));

  if (siteBuilder.heroContent && typeof siteBuilder.heroContent === "object") {
    siteContent.hero = {
      ...siteContent.hero,
      headlineLines: Array.isArray(siteBuilder.heroContent.headlineLines)
        ? siteBuilder.heroContent.headlineLines
        : siteContent.hero.headlineLines,
      supportingCopy: siteBuilder.heroContent.supportingCopy ?? siteContent.hero.supportingCopy,
      primaryCtaLabel: siteBuilder.heroContent.primaryCta?.label ?? siteContent.hero.primaryCtaLabel,
      secondaryCtaLabel: siteBuilder.heroContent.secondaryCta?.label ?? siteContent.hero.secondaryCtaLabel,
    };
  }
  if (siteBuilder.ui?.aboutSection && typeof siteBuilder.ui.aboutSection === "object") {
    siteContent.about = {
      ...siteContent.about,
      eyebrow: siteBuilder.ui.aboutSection.eyebrow ?? siteContent.about.eyebrow,
      title: siteBuilder.ui.aboutSection.heading ?? siteContent.about.title,
      updatesHeading: siteBuilder.ui.aboutSection.updatesHeading ?? siteContent.about.updatesHeading,
    };
  }
  if (siteBuilder.siteConfig && typeof siteBuilder.siteConfig === "object") {
    if (Array.isArray(siteBuilder.siteConfig.brandStatementParagraphs)) {
      siteContent.about = {
        ...siteContent.about,
        statementParagraphs: siteBuilder.siteConfig.brandStatementParagraphs,
      };
    }
    if (siteBuilder.siteConfig.contact && typeof siteBuilder.siteConfig.contact === "object") {
      siteContent.contact = {
        email: siteBuilder.siteConfig.contact.emailPlaceholder ?? siteContent.contact.email,
        phone: siteBuilder.siteConfig.contact.phonePlaceholder ?? siteContent.contact.phone,
        address: siteBuilder.siteConfig.contact.locationPlaceholder ?? siteContent.contact.address,
      };
    }
  }

  return {
    catalog: catalogRows.map((r) => ({
      id: String(r.id),
      division: String(r.division),
      code: String(r.code),
      title: String(r.title),
      trackOrCategory: String(r.track_or_category),
      formatOrScope: String(r.format_or_scope),
      summary: String(r.summary),
      featured: boolFlag(r.featured),
      status: String(r.status),
    })),
    docs: docsRows.map(mapDocsRow),
    siteContent,
    siteBuilder,
    seoConfig: parseSeoConfigRow(contentRows),
    weeklyVelocity,
    publicSettings: settingsRow
      ? {
          contactEmail: String(settingsRow.contact_email),
          enableHoneypot: boolFlag(settingsRow.enable_honeypot),
          rateLimitSeconds: Number(settingsRow.rate_limit_seconds || 10),
          maintenanceBanner: boolFlag(settingsRow.maintenance_banner),
          maintenanceMessage: String(settingsRow.maintenance_message),
        }
      : {
          contactEmail: DEFAULT_SETTINGS.contactEmail,
          enableHoneypot: DEFAULT_SETTINGS.enableHoneypot,
          rateLimitSeconds: DEFAULT_SETTINGS.rateLimitSeconds,
          maintenanceBanner: DEFAULT_SETTINGS.maintenanceBanner,
          maintenanceMessage: DEFAULT_SETTINGS.maintenanceMessage,
        },
  };
}

export async function getIamUserActivitySummary(userId) {
  const pool = await ensureDatabaseReady(false);
  const user = await findAdminUserById(pool, userId);
  if (!user) return null;

  const aliases = [user.email, user.fullName, user.id];
  if (user.isRoot) aliases.push("Main Administrator", "Admin Desk");
  const needles = aliases.map((v) => String(v || "").trim().toLowerCase()).filter(Boolean);

  const auditEntries = [...getCachedRows("audit_log")]
    .reverse()
    .filter((entry) => {
      const actor = String(entry.actor || "").trim().toLowerCase();
      return needles.some((needle) => actor.includes(needle));
    })
    .slice(0, 100)
    .map((r) => ({
      id: String(r.id),
      timestamp: String(r.timestamp || new Date().toISOString()),
      actor: String(r.actor),
      action: String(r.action),
      target: String(r.target),
    }));

  const userEmailLower = String(user.email || "").trim().toLowerCase();
  const crmLeads = getCachedRows("crm_leads").map(mapCrmLeadRow);
  const assignedCount = crmLeads.filter(
    (l) => String(l.assignedToEmail || "").trim().toLowerCase() === userEmailLower
  ).length;
  const createdCount = crmLeads.filter(
    (l) => String(l.createdByEmail || "").trim().toLowerCase() === userEmailLower
  ).length;
  const updatedCount = crmLeads.filter(
    (l) => String(l.updatedByEmail || "").trim().toLowerCase() === userEmailLower
  ).length;

  const crmActions = [];
  for (const lead of crmLeads) {
    for (const h of lead.noteHistory || []) {
      const authorEmail = String(h.authorEmail || "").trim().toLowerCase();
      if (needles.some((needle) => authorEmail.includes(needle))) {
        crmActions.push({
          id: `${lead.id}:${h.id}`,
          leadId: lead.id,
          leadName: lead.fullName,
          company: lead.company,
          callStatus: lead.callStatus || "Not Called",
          action: h.action || "CRM Update",
          note: h.note || "",
          createdAt: h.createdAt || lead.updatedAt || lead.createdAt,
        });
      }
    }
  }
  crmActions.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));

  const callsLoggedCount = crmActions.filter((a) =>
    String(a.action || "").toLowerCase().includes("call")
  ).length;
  const notesCount = crmActions.filter((a) => String(a.note || "").trim().length > 0).length;

  return {
    user,
    auditEntries,
    crmSummary: {
      assignedCount,
      createdCount,
      updatedCount,
      callsLoggedCount,
      notesCount,
    },
    crmActions: crmActions.slice(0, 60),
  };
}

// =========================================================================
// EMAIL QUEUE & AI DRAFT PERSISTENCE
// =========================================================================

function mapEmailQueueRow(r) {
  return {
    id: String(r.id),
    recipientEmail: String(r.recipient_email || "").trim().toLowerCase(),
    recipientName: String(r.recipient_name || ""),
    company: String(r.company || ""),
    contextSummary: String(r.context_summary || ""),
    subject: String(r.subject || ""),
    body: String(r.body || ""),
    status: String(r.status || "queued"),
    approved: boolFlag(r.approved),
    sourceFile: String(r.source_file || ""),
    aiEngine: String(r.ai_engine || "eq14-context-ai"),
    error: String(r.error || ""),
    createdAt: String(r.created_at || new Date().toISOString()),
    sentAt: String(r.sent_at || ""),
    createdBy: String(r.created_by || ""),
  };
}

export function computeEmailQueueStats(items) {
  let sent = 0;
  let queued = 0;
  let rejected = 0;
  for (const item of items) {
    if (item.status === "sent") sent += 1;
    else if (item.status === "rejected" || item.status === "failed") rejected += 1;
    else queued += 1;
  }
  return {
    total: items.length,
    sent,
    queued,
    rejected,
    remaining: queued,
  };
}

export function listEmailQueue() {
  const rows = [...getCachedRows("email_queue")]
    .reverse()
    .map(mapEmailQueueRow);
  return {
    items: rows,
    stats: computeEmailQueueStats(rows),
  };
}

export async function insertEmailQueueItems(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const dbRows = items.map((item) => ({
    id: item.id,
    recipient_email: item.recipientEmail,
    recipient_name: item.recipientName || "",
    company: item.company || "",
    context_summary: item.contextSummary || "",
    subject: item.subject,
    body: item.body,
    status: item.status || "queued",
    approved: item.approved ? "1" : "0",
    source_file: item.sourceFile || "",
    ai_engine: item.aiEngine || "eq14-context-ai",
    error: item.error || "",
    created_at: item.createdAt || new Date().toISOString(),
    sent_at: item.sentAt || "",
    created_by: item.createdBy || "",
  }));
  await insertManyTabRows("email_queue", dbRows);
  return dbRows.map(mapEmailQueueRow);
}

export async function updateEmailQueueItem(id, patch, options = {}) {
  const dbPatch = {};
  if (patch.subject !== undefined) dbPatch.subject = String(patch.subject);
  if (patch.body !== undefined) dbPatch.body = String(patch.body);
  if (patch.status !== undefined) dbPatch.status = String(patch.status);
  if (patch.approved !== undefined) dbPatch.approved = patch.approved ? "1" : "0";
  if (patch.error !== undefined) dbPatch.error = String(patch.error || "");
  if (patch.sentAt !== undefined) dbPatch.sent_at = String(patch.sentAt || "");
  const updated = await updateTabRowByKey("email_queue", "id", id, dbPatch, options);
  return updated ? mapEmailQueueRow(updated) : null;
}

export async function approveEmailQueueItems(ids) {
  const allRows = getCachedRows("email_queue");
  const targetSet = ids && ids.length > 0 ? new Set(ids.map((id) => String(id))) : null;
  let updatedCount = 0;

  const nextRows = allRows.map((row) => {
    const isPending = row.status === "queued" || row.status === "failed";
    if (!isPending) return row;
    if (targetSet && !targetSet.has(String(row.id))) return row;
    updatedCount += 1;
    return {
      ...row,
      status: "queued",
      approved: "1",
      error: "",
    };
  });

  if (updatedCount > 0) {
    await replaceAllTabRows("email_queue", nextRows);
  }
  return updatedCount;
}

export async function rejectPendingEmailQueueItems(ids) {
  const allRows = getCachedRows("email_queue");
  const targetSet = ids && ids.length > 0 ? new Set(ids.map((id) => String(id))) : null;
  let updatedCount = 0;

  const nextRows = allRows.map((row) => {
    if (row.status !== "queued") return row;
    if (targetSet && !targetSet.has(String(row.id))) return row;
    updatedCount += 1;
    return {
      ...row,
      status: "rejected",
      approved: "0",
      error: "Rejected by operator before sending",
    };
  });

  if (updatedCount > 0) {
    await replaceAllTabRows("email_queue", nextRows);
  }
  return updatedCount;
}

export async function deleteEmailQueueItem(id) {
  return deleteSingleTabRowByKey("email_queue", "id", id);
}

export async function clearEmailQueueHistory() {
  return deleteTabRowsWhere(
    "email_queue",
    (r) => r.status === "sent" || r.status === "rejected" || r.status === "failed"
  );
}

// =========================================================================
// EMAIL TEMPLATES PERSISTENCE
// =========================================================================

function mapEmailTemplateRow(r) {
  return {
    id: String(r.id),
    name: String(r.name || "Untitled Template"),
    category: String(r.category || "Custom"),
    subject: String(r.subject || ""),
    htmlBody: String(r.html_body || ""),
    accentColor: String(r.accent_color || "#0369a1"),
    createdAt: String(r.created_at || new Date().toISOString()),
    updatedAt: String(r.updated_at || r.created_at || new Date().toISOString()),
    createdBy: String(r.created_by || ""),
  };
}

export function listEmailTemplates() {
  return [...getCachedRows("email_templates")]
    .reverse()
    .map(mapEmailTemplateRow);
}

export async function saveEmailTemplateRow(template) {
  const now = new Date().toISOString();
  const row = await upsertTabRow("email_templates", "id", {
    id: template.id,
    name: template.name,
    category: template.category || "Custom",
    subject: template.subject,
    html_body: template.htmlBody,
    accent_color: template.accentColor || "#0369a1",
    created_at: template.createdAt || now,
    updated_at: now,
    created_by: template.createdBy || "",
  });
  return mapEmailTemplateRow(row);
}

export async function deleteEmailTemplateRow(id) {
  return deleteSingleTabRowByKey("email_templates", "id", id);
}

export { exportFullDatabaseSnapshot };
