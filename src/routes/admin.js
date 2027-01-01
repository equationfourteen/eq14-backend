import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import express, { Router } from "express";
import nodemailer from "nodemailer";
import { z } from "zod";
import {
  appendAuditEntry,
  approveEmailQueueItems,
  assignCrmLeadsBulk,
  canUserAccessCrmLead,
  clearAllVisitorTelemetry,
  clearEmailQueueHistory,
  createAdminUserRow,
  createCatalogItemRow,
  createCrmLeadRow,
  createCrmLeadsBulk,
  createDocsItemRow,
  deleteAdminUserRow,
  deleteCatalogItemRow,
  deleteCrmLeadRow,
  deleteDocsItemRow,
  deleteEmailQueueItem,
  deleteEmailTemplateRow,
  deleteSubmissionRow,
  deleteVisitorSessionById,
  ensureDatabaseReady,
  exportFullDatabaseSnapshot,
  fetchAllAdminData,
  fetchSeoInsights,
  findAdminUserByEmail,
  findAdminUserById,
  findCrmLeadById,
  findDocsItemById,
  getIamUserActivitySummary,
  getSeoConfig,
  getSiteBuilderConfig,
  getStoredEmailConfig,
  insertEmailQueueItems,
  listAdminUsers,
  listEmailQueue,
  listEmailTemplates,
  rejectPendingEmailQueueItems,
  saveAdminSettings,
  saveEmailTemplateRow,
  saveGa4Insights,
  saveGscInsights,
  saveSeoConfig,
  saveSiteBuilderConfig,
  saveSiteContentSections,
  updateAdminUserRow,
  updateCatalogItemRow,
  updateCrmLeadRow,
  updateDocsItemRow,
  updateEmailQueueItem,
  updateSubmissionRow,
  upsertKeywordMetrics,
} from "../config/db.js";
import { generatePersonalizedDrafts } from "../config/aiMailDrafter.js";
import {
  fetchImapInboxMessages,
  inferImapHost,
  normalizeImapHostInput,
  normalizeSmtpHost,
} from "../config/imapReader.js";
import {
  getAnalyticsAccessToken,
  getGoogleAuthMetadata,
  getSearchConsoleAccessToken,
  getSearchConsoleWriteToken,
} from "../config/googleAuth.js";
import { deleteDriveFile, inspectDriveStorage, uploadFileToDrive } from "../config/googleDrive.js";
import { hashPassword, hasUserPermission, normalizePermissions, resolveRolePermissions } from "../config/permissions.js";
import { invalidateUserTokens, requireAdmin, requirePermission } from "../middleware/auth.js";

const router = Router();
router.use(requireAdmin);

router.get("/bootstrap", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const force = req.query.fresh === "1";
    const pool = await ensureDatabaseReady(force);
    const state = await fetchAllAdminData(pool, req.adminUser);
    return res.json({ ok: true, state });
  } catch (error) {
    return next(error);
  }
});

function registerSubmissionResource(pathSegment, tableName, allowedStatuses, labelNoun, writePerm) {
  const patchSchema = z.object({
    status: z.enum(allowedStatuses).optional(),
    notes: z.string().max(4000).optional(),
  });

  router.patch(`/${pathSegment}/:id`, requirePermission(writePerm), async (req, res, next) => {
    try {
      const { id } = req.params;
      const body = patchSchema.parse(req.body);
      const pool = await ensureDatabaseReady();
      const actor = req.adminUser?.email || "Admin Desk";

      if (body.status !== undefined) {
        await updateSubmissionRow(tableName, id, { status: body.status });
        await appendAuditEntry(pool, actor, `Updated ${labelNoun} ${id} status to ${body.status}`, id);
      }
      if (body.notes !== undefined) {
        await updateSubmissionRow(tableName, id, { notes: body.notes });
        await appendAuditEntry(pool, actor, `Saved note on ${labelNoun} ${id}`, id);
      }
      return res.json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });

  router.delete(`/${pathSegment}/:id`, requirePermission(writePerm), async (req, res, next) => {
    try {
      const { id } = req.params;
      const pool = await ensureDatabaseReady();
      const actor = req.adminUser?.email || "Admin Desk";
      await deleteSubmissionRow(tableName, id);
      await appendAuditEntry(pool, actor, `Removed ${labelNoun} ${id}`, id);
      return res.json({ ok: true });
    } catch (error) {
      return next(error);
    }
  });
}

registerSubmissionResource(
  "inquiries",
  "training_inquiries",
  ["New", "In Review", "Proposal Sent", "Confirmed", "Archived"],
  "inquiry",
  "inquiries:write"
);

registerSubmissionResource(
  "messages",
  "general_inquiries",
  ["New", "Replied", "Archived"],
  "contact message",
  "messages:write"
);

registerSubmissionResource(
  "events",
  "event_inquiries",
  ["New", "Scoping", "Venue Hold", "Confirmed", "Archived"],
  "event",
  "events:write"
);

registerSubmissionResource(
  "faculty",
  "resource_applications",
  ["Pending Review", "Shortlisted", "Interviewed", "Onboarded", "Declined"],
  "applicant",
  "faculty:write"
);

// =========================================================================
// EXTERNAL CRM LEADS (IAM-gated & activity-attributed)
// =========================================================================

const crmStatusEnum = z.enum([
  "New",
  "Contacted",
  "Qualified",
  "Proposal Sent",
  "Converted",
  "Lost",
]);

const crmCallStatusEnum = z.enum([
  "Not Called",
  "Call Connected",
  "Call Not Connected",
  "No Answer",
  "Busy / Callback",
  "Switched Off",
  "Wrong Number",
]);

const createCrmLeadSchema = z.object({
  fullName: z.string().trim().min(1, "Name is required.").max(160),
  company: z.string().trim().max(180).optional().default(""),
  phone: z.string().trim().max(40).optional().default(""),
  email: z
    .string()
    .trim()
    .max(254)
    .optional()
    .default("")
    .refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Enter a valid email address."),
  source: z.string().trim().max(80).optional().default("External"),
  status: crmStatusEnum.optional().default("New"),
  callStatus: crmCallStatusEnum.optional().default("Not Called"),
  assignedToUserId: z.string().trim().max(80).optional().default(""),
  notes: z.string().trim().max(4000).optional().default(""),
});

const patchCrmLeadSchema = z.object({
  fullName: z.string().trim().min(1).max(160).optional(),
  company: z.string().trim().max(180).optional(),
  phone: z.string().trim().max(40).optional(),
  email: z
    .string()
    .trim()
    .max(254)
    .refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Enter a valid email address.")
    .optional(),
  source: z.string().trim().max(80).optional(),
  status: crmStatusEnum.optional(),
  callStatus: crmCallStatusEnum.optional(),
  assignedToUserId: z.string().trim().max(80).optional(),
  notes: z.string().trim().max(4000).optional(),
  appendNote: z.string().trim().min(1).max(4000).optional(),
});

async function resolveCrmAssignee(pool, requester, assignedToUserId) {
  const cleanId = String(assignedToUserId || "").trim();
  const canAssignOthers =
    requester?.isRoot ||
    requester?.roleName === "super_admin" ||
    hasUserPermission(requester, "iam:manage");

  if (!cleanId) {
    return { assignedToId: "", assignedToName: "", assignedToEmail: "" };
  }
  if (!canAssignOthers && cleanId !== String(requester?.id || "")) {
    const err = new Error("Only Super Admin can assign leads to other IAM users.");
    err.status = 403;
    throw err;
  }
  const targetUser = await findAdminUserById(pool, cleanId);
  if (!targetUser) {
    const err = new Error("Selected assignee IAM user was not found.");
    err.status = 404;
    throw err;
  }
  return {
    assignedToId: targetUser.id,
    assignedToName: targetUser.fullName || targetUser.email,
    assignedToEmail: targetUser.email,
  };
}

router.get("/crm", requirePermission("crm:read"), async (req, res, next) => {
  try {
    const pool = await ensureDatabaseReady();
    const data = await fetchAllAdminData(pool, req.adminUser);
    return res.json({ ok: true, crmLeads: data.crmLeads || [] });
  } catch (error) {
    return next(error);
  }
});

const bulkCrmImportSchema = z.object({
  rows: z.array(createCrmLeadSchema).min(1, "Select at least 1 lead row to import.").max(1000, "Import at most 1,000 leads per batch."),
  skipDuplicateEmails: z.boolean().optional().default(true),
  assignedToUserId: z.string().trim().max(80).optional().default(""),
  fileName: z.string().trim().max(160).optional().default(""),
});

router.post(
  "/crm/import",
  express.json({ limit: "8mb" }),
  requirePermission("crm:write"),
  async (req, res, next) => {
    try {
      const body = bulkCrmImportSchema.parse(req.body);
      const pool = await ensureDatabaseReady();
      const actor = req.adminUser?.email || "Admin Desk";
      const assignee = body.assignedToUserId
        ? await resolveCrmAssignee(pool, req.adminUser, body.assignedToUserId)
        : { assignedToId: "", assignedToName: "", assignedToEmail: "" };

      const enrichedRows = body.rows.map((r) => ({
        ...r,
        ...(assignee.assignedToEmail ? assignee : {}),
      }));

      const { created, skipped } = await createCrmLeadsBulk(enrichedRows, req.adminUser, {
        skipDuplicateEmails: body.skipDuplicateEmails,
        fileName: body.fileName,
      });

      const fileLabel = body.fileName || "Excel/CSV";
      await appendAuditEntry(
        pool,
        actor,
        `Bulk imported ${created.length} CRM lead${created.length === 1 ? "" : "s"}${
          assignee.assignedToEmail ? ` (assigned to ${assignee.assignedToEmail})` : ""
        }${
          skipped.length > 0 ? ` (${skipped.length} duplicate${skipped.length === 1 ? "" : "s"} skipped)` : ""
        }`,
        fileLabel
      );

      return res.status(201).json({
        ok: true,
        importedCount: created.length,
        skippedCount: skipped.length,
        skipped,
        leads: created,
      });
    } catch (error) {
      return next(error);
    }
  }
);

const bulkAssignCrmSchema = z.object({
  leadIds: z.array(z.string().trim().min(1).max(80)).min(1, "Select at least 1 lead.").max(1000),
  assignedToUserId: z.string().trim().max(80).default(""),
});

router.post("/crm/assign", requirePermission("iam:manage"), async (req, res, next) => {
  try {
    const body = bulkAssignCrmSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Main Administrator";

    let targetUser = null;
    if (body.assignedToUserId) {
      targetUser = await findAdminUserById(pool, body.assignedToUserId);
      if (!targetUser) {
        return res.status(404).json({ ok: false, error: "Target IAM user not found." });
      }
    }

    const { updatedCount } = await assignCrmLeadsBulk(body.leadIds, targetUser, req.adminUser);
    await appendAuditEntry(
      pool,
      actor,
      targetUser
        ? `Assigned ${updatedCount} CRM lead${updatedCount === 1 ? "" : "s"} to ${targetUser.email}`
        : `Unassigned ${updatedCount} CRM lead${updatedCount === 1 ? "" : "s"}`,
      targetUser ? targetUser.fullName : "Shared Pool"
    );

    return res.json({
      ok: true,
      updatedCount,
      assignedToId: targetUser?.id || "",
      assignedToName: targetUser?.fullName || "",
      assignedToEmail: targetUser?.email || "",
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/crm", requirePermission("crm:write"), async (req, res, next) => {
  try {
    const body = createCrmLeadSchema.parse(req.body);
    const id = `CRM-${Date.now().toString(36).toUpperCase()}-${crypto
      .randomBytes(2)
      .toString("hex")
      .toUpperCase()}`;
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const assignee = body.assignedToUserId
      ? await resolveCrmAssignee(pool, req.adminUser, body.assignedToUserId)
      : { assignedToId: "", assignedToName: "", assignedToEmail: "" };

    const lead = await createCrmLeadRow({ id, ...body, ...assignee }, req.adminUser);
    await appendAuditEntry(
      pool,
      actor,
      `Added CRM lead ${id}${body.notes ? ` (note: ${body.notes.slice(0, 60)})` : ""}`,
      `${body.fullName}${body.company ? ` · ${body.company}` : ""}`
    );
    return res.status(201).json({ ok: true, id, lead });
  } catch (error) {
    return next(error);
  }
});

router.patch("/crm/:id", requirePermission("crm:write"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = patchCrmLeadSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    const existing = await findCrmLeadById(id);
    if (!existing) {
      return res.status(404).json({ ok: false, error: "CRM lead not found." });
    }
    if (!canUserAccessCrmLead(existing, req.adminUser)) {
      return res.status(403).json({
        ok: false,
        error: "Access denied: this lead is assigned to another IAM team member.",
      });
    }

    const assigneePatch =
      body.assignedToUserId !== undefined
        ? await resolveCrmAssignee(pool, req.adminUser, body.assignedToUserId)
        : {};

    const updated = await updateCrmLeadRow(id, { ...body, ...assigneePatch }, req.adminUser);
    const actionDesc = body.appendNote
      ? `Added CRM note on ${id}: "${body.appendNote.slice(0, 60)}"`
      : body.callStatus && body.callStatus !== existing.callStatus
        ? `Updated CRM lead ${id} call status to ${body.callStatus}`
        : body.status && body.status !== existing.status
          ? `Updated CRM lead ${id} status to ${body.status}`
          : `Updated CRM lead ${id}`;
    await appendAuditEntry(
      pool,
      actor,
      actionDesc,
      `${updated?.fullName || existing.fullName}${updated?.company ? ` · ${updated.company}` : ""}`
    );
    return res.json({ ok: true, lead: updated });
  } catch (error) {
    return next(error);
  }
});

const patchCrmCallActionSchema = z.object({
  callStatus: crmCallStatusEnum,
  status: crmStatusEnum.optional(),
  appendNote: z.string().trim().min(1).max(4000).optional(),
});

router.patch("/crm/:id/call", requirePermission("crm:read"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = patchCrmCallActionSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    const existing = await findCrmLeadById(id);
    if (!existing) {
      return res.status(404).json({ ok: false, error: "CRM lead not found." });
    }
    if (!canUserAccessCrmLead(existing, req.adminUser)) {
      return res.status(403).json({
        ok: false,
        error: "Access denied: this lead is assigned to another IAM team member.",
      });
    }

    const updated = await updateCrmLeadRow(id, body, req.adminUser);
    const actionDesc = body.appendNote
      ? `Logged CRM call (${body.callStatus}) + note on ${id}`
      : `Logged CRM call outcome on ${id}: ${body.callStatus}`;
    await appendAuditEntry(
      pool,
      actor,
      actionDesc,
      `${updated?.fullName || existing.fullName}${updated?.company ? ` · ${updated.company}` : ""}`
    );
    return res.json({ ok: true, lead: updated });
  } catch (error) {
    return next(error);
  }
});

router.delete("/crm/:id", requirePermission("crm:write"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const existing = await findCrmLeadById(id);
    if (!existing) {
      return res.status(404).json({ ok: false, error: "CRM lead not found." });
    }
    if (!canUserAccessCrmLead(existing, req.adminUser)) {
      return res.status(403).json({
        ok: false,
        error: "Access denied: this lead is assigned to another IAM team member.",
      });
    }
    await deleteCrmLeadRow(id);
    await appendAuditEntry(
      pool,
      actor,
      `Removed CRM lead ${id}`,
      existing ? `${existing.fullName}${existing.company ? ` · ${existing.company}` : ""}` : id
    );
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

const catalogFields = {
  division: z.enum(["Corporate Training", "Corporate Canvas"]),
  code: z.string().trim().min(1).max(16),
  title: z.string().trim().min(2).max(240),
  trackOrCategory: z.string().trim().min(1).max(120),
  formatOrScope: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(4).max(2000),
  featured: z.boolean(),
  status: z.enum(["Active", "Draft", "Paused"]),
};

const createCatalogSchema = z.object({
  ...catalogFields,
  featured: catalogFields.featured.default(false),
  status: catalogFields.status.default("Draft"),
});

// Keep PATCH fields free of creation `.default()` values so partial updates
// (e.g. toggling `featured` or `status`) never overwrite omitted fields.
const patchCatalogSchema = z.object(catalogFields).partial();

router.post("/catalog", requirePermission("catalog:write"), async (req, res, next) => {
  try {
    const body = createCatalogSchema.parse(req.body);
    const id = `cat-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    await createCatalogItemRow({ id, ...body });
    await appendAuditEntry(pool, actor, `Created ${body.division} catalog item`, body.title);
    return res.status(201).json({ ok: true, id });
  } catch (error) {
    return next(error);
  }
});

router.patch("/catalog/:id", requirePermission("catalog:write"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = patchCatalogSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    await updateCatalogItemRow(id, body);
    await appendAuditEntry(pool, actor, `Updated catalog item ${id}`, body.title ?? id);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

router.delete("/catalog/:id", requirePermission("catalog:write"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    await deleteCatalogItemRow(id);
    await appendAuditEntry(pool, actor, `Deleted catalog item ${id}`, id);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

function toSlug(raw, fallback = "doc") {
  const base = String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
  return base || fallback;
}

function isSafeMediaOrHttpUrl(value) {
  if (!value) return true;
  if (/^\/api\/public\/media\/[A-Za-z0-9_-]{10,120}$/.test(value)) return true;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

const docsGalleryImageSchema = z.object({
  id: z.string().trim().min(1).max(80),
  url: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine(isSafeMediaOrHttpUrl, "Gallery image must be a valid URL or Drive media path."),
  caption: z.string().trim().max(300).optional().default(""),
  layout: z
    .enum(["grid", "full-width", "left-float", "right-float"])
    .optional()
    .default("grid"),
});

const docsPatchableFields = {
  category: z.enum(["Article", "Blog", "News", "Achievement", "Update"]),
  slug: z.string().trim().max(120),
  title: z.string().trim().max(200),
  summary: z.string().trim().max(1200),
  content: z.string().trim().max(40000),
  author: z.string().trim().max(120),
  tag: z.string().trim().max(80),
  coverImageUrl: z
    .string()
    .trim()
    .max(500)
    .refine(isSafeMediaOrHttpUrl, "Cover image must be a valid URL or Drive media path."),
  coverPosition: z.enum([
    "top-banner",
    "hero-wide",
    "left-split",
    "right-split",
    "compact-inline",
    "none",
  ]),
  galleryImages: z.array(docsGalleryImageSchema).max(24),
  publishedDate: z.string().trim().max(32),
  featured: z.boolean(),
  showInUpdates: z.boolean(),
  status: z.enum(["Published", "Draft", "Archived"]),
};

const createDocsSchema = z
  .object({
    category: docsPatchableFields.category.default("Article"),
    slug: docsPatchableFields.slug.optional().default(""),
    title: docsPatchableFields.title.optional().default(""),
    summary: docsPatchableFields.summary.optional().default(""),
    content: docsPatchableFields.content.optional().default(""),
    author: docsPatchableFields.author.optional().default("EQ14 Editorial Desk"),
    tag: docsPatchableFields.tag.optional().default(""),
    coverImageUrl: docsPatchableFields.coverImageUrl.optional().default(""),
    coverPosition: docsPatchableFields.coverPosition.optional().default("top-banner"),
    galleryImages: docsPatchableFields.galleryImages.optional().default([]),
    publishedDate: docsPatchableFields.publishedDate.optional().default(""),
    featured: docsPatchableFields.featured.default(false),
    showInUpdates: docsPatchableFields.showInUpdates.default(true),
    status: docsPatchableFields.status.default("Draft"),
  })
  .superRefine((val, ctx) => {
    if (val.category !== "Update" && val.title.trim().length < 2) {
      ctx.addIssue({
        code: "custom",
        path: ["title"],
        message: "Title must be at least 2 characters.",
      });
    }
    if (val.category === "Update") {
      if (
        !val.coverImageUrl &&
        val.galleryImages.length === 0 &&
        val.summary.length < 4 &&
        val.content.length < 10
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["coverImageUrl"],
          message: "Please upload/provide at least one image or write an update description.",
        });
      }
      return;
    }
    if (val.summary.length < 4) {
      ctx.addIssue({
        code: "custom",
        path: ["summary"],
        message: "Summary must be at least 4 characters.",
      });
    }
    if (val.content.length < 10) {
      ctx.addIssue({
        code: "custom",
        path: ["content"],
        message: "Content must be at least 10 characters.",
      });
    }
  });

// Keep PATCH fields free of creation `.default()` values so toggling `featured`
// or `status` never resets title, summary, content, images, or status.
const patchDocsSchema = z.object(docsPatchableFields).partial();

const docsMediaSchema = z.object({
  fileName: z.string().trim().min(1).max(200).optional().default("docs-cover.jpg"),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"]),
  dataBase64: z.string().trim().min(4).max(20 * 1024 * 1024),
});

router.post(
  "/docs/media",
  requirePermission("docs:write"),
  express.json({ limit: "24mb" }),
  async (req, res, next) => {
    try {
      const body = docsMediaSchema.parse(req.body);
      const rawBase64 = body.dataBase64.includes(",")
        ? body.dataBase64.split(",").pop() || ""
        : body.dataBase64;
      const buffer = Buffer.from(rawBase64, "base64");
      if (buffer.length === 0 || buffer.length > 12 * 1024 * 1024) {
        return res.status(400).json({ ok: false, error: "Image must be between 1 byte and 12 MB." });
      }

      const pool = await ensureDatabaseReady();
      const actor = req.adminUser?.email || "Admin Desk";
      const safeName = `docs-${Date.now()}-${body.fileName.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      const uploaded = await uploadFileToDrive({
        fileName: safeName,
        mimeType: body.mimeType,
        content: buffer,
        subfolder: "DOCS",
      });
      if (!uploaded.ok) {
        return res.status(uploaded.quotaExceeded ? 403 : 500).json({
          ok: false,
          quotaExceeded: Boolean(uploaded.quotaExceeded),
          error: uploaded.error,
        });
      }

      clearDriveLibraryCache();
      await appendAuditEntry(pool, actor, "Uploaded Docs cover image", uploaded.file.name);
      return res.status(201).json({
        ok: true,
        mediaUrl: uploaded.file.proxyUrl,
        file: uploaded.file,
        compression: uploaded.compression,
      });
    } catch (error) {
      return next(error);
    }
  }
);

router.post("/docs", requirePermission("docs:write"), async (req, res, next) => {
  try {
    const body = createDocsSchema.parse(req.body);
    const id = `doc-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    const slug = toSlug(body.slug || body.title, id);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    const createdDoc = await createDocsItemRow({
      ...body,
      id,
      slug,
      author: body.author || "EQ14 Editorial Desk",
      publishedDate: body.publishedDate || new Date().toISOString().slice(0, 10),
    });
    await appendAuditEntry(pool, actor, `Published ${body.category} doc`, body.title);
    return res.status(201).json({ ok: true, id, slug, doc: createdDoc });
  } catch (error) {
    return next(error);
  }
});

router.patch("/docs/:id", requirePermission("docs:write"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = patchDocsSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const existing = await findDocsItemById(id);

    const patch = { ...body };
    if (body.slug !== undefined) {
      patch.slug = toSlug(body.slug || body.title || existing?.title || id, id);
    }

    const updatedDoc = await updateDocsItemRow(id, patch);

    if (
      body.coverImageUrl !== undefined &&
      existing?.coverImageUrl &&
      existing.coverImageUrl !== body.coverImageUrl
    ) {
      const stillInGallery = (updatedDoc?.galleryImages || []).some(
        (g) => g.url === existing.coverImageUrl
      );
      if (!stillInGallery) {
        const oldFileId = driveFileIdFromAvatarUrl(existing.coverImageUrl);
        if (oldFileId) await deleteDriveFile(oldFileId);
      }
    }

    await appendAuditEntry(pool, actor, `Updated doc ${id}`, body.title ?? existing?.title ?? id);
    return res.json({ ok: true, doc: updatedDoc });
  } catch (error) {
    return next(error);
  }
});

router.delete("/docs/:id", requirePermission("docs:write"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const existing = await findDocsItemById(id);
    await deleteDocsItemRow(id);
    const driveIds = new Set();
    const coverId = driveFileIdFromAvatarUrl(existing?.coverImageUrl);
    if (coverId) driveIds.add(coverId);
    for (const img of existing?.galleryImages || []) {
      const gId = driveFileIdFromAvatarUrl(img?.url);
      if (gId) driveIds.add(gId);
    }
    for (const fid of driveIds) {
      await deleteDriveFile(fid);
    }
    await appendAuditEntry(pool, actor, `Deleted doc ${id}`, existing?.title ?? id);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

const contentSchema = z.object({
  hero: z.object({
    headlineLines: z.array(z.string().trim().min(1).max(80)).min(1).max(4),
    supportingCopy: z.string().trim().min(10).max(500),
    primaryCtaLabel: z.string().trim().min(2).max(60),
    secondaryCtaLabel: z.string().trim().min(2).max(60),
  }),
  about: z.object({
    eyebrow: z.string().trim().min(2).max(60),
    title: z.string().trim().min(4).max(160),
    statementParagraphs: z.array(z.string().trim().min(10).max(800)).min(1).max(4),
    updatesEnabled: z.boolean().optional().default(true),
    updatesHeading: z.string().trim().min(2).max(80).optional().default("Latest Updates & Docs"),
    updatesCategoryFilter: z
      .enum(["All", "Article", "Blog", "News", "Achievement", "Update"])
      .optional()
      .default("All"),
    updatesMaxItems: z.number().int().min(1).max(20).optional().default(8),
    updatesSpeedSeconds: z.number().int().min(6).max(60).optional().default(22),
  }),
  contact: z.object({
    email: z.string().trim().email().max(254),
    phone: z.string().trim().min(7).max(32),
    address: z.string().trim().min(4).max(200),
  }),
});

router.put("/content", requirePermission("content:write"), async (req, res, next) => {
  try {
    const body = contentSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    await saveSiteContentSections(body);
    await appendAuditEntry(pool, actor, "Published website content", "Hero / About / Contact");
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

const SITE_BUILDER_VIDEO_MIME_TYPES = ["video/mp4", "video/webm", "video/quicktime", "video/ogg"];
const siteBuilderMediaSchema = z.object({
  fileName: z.string().trim().min(1).max(200).optional().default("site-image.jpg"),
  mimeType: z.enum([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/avif",
    ...SITE_BUILDER_VIDEO_MIME_TYPES,
  ]),
  dataBase64: z.string().trim().min(4).max(48 * 1024 * 1024),
});

router.get("/site-builder", requirePermission("content:read"), async (_req, res, next) => {
  try {
    return res.json({ ok: true, config: await getSiteBuilderConfig() });
  } catch (error) {
    return next(error);
  }
});

router.put("/site-builder", requirePermission("content:write"), async (req, res, next) => {
  try {
    const config = req.body?.config;
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return res.status(400).json({ ok: false, error: "A site builder config object is required." });
    }
    const serialized = JSON.stringify(config);
    if (serialized.length > 130000) {
      return res.status(413).json({
        ok: false,
        error: "Content is too large for the Sheet payload. Split long articles into Docs.",
      });
    }
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const saved = await saveSiteBuilderConfig(pool, config);
    await appendAuditEntry(pool, actor, "Published full site content", `${serialized.length} chars`);
    return res.json({ ok: true, config: saved });
  } catch (error) {
    return next(error);
  }
});

router.post(
  "/site-builder/media",
  requirePermission("content:write"),
  express.json({ limit: "64mb" }),
  async (req, res, next) => {
    try {
      const body = siteBuilderMediaSchema.parse(req.body);
      const rawBase64 = body.dataBase64.includes(",")
        ? body.dataBase64.split(",").pop() || ""
        : body.dataBase64;
      const buffer = Buffer.from(rawBase64, "base64");
      const isVideo = SITE_BUILDER_VIDEO_MIME_TYPES.includes(body.mimeType);
      const maxBytes = isVideo ? 36 * 1024 * 1024 : 12 * 1024 * 1024;
      if (buffer.length === 0 || buffer.length > maxBytes) {
        return res.status(400).json({
          ok: false,
          error: isVideo
            ? "Video must be between 1 byte and 36 MB."
            : "Image must be between 1 byte and 12 MB.",
        });
      }
      const pool = await ensureDatabaseReady();
      const safeName = `site-${Date.now()}-${body.fileName.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      const uploaded = await uploadFileToDrive({
        fileName: safeName,
        mimeType: body.mimeType,
        content: buffer,
        subfolder: "SITE_IMAGES",
      });
      if (!uploaded?.ok) {
        return res.status(502).json({
          ok: false,
          error: uploaded?.error || "Drive upload failed.",
          quotaExceeded: Boolean(uploaded?.quotaExceeded),
        });
      }
      clearDriveLibraryCache();
      await appendAuditEntry(
        pool,
        req.adminUser?.email || "Admin Desk",
        isVideo ? "Uploaded site video" : "Uploaded site image",
        safeName
      );
      return res.json({
        ok: true,
        mediaUrl: uploaded.file.proxyUrl,
        file: uploaded.file,
        compression: uploaded.compression,
      });
    } catch (error) {
      return next(error);
    }
  }
);

router.post("/site-builder/rebuild", requirePermission("content:write"), async (req, res, next) => {
  try {
    const pool = await ensureDatabaseReady();
    const config = await getSiteBuilderConfig();
    const webhookUrl = config.rebuildWebhookUrl || (await getSeoConfig(pool))?.geo?.rebuildWebhookUrl || "";
    if (!webhookUrl || !(await assertPublicHttpsTarget(webhookUrl))) {
      return res.status(400).json({
        ok: false,
        error: "No valid public HTTPS rebuild webhook configured in SEO / GEO settings.",
      });
    }
    const resp = await fetch(webhookUrl, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trigger: "eq14-admin-site-builder-sync", timestamp: new Date().toISOString() }),
      signal: AbortSignal.timeout(10000),
    });
    await appendAuditEntry(pool, req.adminUser?.email || "Admin Desk", "Triggered site content rebuild", `HTTP ${resp.status}`);
    return res.json({ ok: resp.ok, status: resp.status });
  } catch (error) {
    return next(error);
  }
});

const emailConfigSchema = z.object({
  mode: z.enum(["smtp", "oauth"]).default("smtp"),
  rateLimitSeconds: z.number().int().min(1).max(60).optional(),
  smtp: z
    .object({
      host: z.string().trim().max(254).optional(),
      port: z.number().int().min(1).max(65535).optional(),
      secure: z.boolean().default(true),
      username: z.string().trim().max(254).optional(),
      password: z.string().max(500).optional(),
      fromName: z.string().trim().max(120).optional(),
      fromEmail: z.string().trim().max(254).optional(),
      imapHost: z.string().trim().max(254).optional(),
      imapPort: z.number().int().min(1).max(65535).optional(),
    })
    .optional(),
  oauth: z
    .object({
      clientId: z.string().trim().max(300).optional(),
      clientSecret: z.string().trim().max(500).optional(),
      redirectUri: z.string().trim().max(500).optional(),
      refreshToken: z.string().trim().max(1200).optional(),
      provider: z.enum(["zoho", "google", "other"]).default("zoho"),
      fromEmail: z.string().trim().max(254).optional(),
      fromName: z.string().trim().max(120).optional(),
    })
    .optional(),
});

const settingsSchema = z.object({
  contactEmail: z.string().trim().email().max(254),
  webhookEndpoint: z.string().trim().max(500),
  enableHoneypot: z.boolean(),
  rateLimitSeconds: z.number().int().min(3).max(120),
  maintenanceBanner: z.boolean(),
  maintenanceMessage: z.string().trim().max(500),
  emailConfig: emailConfigSchema.optional(),
});

router.put("/settings", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const body = settingsSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    await saveAdminSettings(body);
    await appendAuditEntry(pool, actor, "Updated security & portal settings", body.contactEmail);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

// =========================================================================
// EMAIL SENDING (SMTP + OAuth2 with Background Queue for Large Batches)
// =========================================================================

const emailAttachmentSchema = z.object({
  filename: z.string().trim().min(1).max(160),
  contentBase64: z.string().trim().min(1).max(11_000_000),
  contentType: z.string().trim().max(120).optional().default("application/octet-stream"),
});

const recipientVariableSchema = z.object({
  name: z.string().trim().max(120).optional().default(""),
  company: z.string().trim().max(140).optional().default(""),
  role: z.string().trim().max(100).optional().default(""),
});

const emailSendSchema = z.object({
  mode: z.enum(["single", "bulk"]),
  config: emailConfigSchema.optional(),
  recipientEmails: z
    .array(z.string().trim().email().max(254))
    .min(1, "At least one valid recipient email is required")
    .max(500, "Maximum 500 recipients per batch"),
  subject: z.string().trim().min(1, "Subject is required").max(200),
  body: z.string().trim().min(1, "Email body is required").max(150000),
  leadIds: z.array(z.string().trim().min(1).max(80)).max(500).optional().default([]),
  sendRatePerMinute: z.number().int().min(1).max(60).optional(),
  attachments: z.array(emailAttachmentSchema).max(5, "Maximum 5 attachments per email").optional().default([]),
  recipientVariables: z.record(z.string(), recipientVariableSchema).optional(),
});

const emailJobs = new Map();
const MAX_EMAIL_JOBS = 40;

const queueItemAttachments = new Map();
const MAX_QUEUE_ATTACHMENT_ITEMS = 500;

function registerQueueItemAttachments(ids, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return;
  for (const id of ids) {
    if (queueItemAttachments.size >= MAX_QUEUE_ATTACHMENT_ITEMS) {
      const oldestKey = queueItemAttachments.keys().next().value;
      if (oldestKey) queueItemAttachments.delete(oldestKey);
    }
    queueItemAttachments.set(String(id), attachments);
  }
}

function escapeHtmlValue(val) {
  return String(val || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function applyMailMergeTags(template, email, vars = {}, escapeHtml = false) {
  const cleanEmail = String(email || "").trim();
  const rawName = String(vars?.name || "").trim();
  const fallbackName = cleanEmail.split("@")[0]?.replace(/[._-]+/g, " ") || "there";
  const resolvedName = rawName || fallbackName;
  const firstName = resolvedName.split(/\s+/)[0] || resolvedName;
  const company = String(vars?.company || "").trim() || "your team";
  const role = String(vars?.role || "").trim();

  const formatVal = (val) => (escapeHtml ? escapeHtmlValue(val) : val);

  return String(template || "").replace(
    /\{\{\s*(name|first_name|company|email|role)\s*\}\}/gi,
    (_match, key) => {
      switch (String(key).toLowerCase()) {
        case "name":
          return formatVal(resolvedName);
        case "first_name":
          return formatVal(firstName);
        case "company":
          return formatVal(company);
        case "email":
          return formatVal(cleanEmail);
        case "role":
          return formatVal(role);
        default:
          return "";
      }
    }
  );
}

function stripHeaderNewlines(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim();
}

function isLikelyHtml(text) {
  return /<[a-z][\w:-]*(?:\s|>)/i.test(String(text || ""));
}

function formatFromAddress(fromName, fromEmail) {
  const cleanName = stripHeaderNewlines(fromName || "EQ14").replace(/"/g, "");
  const cleanEmail = stripHeaderNewlines(fromEmail || "connect@equation14.com");
  return `"${cleanName}" <${cleanEmail}>`;
}

function mergeEmailConfig(submitted, stored, fallbackContactEmail) {
  const mode = submitted?.mode || stored?.mode || "smtp";
  const mergedSmtp = {
    host: normalizeSmtpHost(submitted?.smtp?.host || stored?.smtp?.host || "smtp.zoho.com"),
    port: Number(submitted?.smtp?.port || stored?.smtp?.port || 465),
    secure: submitted?.smtp?.secure !== undefined
      ? submitted.smtp.secure !== false
      : stored?.smtp?.secure !== false,
    username: stripHeaderNewlines(submitted?.smtp?.username || stored?.smtp?.username || ""),
    password: String(submitted?.smtp?.password || stored?.smtp?.password || ""),
    fromName: stripHeaderNewlines(submitted?.smtp?.fromName || stored?.smtp?.fromName || "EQ14"),
    fromEmail: stripHeaderNewlines(
      submitted?.smtp?.fromEmail ||
        stored?.smtp?.fromEmail ||
        submitted?.smtp?.username ||
        stored?.smtp?.username ||
        fallbackContactEmail ||
        "connect@equation14.com"
    ),
    imapHost: normalizeImapHostInput(
      submitted?.smtp?.imapHost || stored?.smtp?.imapHost || ""
    ),
    imapPort: Number(submitted?.smtp?.imapPort || stored?.smtp?.imapPort || 993),
  };

  const mergedOauth = {
    provider: submitted?.oauth?.provider || stored?.oauth?.provider || "zoho",
    clientId: stripHeaderNewlines(submitted?.oauth?.clientId || stored?.oauth?.clientId || ""),
    clientSecret: stripHeaderNewlines(submitted?.oauth?.clientSecret || stored?.oauth?.clientSecret || ""),
    redirectUri: stripHeaderNewlines(submitted?.oauth?.redirectUri || stored?.oauth?.redirectUri || ""),
    refreshToken: stripHeaderNewlines(submitted?.oauth?.refreshToken || stored?.oauth?.refreshToken || ""),
    fromName: stripHeaderNewlines(submitted?.oauth?.fromName || stored?.oauth?.fromName || "EQ14"),
    fromEmail: stripHeaderNewlines(
      submitted?.oauth?.fromEmail ||
        stored?.oauth?.fromEmail ||
        stored?.smtp?.username ||
        fallbackContactEmail ||
        "connect@equation14.com"
    ),
  };

  const rateLimitSeconds =
    submitted?.rateLimitSeconds ?? stored?.rateLimitSeconds ?? 20;

  return {
    mode,
    rateLimitSeconds,
    smtp: mergedSmtp,
    oauth: mergedOauth,
  };
}

async function exchangeGoogleOauthToken(oauth) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      refresh_token: oauth.refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Google OAuth failed (${res.status})`);
  }
  return String(data.access_token);
}

async function exchangeZohoOauthToken(oauth) {
  const endpoints = [
    "https://accounts.zoho.in/oauth/v2/token",
    "https://accounts.zoho.com/oauth/v2/token",
  ];
  let lastErr = "Zoho OAuth token exchange failed";
  for (const url of endpoints) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: oauth.clientId,
        client_secret: oauth.clientSecret,
        refresh_token: oauth.refreshToken,
        grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.access_token) {
      return {
        accessToken: String(data.access_token),
        region: url.includes(".zoho.in") ? "in" : "com",
      };
    }
    lastErr = String(data.error || data.error_description || `HTTP ${res.status}`);
  }
  throw new Error(lastErr);
}

function chunkBase64Lines(base64Str) {
  return String(base64Str || "")
    .replace(/\s+/g, "")
    .replace(/(.{76})/g, "$1\r\n");
}

function buildMimeMessage({ from, to, subject, body, attachments = [] }) {
  const cleanSubject = stripHeaderNewlines(subject);
  const html = isLikelyHtml(body);
  const contentType = html
    ? "text/html; charset=UTF-8"
    : "text/plain; charset=UTF-8";

  if (!Array.isArray(attachments) || attachments.length === 0) {
    const headers = [
      `From: ${from}`,
      `To: ${stripHeaderNewlines(to)}`,
      `Subject: =?UTF-8?B?${Buffer.from(cleanSubject, "utf8").toString("base64")}?=`,
      "MIME-Version: 1.0",
      `Content-Type: ${contentType}`,
      "Content-Transfer-Encoding: base64",
      "",
      chunkBase64Lines(Buffer.from(String(body || ""), "utf8").toString("base64")),
    ];
    return Buffer.from(headers.join("\r\n"), "utf8").toString("base64url");
  }

  const boundary = `eq14_mix_${crypto.randomBytes(10).toString("hex")}`;
  const parts = [
    `From: ${from}`,
    `To: ${stripHeaderNewlines(to)}`,
    `Subject: =?UTF-8?B?${Buffer.from(cleanSubject, "utf8").toString("base64")}?=`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    `Content-Type: ${contentType}`,
    "Content-Transfer-Encoding: base64",
    "",
    chunkBase64Lines(Buffer.from(String(body || ""), "utf8").toString("base64")),
  ];

  for (const att of attachments) {
    const safeFilename = stripHeaderNewlines(att.filename || "attachment").replace(/"/g, "");
    const mimeType = stripHeaderNewlines(att.contentType || "application/octet-stream");
    parts.push(
      `--${boundary}`,
      `Content-Type: ${mimeType}; name="${safeFilename}"`,
      `Content-Disposition: attachment; filename="${safeFilename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      chunkBase64Lines(att.contentBase64)
    );
  }

  parts.push(`--${boundary}--`, "");
  return Buffer.from(parts.join("\r\n"), "utf8").toString("base64url");
}

async function sendSingleViaGmailApi({ accessToken, from, to, subject, body, attachments = [] }) {
  const raw = buildMimeMessage({ from, to, subject, body, attachments });
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ raw }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gmail API send failed (${res.status})`);
  }
}

function mapNodemailerAttachments(attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
  return attachments.map((att) => ({
    filename: stripHeaderNewlines(att.filename || "attachment"),
    content: Buffer.from(String(att.contentBase64 || ""), "base64"),
    contentType: stripHeaderNewlines(att.contentType || "application/octet-stream"),
  }));
}

async function createMailTransportForConfig(mergedConfig) {
  if (mergedConfig.mode === "smtp") {
    const smtp = mergedConfig.smtp;
    const resolvedHost = normalizeSmtpHost(smtp.host);
    if (!resolvedHost || !smtp.username || !smtp.password) {
      throw new Error("SMTP configuration is incomplete (host, username, and password are required).");
    }
    const portNum = Number(smtp.port || 465);
    const effectiveSecure =
      portNum === 465
        ? true
        : portNum === 587 || portNum === 25 || portNum === 2525
          ? false
          : smtp.secure !== false;

    const transporter = nodemailer.createTransport({
      pool: true,
      maxConnections: 3,
      host: resolvedHost,
      port: portNum,
      secure: effectiveSecure,
      auth: {
        user: smtp.username,
        pass: smtp.password,
      },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000,
    });
    const from = formatFromAddress(smtp.fromName, smtp.fromEmail || smtp.username);
    return {
      verify: () => transporter.verify(),
      sendOne: async (to, subject, body, attachments = []) => {
        const html = isLikelyHtml(body);
        await transporter.sendMail({
          from,
          to: stripHeaderNewlines(to),
          subject: stripHeaderNewlines(subject),
          text: html ? String(body).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : body,
          html: html ? body : undefined,
          attachments: mapNodemailerAttachments(attachments),
        });
      },
      close: () => transporter.close(),
    };
  }

  // OAuth mode
  const oauth = mergedConfig.oauth;
  if (!oauth.clientId || !oauth.clientSecret || !oauth.refreshToken) {
    throw new Error("OAuth configuration is incomplete (Client ID, Client Secret, and Refresh Token are required).");
  }
  const from = formatFromAddress(oauth.fromName, oauth.fromEmail);

  if (oauth.provider === "google") {
    const accessToken = await exchangeGoogleOauthToken(oauth);
    return {
      verify: async () => true,
      sendOne: (to, subject, body, attachments = []) =>
        sendSingleViaGmailApi({ accessToken, from, to, subject, body, attachments }),
      close: () => {},
    };
  }

  if (oauth.provider === "zoho") {
    const { accessToken, region } = await exchangeZohoOauthToken(oauth);
    const smtpHost = region === "in" ? "smtp.zoho.in" : "smtp.zoho.com";
    const transporter = nodemailer.createTransport({
      pool: true,
      maxConnections: 2,
      host: smtpHost,
      port: 465,
      secure: true,
      auth: {
        type: "OAuth2",
        user: oauth.fromEmail,
        accessToken,
      },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000,
    });
    return {
      verify: () => transporter.verify(),
      sendOne: async (to, subject, body, attachments = []) => {
        const html = isLikelyHtml(body);
        await transporter.sendMail({
          from,
          to: stripHeaderNewlines(to),
          subject: stripHeaderNewlines(subject),
          text: html ? String(body).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : body,
          html: html ? body : undefined,
          attachments: mapNodemailerAttachments(attachments),
        });
      },
      close: () => transporter.close(),
    };
  }

  throw new Error('OAuth provider "other" is not supported directly. Choose "google", "zoho", or configure SMTP.');
}

async function runEmailDispatch({
  recipients,
  subject,
  body,
  config,
  ratePerMinute,
  job,
  attachments = [],
  recipientVariables = {},
}) {
  let transport;
  try {
    transport = await createMailTransportForConfig(config);
  } catch (setupError) {
    const errMsg = setupError instanceof Error ? setupError.message : "Email configuration error";
    const failedDetails = recipients.map((email) => ({
      email,
      success: false,
      error: errMsg,
    }));
    if (job) {
      job.details = failedDetails;
      job.processedCount = failedDetails.length;
      job.sentCount = 0;
      job.failedCount = failedDetails.length;
      job.status = "failed";
      job.error = errMsg;
      job.completedAt = new Date().toISOString();
    }
    return { results: failedDetails, fatalError: errMsg };
  }

  const varsMap = new Map(
    Object.entries(recipientVariables || {}).map(([k, v]) => [String(k).toLowerCase(), v])
  );
  const bodyHtml = isLikelyHtml(body);
  const delayMs = ratePerMinute > 0 ? Math.round((60 * 1000) / ratePerMinute) : 0;
  const results = [];

  try {
    for (let i = 0; i < recipients.length; i += 1) {
      const email = recipients[i];
      const vars = varsMap.get(email.toLowerCase()) || {};
      const personalizedSubject = applyMailMergeTags(subject, email, vars, false);
      const personalizedBody = applyMailMergeTags(body, email, vars, bodyHtml);
      try {
        await transport.sendOne(email, personalizedSubject, personalizedBody, attachments);
        results.push({ email, success: true });
      } catch (err) {
        results.push({
          email,
          success: false,
          error: err instanceof Error ? err.message : "Failed to send email",
        });
      }

      if (job) {
        job.details = results;
        job.processedCount = results.length;
        job.sentCount = results.filter((r) => r.success).length;
        job.failedCount = results.filter((r) => !r.success).length;
      }

      if (i < recipients.length - 1 && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  } finally {
    transport.close();
  }

  if (job) {
    job.status = "completed";
    job.completedAt = new Date().toISOString();
  }

  return { results, fatalError: null };
}

router.post(
  "/emails/send",
  requirePermission("settings:write"),
  async (req, res, next) => {
    try {
      const parsed = emailSendSchema.parse(req.body);
      const pool = await ensureDatabaseReady();
      const actor = req.adminUser?.email || "Admin Desk";

      const { contactEmail, emailConfig: storedConfig } = getStoredEmailConfig();
      const mergedConfig = mergeEmailConfig(parsed.config, storedConfig, contactEmail);

      // Deduplicate & normalize recipients while preserving order
      const seen = new Set();
      const uniqueRecipients = [];
      for (const rawEmail of parsed.recipientEmails) {
        const clean = rawEmail.trim().toLowerCase();
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          uniqueRecipients.push(clean);
        }
      }

      const recipients =
        parsed.mode === "single" ? uniqueRecipients.slice(0, 1) : uniqueRecipients;
      const ratePerMinute = Math.max(
        1,
        Math.min(60, parsed.sendRatePerMinute || mergedConfig.rateLimitSeconds || 20)
      );
      const estimatedWaitMs =
        recipients.length > 1
          ? (recipients.length - 1) * Math.round((60 * 1000) / ratePerMinute)
          : 0;

      // For larger / slower batches, run asynchronously so HTTP request never times out
      if (parsed.mode === "bulk" && estimatedWaitMs > 10000) {
        const jobId = `EML-${Date.now().toString(36).toUpperCase()}-${crypto
          .randomBytes(3)
          .toString("hex")
          .toUpperCase()}`;

        if (emailJobs.size >= MAX_EMAIL_JOBS) {
          const oldestKey = emailJobs.keys().next().value;
          if (oldestKey) emailJobs.delete(oldestKey);
        }

        const job = {
          jobId,
          status: "running",
          totalCount: recipients.length,
          processedCount: 0,
          sentCount: 0,
          failedCount: 0,
          details: [],
          error: null,
          createdAt: new Date().toISOString(),
          completedAt: null,
        };
        emailJobs.set(jobId, job);

        void runEmailDispatch({
          recipients,
          subject: parsed.subject,
          body: parsed.body,
          config: mergedConfig,
          ratePerMinute,
          job,
          attachments: parsed.attachments,
          recipientVariables: parsed.recipientVariables,
        }).then(async ({ results }) => {
          const sentCount = results.filter((r) => r.success).length;
          const failedCount = results.filter((r) => !r.success).length;
          try {
            await appendAuditEntry(
              pool,
              actor,
              `Bulk email queued job finished: ${sentCount} sent, ${failedCount} failed`,
              `mode=${parsed.mode}, provider=${mergedConfig.mode}, leads=${parsed.leadIds.length}`
            );
          } catch {
            // Best-effort audit entry after background dispatch
          }
        });

        return res.status(202).json({
          ok: true,
          queued: true,
          jobId,
          status: job.status,
          totalCount: job.totalCount,
          processedCount: 0,
          sentCount: 0,
          failedCount: 0,
          details: [],
        });
      }

      const { results, fatalError } = await runEmailDispatch({
        recipients,
        subject: parsed.subject,
        body: parsed.body,
        config: mergedConfig,
        ratePerMinute,
        job: null,
        attachments: parsed.attachments,
        recipientVariables: parsed.recipientVariables,
      });

      const sentCount = results.filter((r) => r.success).length;
      const failedCount = results.filter((r) => !r.success).length;

      await appendAuditEntry(
        pool,
        actor,
        `Email send (${parsed.mode}): ${sentCount} sent, ${failedCount} failed`,
        `provider=${mergedConfig.mode}, leads=${parsed.leadIds.length}`
      );

      if (!fatalError && results.length > 0) {
        const now = new Date().toISOString();
        const historyRows = results.map((r, idx) => ({
          id: `EQM-${Date.now().toString(36).toUpperCase()}-${idx.toString(36).toUpperCase()}-${crypto
            .randomBytes(2)
            .toString("hex")
            .toUpperCase()}`,
          recipientEmail: r.email,
          recipientName: "",
          company: "",
          contextSummary: parsed.mode === "single" ? "Direct Message" : "Direct Bulk Send",
          subject: parsed.subject,
          body: parsed.body,
          status: r.success ? "sent" : "failed",
          approved: Boolean(r.success),
          sourceFile: parsed.mode === "single" ? "Direct Compose" : "Bulk Compose",
          aiEngine: "manual",
          error: r.error || "",
          createdAt: now,
          sentAt: r.success ? now : "",
          createdBy: actor,
        }));
        try {
          await insertEmailQueueItems(historyRows);
        } catch {
          // Non-fatal if history log insert fails
        }
      }

      if (fatalError) {
        return res.status(400).json({
          ok: false,
          error: fatalError,
          sentCount,
          failedCount,
          details: results,
        });
      }

      return res.json({
        ok: true,
        queued: false,
        sentCount,
        failedCount,
        details: results,
      });
    } catch (error) {
      return next(error);
    }
  }
);

router.get("/emails/jobs/:jobId", requirePermission("settings:write"), (req, res) => {
  const job = emailJobs.get(String(req.params.jobId || ""));
  if (!job) {
    return res.status(404).json({ ok: false, error: "Email dispatch job not found or expired." });
  }
  return res.json({ ok: true, ...job });
});

router.get("/emails/inbox", requirePermission("settings:write"), async (req, res) => {
  try {
    await ensureDatabaseReady();
    const { emailConfig } = getStoredEmailConfig();
    if (!emailConfig || emailConfig.mode !== "smtp" || !emailConfig.smtp?.username || !emailConfig.smtp?.password) {
      return res.json({
        ok: true,
        connected: false,
        imapHost: inferImapHost(emailConfig?.smtp?.imapHost || emailConfig?.smtp?.host || "", emailConfig?.smtp?.username || ""),
        messages: [],
        notice: "Save SMTP host, username & password in Mail Settings to sync built-in IMAP Inbox.",
      });
    }

    const rawHost = emailConfig.smtp.imapHost || emailConfig.smtp.host || "smtp.zoho.com";
    const imapPort = Number(emailConfig.smtp.imapPort || 993);
    const limit = Math.max(5, Math.min(40, Number(req.query.limit) || 25));
    const result = await fetchImapInboxMessages({
      host: rawHost,
      port: imapPort,
      username: emailConfig.smtp.username,
      password: emailConfig.smtp.password,
      limit,
    });

    return res.json({
      ok: true,
      connected: true,
      imapHost: result.imapHost,
      messages: result.messages,
    });
  } catch (error) {
    return res.json({
      ok: true,
      connected: false,
      messages: [],
      notice: error instanceof Error ? error.message : "Unable to connect to IMAP Inbox.",
    });
  }
});

router.post("/emails/test", requirePermission("settings:write"), async (req, res) => {
  try {
    await ensureDatabaseReady();
    const parsedConfig = req.body?.config ? emailConfigSchema.parse(req.body.config) : undefined;
    const { contactEmail, emailConfig: storedConfig } = getStoredEmailConfig();
    const mergedConfig = mergeEmailConfig(parsedConfig, storedConfig, contactEmail);

    const transport = await createMailTransportForConfig(mergedConfig);
    try {
      await transport.verify();
    } finally {
      transport.close();
    }

    let imapConnected = false;
    let imapNotice = "";
    if (mergedConfig.mode === "smtp" && mergedConfig.smtp.username && mergedConfig.smtp.password) {
      try {
        const rawImapHost = mergedConfig.smtp.imapHost || mergedConfig.smtp.host;
        await fetchImapInboxMessages({
          host: rawImapHost,
          port: Number(mergedConfig.smtp.imapPort || 993),
          username: mergedConfig.smtp.username,
          password: mergedConfig.smtp.password,
          limit: 1,
        });
        imapConnected = true;
      } catch (imapErr) {
        imapNotice = imapErr instanceof Error ? imapErr.message : "IMAP unavailable";
      }
    }

    return res.json({
      ok: true,
      mode: mergedConfig.mode,
      smtpHost: mergedConfig.mode === "smtp" ? mergedConfig.smtp.host : mergedConfig.oauth.provider,
      imapConnected,
      imapNotice: imapNotice || undefined,
    });
  } catch (error) {
    return res.status(400).json({
      ok: false,
      error: error instanceof Error ? error.message : "Mail connection verification failed.",
    });
  }
});

// =========================================================================
// AI EXCEL/CSV DRAFTING & PERMISSION-GATED QUEUE
// =========================================================================

let activeQueueWorker = null;

async function startEmailQueueWorker({ pool, config, ratePerMinute, actor }) {
  if (activeQueueWorker) {
    return { alreadyRunning: true, started: false };
  }

  let transport;
  try {
    transport = await createMailTransportForConfig(config);
  } catch (err) {
    return {
      alreadyRunning: false,
      started: false,
      error: err instanceof Error ? err.message : "Mail transport setup is incomplete.",
    };
  }

  const delayMs = ratePerMinute > 0 ? Math.round((60 * 1000) / ratePerMinute) : 0;

  activeQueueWorker = (async () => {
    let sentCount = 0;
    let failedCount = 0;
    try {
      while (true) {
        const { items } = listEmailQueue();
        // FIFO: listEmailQueue returns newest first, so pick oldest approved queued item
        const pending = [...items]
          .reverse()
          .find((item) => item.status === "queued" && item.approved);
        if (!pending) break;

        await updateEmailQueueItem(
          pending.id,
          { status: "sending", error: "" },
          { deferSheetSync: true }
        );

        try {
          const itemAttachments = queueItemAttachments.get(pending.id) || [];
          await transport.sendOne(
            pending.recipientEmail,
            pending.subject,
            pending.body,
            itemAttachments
          );
          queueItemAttachments.delete(pending.id);
          sentCount += 1;
          await updateEmailQueueItem(
            pending.id,
            {
              status: "sent",
              approved: true,
              error: "",
              sentAt: new Date().toISOString(),
            },
            { deferSheetSync: true }
          );
        } catch (sendErr) {
          failedCount += 1;
          await updateEmailQueueItem(
            pending.id,
            {
              status: "failed",
              approved: false,
              error: sendErr instanceof Error ? sendErr.message : "Failed to send",
            },
            { deferSheetSync: true }
          );
        }

        const remainingApproved = listEmailQueue().items.some(
          (it) => it.status === "queued" && it.approved
        );
        if (remainingApproved && delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    } finally {
      transport.close();
      activeQueueWorker = null;
      if (sentCount + failedCount > 0) {
        try {
          await appendAuditEntry(
            pool,
            actor,
            `Mail Queue finished: ${sentCount} sent, ${failedCount} rejected/failed`,
            `provider=${config.mode}`
          );
        } catch {
          // Best-effort audit entry
        }
      }
    }
  })();

  return { alreadyRunning: false, started: true };
}

const aiDraftContactSchema = z.object({
  email: z.string().trim().email().max(254),
  name: z.string().trim().max(120).optional().default(""),
  company: z.string().trim().max(140).optional().default(""),
  role: z.string().trim().max(100).optional().default(""),
  industry: z.string().trim().max(100).optional().default(""),
  city: z.string().trim().max(80).optional().default(""),
  notes: z.string().trim().max(500).optional().default(""),
  extraFields: z.record(z.string(), z.string()).optional(),
});

const aiDraftRequestSchema = z.object({
  contacts: z.array(aiDraftContactSchema).min(1, "At least one valid contact row is required").max(250),
  campaignGoal: z.string().trim().max(500).optional().default(""),
  tone: z.enum(["professional", "concise", "warm"]).optional().default("professional"),
  sourceFile: z.string().trim().max(160).optional().default(""),
  autoSend: z.boolean().optional().default(false),
  config: emailConfigSchema.optional(),
  sendRatePerMinute: z.number().int().min(1).max(60).optional(),
  attachments: z.array(emailAttachmentSchema).max(5).optional().default([]),
});

router.get("/emails/queue", requirePermission("settings:write"), async (_req, res, next) => {
  try {
    await ensureDatabaseReady();
    const { items, stats } = listEmailQueue();
    return res.json({
      ok: true,
      stats,
      items,
      workerRunning: Boolean(activeQueueWorker),
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/emails/ai-draft", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const parsed = aiDraftRequestSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    // Deduplicate contacts by normalized email
    const seen = new Set();
    const uniqueContacts = [];
    for (const c of parsed.contacts) {
      const cleanEmail = c.email.trim().toLowerCase();
      if (!seen.has(cleanEmail)) {
        seen.add(cleanEmail);
        uniqueContacts.push({ ...c, email: cleanEmail });
      }
    }

    const drafts = await generatePersonalizedDrafts(uniqueContacts, {
      campaignGoal: parsed.campaignGoal,
      tone: parsed.tone,
    });

    const now = new Date().toISOString();
    const itemsToInsert = drafts.map((d, idx) => ({
      id: `EQM-${Date.now().toString(36).toUpperCase()}-${idx.toString(36).toUpperCase()}-${crypto
        .randomBytes(2)
        .toString("hex")
        .toUpperCase()}`,
      recipientEmail: d.recipientEmail,
      recipientName: d.recipientName,
      company: d.company,
      contextSummary: d.contextSummary,
      subject: d.subject,
      body: d.body,
      status: "queued",
      approved: Boolean(parsed.autoSend),
      sourceFile: parsed.sourceFile,
      aiEngine: d.aiEngine,
      error: "",
      createdAt: now,
      sentAt: "",
      createdBy: actor,
    }));

    await insertEmailQueueItems(itemsToInsert);
    registerQueueItemAttachments(
      itemsToInsert.map((i) => i.id),
      parsed.attachments
    );

    let autoSendNotice = "";
    if (parsed.autoSend) {
      const { contactEmail, emailConfig: storedConfig } = getStoredEmailConfig();
      const mergedConfig = mergeEmailConfig(parsed.config, storedConfig, contactEmail);
      const ratePerMinute = Math.max(
        1,
        Math.min(60, parsed.sendRatePerMinute || mergedConfig.rateLimitSeconds || 20)
      );
      const workerRes = await startEmailQueueWorker({
        pool,
        config: mergedConfig,
        ratePerMinute,
        actor,
      });
      if (workerRes.error) {
        autoSendNotice = `Drafts queued, but auto-send paused: ${workerRes.error}`;
      }
    }

    await appendAuditEntry(
      pool,
      actor,
      `AI drafted ${itemsToInsert.length} email${itemsToInsert.length === 1 ? "" : "s"} (${
        parsed.autoSend ? "auto-send ON" : "awaiting permission"
      })`,
      parsed.sourceFile || "Excel/CSV Upload"
    );

    const { items, stats } = listEmailQueue();
    return res.json({
      ok: true,
      createdCount: itemsToInsert.length,
      autoSendStarted: Boolean(parsed.autoSend && !autoSendNotice),
      warning: autoSendNotice || undefined,
      stats,
      items,
      workerRunning: Boolean(activeQueueWorker),
    });
  } catch (error) {
    return next(error);
  }
});

const queueItemPatchSchema = z.object({
  subject: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().min(1).max(100000).optional(),
  action: z.enum(["reject", "requeue"]).optional(),
});

router.patch("/emails/queue/:id", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const id = String(req.params.id || "").trim();
    const body = queueItemPatchSchema.parse(req.body);
    await ensureDatabaseReady();

    const patch = {};
    if (body.subject !== undefined) patch.subject = body.subject;
    if (body.body !== undefined) patch.body = body.body;
    if (body.action === "reject") {
      patch.status = "rejected";
      patch.approved = false;
      patch.error = "Rejected by operator";
    } else if (body.action === "requeue") {
      patch.status = "queued";
      patch.approved = false;
      patch.error = "";
    }

    const updated = await updateEmailQueueItem(id, patch);
    if (!updated) {
      return res.status(404).json({ ok: false, error: "Queued email not found." });
    }
    const { items, stats } = listEmailQueue();
    return res.json({ ok: true, item: updated, stats, items, workerRunning: Boolean(activeQueueWorker) });
  } catch (error) {
    return next(error);
  }
});

const queueBulkActionSchema = z.object({
  ids: z.array(z.string().trim().min(1).max(80)).max(500).optional(),
  config: emailConfigSchema.optional(),
  sendRatePerMinute: z.number().int().min(1).max(60).optional(),
  attachments: z.array(emailAttachmentSchema).max(5).optional(),
});

router.post("/emails/queue/approve", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const parsed = queueBulkActionSchema.parse(req.body || {});
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    const { contactEmail, emailConfig: storedConfig } = getStoredEmailConfig();
    const mergedConfig = mergeEmailConfig(parsed.config, storedConfig, contactEmail);
    const ratePerMinute = Math.max(
      1,
      Math.min(60, parsed.sendRatePerMinute || mergedConfig.rateLimitSeconds || 20)
    );

    // Verify mail transport credentials BEFORE approving/dispatching so drafts stay safe on config error
    try {
      const testTransport = await createMailTransportForConfig(mergedConfig);
      testTransport.close();
    } catch (setupErr) {
      return res.status(400).json({
        ok: false,
        error: setupErr instanceof Error ? setupErr.message : "Mail transport settings are incomplete.",
      });
    }

    const approvedCount = await approveEmailQueueItems(parsed.ids);
    if (approvedCount === 0) {
      const { items, stats } = listEmailQueue();
      return res.json({ ok: true, approvedCount: 0, stats, items, workerRunning: Boolean(activeQueueWorker) });
    }

    if (parsed.attachments && parsed.attachments.length > 0) {
      const { items: latestItems } = listEmailQueue();
      const targetIds = latestItems
        .filter((it) => it.status === "queued" && it.approved)
        .map((it) => it.id);
      registerQueueItemAttachments(targetIds, parsed.attachments);
    }

    const workerRes = await startEmailQueueWorker({
      pool,
      config: mergedConfig,
      ratePerMinute,
      actor,
    });
    if (workerRes.error) {
      return res.status(400).json({ ok: false, error: workerRes.error });
    }

    await appendAuditEntry(
      pool,
      actor,
      `Approved ${approvedCount} queued email${approvedCount === 1 ? "" : "s"} for sending`,
      `rate=${ratePerMinute}/min`
    );

    const { items, stats } = listEmailQueue();
    return res.json({
      ok: true,
      approvedCount,
      stats,
      items,
      workerRunning: Boolean(activeQueueWorker),
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/emails/queue/reject", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const parsed = queueBulkActionSchema.parse(req.body || {});
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    const rejectedCount = await rejectPendingEmailQueueItems(parsed.ids);
    if (rejectedCount > 0) {
      await appendAuditEntry(
        pool,
        actor,
        `Rejected ${rejectedCount} queued email${rejectedCount === 1 ? "" : "s"}`,
        "Mail Queue"
      );
    }

    const { items, stats } = listEmailQueue();
    return res.json({ ok: true, rejectedCount, stats, items, workerRunning: Boolean(activeQueueWorker) });
  } catch (error) {
    return next(error);
  }
});

router.delete("/emails/queue/:id", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const id = String(req.params.id || "").trim();
    await ensureDatabaseReady();
    await deleteEmailQueueItem(id);
    const { items, stats } = listEmailQueue();
    return res.json({ ok: true, stats, items, workerRunning: Boolean(activeQueueWorker) });
  } catch (error) {
    return next(error);
  }
});

router.delete("/emails/queue", requirePermission("settings:write"), async (_req, res, next) => {
  try {
    await ensureDatabaseReady();
    const removedCount = await clearEmailQueueHistory();
    const { items, stats } = listEmailQueue();
    return res.json({ ok: true, removedCount, stats, items, workerRunning: Boolean(activeQueueWorker) });
  } catch (error) {
    return next(error);
  }
});

// =========================================================================
// BULK TEMPLATE QUEUEING & DESIGNER SAVED TEMPLATES
// =========================================================================

const templateQueueSchema = z.object({
  contacts: z
    .array(aiDraftContactSchema)
    .min(1, "At least one valid contact row is required")
    .max(500),
  subject: z.string().trim().min(1, "Subject is required").max(200),
  body: z.string().trim().min(1, "Email body is required").max(150000),
  templateName: z.string().trim().max(120).optional().default("HTML Template"),
  sourceFile: z.string().trim().max(160).optional().default(""),
  autoSend: z.boolean().optional().default(false),
  config: emailConfigSchema.optional(),
  sendRatePerMinute: z.number().int().min(1).max(60).optional(),
  attachments: z.array(emailAttachmentSchema).max(5).optional().default([]),
});

router.post(
  "/emails/template-queue",
  requirePermission("settings:write"),
  async (req, res, next) => {
    try {
      const parsed = templateQueueSchema.parse(req.body);
      const pool = await ensureDatabaseReady();
      const actor = req.adminUser?.email || "Admin Desk";

      const seen = new Set();
      const uniqueContacts = [];
      for (const c of parsed.contacts) {
        const cleanEmail = c.email.trim().toLowerCase();
        if (!seen.has(cleanEmail)) {
          seen.add(cleanEmail);
          uniqueContacts.push({ ...c, email: cleanEmail });
        }
      }

      const bodyHtml = isLikelyHtml(parsed.body);
      const now = new Date().toISOString();
      const attachmentSuffix =
        parsed.attachments.length > 0
          ? ` • ${parsed.attachments.length} attachment${parsed.attachments.length === 1 ? "" : "s"}`
          : "";

      const itemsToInsert = uniqueContacts.map((c, idx) => {
        const renderedSubject = applyMailMergeTags(parsed.subject, c.email, c, false);
        const renderedBody = applyMailMergeTags(parsed.body, c.email, c, bodyHtml);
        return {
          id: `EQM-${Date.now().toString(36).toUpperCase()}-${idx.toString(36).toUpperCase()}-${crypto
            .randomBytes(2)
            .toString("hex")
            .toUpperCase()}`,
          recipientEmail: c.email,
          recipientName: c.name || "",
          company: c.company || "",
          contextSummary: `${parsed.templateName}${attachmentSuffix}`,
          subject: renderedSubject,
          body: renderedBody,
          status: "queued",
          approved: Boolean(parsed.autoSend),
          sourceFile: parsed.sourceFile || "Spreadsheet Template Campaign",
          aiEngine: "template",
          error: "",
          createdAt: now,
          sentAt: "",
          createdBy: actor,
        };
      });

      await insertEmailQueueItems(itemsToInsert);
      registerQueueItemAttachments(
        itemsToInsert.map((i) => i.id),
        parsed.attachments
      );

      let autoSendNotice = "";
      if (parsed.autoSend) {
        const { contactEmail, emailConfig: storedConfig } = getStoredEmailConfig();
        const mergedConfig = mergeEmailConfig(parsed.config, storedConfig, contactEmail);
        const ratePerMinute = Math.max(
          1,
          Math.min(60, parsed.sendRatePerMinute || mergedConfig.rateLimitSeconds || 20)
        );
        const workerRes = await startEmailQueueWorker({
          pool,
          config: mergedConfig,
          ratePerMinute,
          actor,
        });
        if (workerRes.error) {
          autoSendNotice = `Queued ${itemsToInsert.length} template messages, but auto-send paused: ${workerRes.error}`;
        }
      }

      await appendAuditEntry(
        pool,
        actor,
        `Queued ${itemsToInsert.length} template email${itemsToInsert.length === 1 ? "" : "s"} (${
          parsed.autoSend ? "auto-send ON" : "awaiting permission"
        })`,
        parsed.sourceFile || parsed.templateName
      );

      const { items, stats } = listEmailQueue();
      return res.json({
        ok: true,
        createdCount: itemsToInsert.length,
        autoSendStarted: Boolean(parsed.autoSend && !autoSendNotice),
        warning: autoSendNotice || undefined,
        stats,
        items,
        workerRunning: Boolean(activeQueueWorker),
      });
    } catch (error) {
      return next(error);
    }
  }
);

const emailTemplateSaveSchema = z.object({
  id: z.string().trim().max(80).optional(),
  name: z.string().trim().min(1, "Template name is required").max(120),
  category: z.string().trim().max(60).optional().default("Custom"),
  subject: z.string().trim().min(1, "Subject is required").max(200),
  htmlBody: z.string().trim().min(1, "HTML template body is required").max(150000),
  accentColor: z.string().trim().max(32).optional().default("#0369a1"),
});

router.get("/emails/templates", requirePermission("settings:write"), async (_req, res, next) => {
  try {
    await ensureDatabaseReady();
    const templates = listEmailTemplates();
    return res.json({ ok: true, templates });
  } catch (error) {
    return next(error);
  }
});

router.post("/emails/templates", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const parsed = emailTemplateSaveSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";

    const id =
      parsed.id && parsed.id.trim()
        ? parsed.id.trim()
        : `EMT-${Date.now().toString(36).toUpperCase()}-${crypto
            .randomBytes(2)
            .toString("hex")
            .toUpperCase()}`;

    const existing = listEmailTemplates().find((t) => t.id === id);
    const saved = await saveEmailTemplateRow({
      id,
      name: parsed.name,
      category: parsed.category,
      subject: parsed.subject,
      htmlBody: parsed.htmlBody,
      accentColor: parsed.accentColor,
      createdAt: existing?.createdAt || new Date().toISOString(),
      createdBy: existing?.createdBy || actor,
    });

    await appendAuditEntry(pool, actor, `Saved email template "${saved.name}"`, saved.id);
    return res.json({ ok: true, template: saved, templates: listEmailTemplates() });
  } catch (error) {
    return next(error);
  }
});

router.delete(
  "/emails/templates/:id",
  requirePermission("settings:write"),
  async (req, res, next) => {
    try {
      const id = String(req.params.id || "").trim();
      const pool = await ensureDatabaseReady();
      const actor = req.adminUser?.email || "Admin Desk";
      await deleteEmailTemplateRow(id);
      await appendAuditEntry(pool, actor, "Deleted email template", id);
      return res.json({ ok: true, templates: listEmailTemplates() });
    } catch (error) {
      return next(error);
    }
  }
);

router.delete("/visitors/:sessionId", requirePermission("visitors:write"), async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    await deleteVisitorSessionById(sessionId);
    await appendAuditEntry(pool, actor, "Deleted visitor session log", sessionId);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

router.delete("/visitors", requirePermission("visitors:write"), async (req, res, next) => {
  try {
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    await clearAllVisitorTelemetry();
    await appendAuditEntry(pool, actor, "Cleared all visitor activity logs", "visitor_sessions");
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

const ROLE_ENUM = z.enum([
  "super_admin",
  "operations_manager",
  "content_editor",
  "analyst_viewer",
  "custom",
]);

const createUserSchema = z.object({
  fullName: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(254),
  passcode: z.string().min(8).max(200),
  roleName: ROLE_ENUM.default("custom"),
  permissions: z.array(z.string().max(64)).default([]),
  isActive: z.boolean().default(true),
});

const patchUserSchema = z.object({
  fullName: z.string().trim().min(2).max(160).optional(),
  roleName: ROLE_ENUM.optional(),
  permissions: z.array(z.string().max(64)).optional(),
  isActive: z.boolean().optional(),
  passcode: z.string().min(8).max(200).optional(),
});

const AVATAR_MIME_EXTENSIONS = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
};

const avatarUploadSchema = z.union([
  z.object({
    avatarUrl: z
      .string()
      .trim()
      .regex(/^\/api\/public\/media\/[A-Za-z0-9_-]{10,120}$/, "Invalid Drive media URL."),
  }),
  z.object({
    mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "image/avif"]),
    dataBase64: z.string().trim().min(4).max(20 * 1024 * 1024),
  }),
]);

function driveFileIdFromAvatarUrl(avatarUrl) {
  const match = String(avatarUrl || "").match(/\/api\/public\/media\/([A-Za-z0-9_-]{10,120})/);
  return match ? match[1] : "";
}

router.post("/profile/avatar", express.json({ limit: "24mb" }), async (req, res, next) => {
  try {
    const body = avatarUploadSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const userId = String(req.adminUser?.id || "USR-ROOT");

    if ("avatarUrl" in body) {
      await updateAdminUserRow(userId, { avatar_url: body.avatarUrl });
      await appendAuditEntry(pool, actor, "Selected profile photo from Drive", actor);
      return res.status(200).json({ ok: true, avatarUrl: body.avatarUrl });
    }

    const rawBase64 = body.dataBase64.includes(",")
      ? body.dataBase64.split(",").pop() || ""
      : body.dataBase64;
    const buffer = Buffer.from(rawBase64, "base64");
    if (buffer.length === 0 || buffer.length > 12 * 1024 * 1024) {
      return res.status(400).json({ ok: false, error: "Photo must be between 1 byte and 12 MB." });
    }

    const previous = await findAdminUserById(pool, userId);
    const extension = AVATAR_MIME_EXTENSIONS[body.mimeType] || "jpg";
    const fileName = `avatar-${userId}-${Date.now()}.${extension}`;

    const uploaded = await uploadFileToDrive({
      fileName,
      mimeType: body.mimeType,
      content: buffer,
      subfolder: "AVATARS",
    });
    if (!uploaded.ok) {
      return res.status(uploaded.quotaExceeded ? 403 : 500).json({
        ok: false,
        error: uploaded.error,
      });
    }

    clearDriveLibraryCache();
    const avatarUrl = uploaded.file.proxyUrl;
    await updateAdminUserRow(userId, { avatar_url: avatarUrl });
    await appendAuditEntry(pool, actor, "Updated profile photo", actor);

    const oldFileId = driveFileIdFromAvatarUrl(previous?.avatarUrl);
    if (oldFileId && oldFileId !== driveFileIdFromAvatarUrl(avatarUrl)) {
      await deleteDriveFile(oldFileId);
    }

    return res.status(201).json({
      ok: true,
      avatarUrl,
      file: uploaded.file,
      compression: uploaded.compression,
    });
  } catch (error) {
    return next(error);
  }
});

router.delete("/profile/avatar", async (req, res, next) => {
  try {
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const userId = String(req.adminUser?.id || "USR-ROOT");
    const previous = await findAdminUserById(pool, userId);
    const oldFileId = driveFileIdFromAvatarUrl(previous?.avatarUrl);

    await updateAdminUserRow(userId, { avatar_url: "" });
    if (oldFileId) await deleteDriveFile(oldFileId);
    await appendAuditEntry(pool, actor, "Removed profile photo", actor);

    return res.json({ ok: true, avatarUrl: "" });
  } catch (error) {
    return next(error);
  }
});

const activityPingSchema = z.object({
  seconds: z.number().int().min(1).max(120),
  pagePath: z.string().trim().max(180).optional().default(""),
});

router.post("/activity/ping", async (req, res, next) => {
  try {
    const body = activityPingSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const userId = String(req.adminUser?.id || "USR-ROOT");
    const current = await findAdminUserById(pool, userId);
    const activeSeconds = Math.min(
      100000000,
      Number(current?.activeSeconds || 0) + body.seconds
    );

    await updateAdminUserRow(userId, {
      active_seconds: String(activeSeconds),
      last_seen_at: new Date().toISOString(),
      last_page_path: body.pagePath,
    });

    return res.json({ ok: true, activeSeconds });
  } catch (error) {
    return next(error);
  }
});

router.get("/users", requirePermission("iam:manage"), async (_req, res, next) => {
  try {
    const pool = await ensureDatabaseReady();
    const users = await listAdminUsers(pool);
    return res.json({ ok: true, users });
  } catch (error) {
    return next(error);
  }
});

router.get("/users/:id/activity", requirePermission("iam:manage"), async (req, res, next) => {
  try {
    const summary = await getIamUserActivitySummary(req.params.id);
    if (!summary) {
      return res.status(404).json({ ok: false, error: "IAM user not found." });
    }
    return res.json({ ok: true, ...summary });
  } catch (error) {
    return next(error);
  }
});

router.post("/users", requirePermission("iam:manage"), async (req, res, next) => {
  try {
    const body = createUserSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Main Administrator";
    const normalizedEmail = body.email.toLowerCase();

    const existing = await findAdminUserByEmail(pool, normalizedEmail);
    if (existing) {
      return res.status(409).json({ ok: false, error: "An admin user with this email already exists." });
    }

    const resolvedPerms =
      body.roleName === "custom"
        ? normalizePermissions(body.permissions)
        : resolveRolePermissions(body.roleName, body.permissions);

    const id = `USR-${Date.now().toString(36).toUpperCase()}-${crypto
      .randomBytes(2)
      .toString("hex")
      .toUpperCase()}`;
    const passwordHash = hashPassword(body.passcode);

    await createAdminUserRow({
      id,
      full_name: body.fullName,
      email: normalizedEmail,
      password_hash: passwordHash,
      role_name: body.roleName,
      permissions: JSON.stringify(body.roleName === "super_admin" ? ["*"] : resolvedPerms),
      is_active: body.isActive ? "1" : "0",
      is_root: "0",
      last_login_at: "",
      created_by: actor,
      created_at: new Date().toISOString(),
    });

    await appendAuditEntry(pool, actor, `Created IAM user (${body.roleName})`, normalizedEmail);
    const created = await findAdminUserById(pool, id);
    return res.status(201).json({ ok: true, id, user: created });
  } catch (error) {
    return next(error);
  }
});

router.patch("/users/:id", requirePermission("iam:manage"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = patchUserSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Main Administrator";

    const target = await findAdminUserById(pool, id);
    if (!target) {
      return res.status(404).json({ ok: false, error: "IAM user not found." });
    }

    if (target.isRoot) {
      if (body.isActive === false) {
        return res.status(400).json({ ok: false, error: "Cannot suspend the primary Main Admin." });
      }
      if (body.roleName && body.roleName !== "super_admin") {
        return res.status(400).json({ ok: false, error: "Main Admin role cannot be downgraded." });
      }
    }

    const patch = {};

    if (body.fullName !== undefined) {
      patch.full_name = body.fullName;
    }

    if (body.roleName !== undefined || body.permissions !== undefined) {
      const nextRole = target.isRoot ? "super_admin" : body.roleName ?? target.roleName;
      const nextPerms =
        nextRole === "super_admin"
          ? ["*"]
          : nextRole === "custom"
            ? normalizePermissions(body.permissions ?? target.permissions)
            : resolveRolePermissions(nextRole, body.permissions);

      patch.role_name = nextRole;
      patch.permissions = JSON.stringify(nextPerms);
    }

    if (body.isActive !== undefined && !target.isRoot) {
      if (target.id === req.adminUser?.id && body.isActive === false) {
        return res.status(400).json({ ok: false, error: "Cannot suspend your own active session." });
      }
      patch.is_active = body.isActive ? "1" : "0";
    }

    if (body.passcode !== undefined) {
      patch.password_hash = hashPassword(body.passcode);
    }

    if (Object.keys(patch).length > 0) {
      await updateAdminUserRow(id, patch);
      if (
        patch.is_active === "0" ||
        patch.password_hash !== undefined ||
        patch.role_name !== undefined ||
        patch.permissions !== undefined
      ) {
        invalidateUserTokens(id);
      }
      await appendAuditEntry(pool, actor, "Updated IAM permissions / status", target.email);
    }

    const updated = await findAdminUserById(pool, id);
    return res.json({ ok: true, user: updated });
  } catch (error) {
    return next(error);
  }
});

router.delete("/users/:id", requirePermission("iam:manage"), async (req, res, next) => {
  try {
    const { id } = req.params;
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Main Administrator";

    const target = await findAdminUserById(pool, id);
    if (!target) {
      return res.status(404).json({ ok: false, error: "IAM user not found." });
    }
    if (target.isRoot) {
      return res.status(400).json({ ok: false, error: "Primary Main Admin account cannot be deleted." });
    }
    if (target.id === req.adminUser?.id) {
      return res.status(400).json({ ok: false, error: "Cannot delete your own active account." });
    }

    await deleteAdminUserRow(id);
    invalidateUserTokens(id);
    await appendAuditEntry(pool, actor, "Deleted IAM user", target.email);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

// =========================================================================
// GOOGLE DRIVE STORAGE & SNAPSHOT BACKUPS
// =========================================================================

const DRIVE_LIBRARY_CACHE_TTL_MS = 30 * 1000;
let driveLibraryCache = null;

function clearDriveLibraryCache() {
  driveLibraryCache = null;
}

router.get("/media/library", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const force = req.query.fresh === "1";
    const now = Date.now();
    if (!force && driveLibraryCache && now - driveLibraryCache.fetchedAt < DRIVE_LIBRARY_CACHE_TTL_MS) {
      return res.json({
        ok: true,
        connected: driveLibraryCache.connected,
        files: driveLibraryCache.files,
      });
    }
    const drive = await inspectDriveStorage();
    const rawFiles = Array.isArray(drive?.files) ? drive.files : [];
    const mediaFiles = rawFiles.filter((f) => {
      const mime = String(f.mimeType || "").toLowerCase();
      const folder = String(f.folderPath || "").toUpperCase();
      if (folder.includes("BACKUPS")) return false;
      return (mime.startsWith("image/") && mime !== "image/svg+xml") || mime.startsWith("video/");
    });
    driveLibraryCache = {
      fetchedAt: now,
      connected: Boolean(drive?.connected),
      files: mediaFiles,
    };
    return res.json({
      ok: Boolean(drive?.ok),
      connected: Boolean(drive?.connected),
      files: mediaFiles,
      ...(drive?.error ? { error: drive.error } : {}),
    });
  } catch (error) {
    return next(error);
  }
});

router.get("/storage/drive", requirePermission("settings:read"), async (_req, res, next) => {
  try {
    const authMeta = getGoogleAuthMetadata();
    const drive = await inspectDriveStorage();
    return res.json({
      ok: true,
      spreadsheetId: authMeta.spreadsheetId,
      drive,
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/storage/backup", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const snapshot = await exportFullDatabaseSnapshot();
    const fileName = `eq14-sheets-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    const serialized = JSON.stringify(snapshot, null, 2);

    const uploaded = await uploadFileToDrive({
      fileName,
      mimeType: "application/json",
      content: serialized,
      subfolder: "BACKUPS",
    });

    if (uploaded.ok) {
      await appendAuditEntry(pool, actor, "Saved database backup to Google Drive", fileName);
      return res.json({ ok: true, mode: "drive", file: uploaded.file });
    }

    await appendAuditEntry(pool, actor, "Exported database snapshot JSON", fileName);
    return res.json({
      ok: true,
      mode: "download",
      quotaWarning: uploaded.error,
      fileName,
      snapshot,
    });
  } catch (error) {
    return next(error);
  }
});

const uploadDriveSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(3).max(120),
  subfolder: z.string().trim().max(60).optional().default("MEDIA"),
  dataBase64: z.string().trim().min(4).max(28 * 1024 * 1024),
});

const ALLOWED_UPLOAD_MIME_PREFIXES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "application/pdf",
  "application/json",
  "text/plain",
  "text/csv",
];

router.post(
  "/storage/upload",
  requirePermission("settings:write"),
  express.json({ limit: "25mb" }),
  async (req, res, next) => {
    try {
      const body = uploadDriveSchema.parse(req.body);
      if (!ALLOWED_UPLOAD_MIME_PREFIXES.includes(body.mimeType.toLowerCase())) {
        return res.status(400).json({
          ok: false,
          error: `Unsupported file type (${body.mimeType}). Allowed: JPEG, PNG, WebP, GIF, AVIF, PDF, JSON, TXT, CSV.`,
        });
      }

      const rawBase64 = body.dataBase64.includes(",")
        ? body.dataBase64.split(",").pop() || ""
        : body.dataBase64;
      const buffer = Buffer.from(rawBase64, "base64");
      if (buffer.length === 0 || buffer.length > 15 * 1024 * 1024) {
        return res.status(400).json({
          ok: false,
          error: "File size must be between 1 byte and 15 MB.",
        });
      }

      const pool = await ensureDatabaseReady();
      const actor = req.adminUser?.email || "Admin Desk";
      const uploaded = await uploadFileToDrive({
        fileName: body.fileName.replace(/[\\/:*?"<>|]/g, "_"),
        mimeType: body.mimeType,
        content: buffer,
        subfolder: body.subfolder,
      });

      if (!uploaded.ok) {
        return res.status(uploaded.quotaExceeded ? 403 : 500).json({
          ok: false,
          quotaExceeded: Boolean(uploaded.quotaExceeded),
          error: uploaded.error,
        });
      }

      clearDriveLibraryCache();
      await appendAuditEntry(pool, actor, "Uploaded file to Google Drive", uploaded.file.name);
      return res.status(201).json({
        ok: true,
        file: uploaded.file,
        compression: uploaded.compression,
      });
    } catch (error) {
      return next(error);
    }
  }
);

router.delete("/storage/files/:fileId", requirePermission("settings:write"), async (req, res, next) => {
  try {
    const { fileId } = req.params;
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const deleted = await deleteDriveFile(fileId);
    if (!deleted.ok) {
      return res.status(deleted.status).json({ ok: false, error: "Failed to remove Google Drive file." });
    }
    clearDriveLibraryCache();
    await appendAuditEntry(pool, actor, "Removed Google Drive file", fileId);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

// =========================================================================
// SEO, AEO & GEO MANAGEMENT, RANKING SYNC & LIVE MARKET TRENDS
// =========================================================================

const keywordItemSchema = z.object({
  keyword: z.string().trim().min(1).max(200),
  status: z.enum(["active", "performing", "underperforming", "paused"]).default("active"),
  source: z.enum(["manual", "gsc", "utm", "trend", "referrer"]).default("manual"),
  impressions: z.number().int().min(0).default(0),
  clicks: z.number().int().min(0).default(0),
  position: z.number().nullable().default(null),
  ctr: z.number().min(0).default(0),
  replacedFrom: z.string().max(200).optional(),
  updatedAt: z.string().max(64).default(() => new Date().toISOString()),
});

const seoPageSchema = z.object({
  path: z.string().trim().min(1).max(255),
  label: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(180),
  description: z.string().trim().min(10).max(2000),
  ogTitle: z.string().trim().max(180).default(""),
  ogDescription: z.string().trim().max(2000).default(""),
  ogImage: z.string().trim().max(400).default(""),
  indexable: z.boolean().default(true),
  follow: z.boolean().default(true),
  priority: z.number().min(0).max(1).default(0.8),
  changeFrequency: z.enum(["always", "hourly", "daily", "weekly", "monthly", "yearly", "never"]).default("monthly"),
  keywords: z.array(keywordItemSchema).max(120),
});

const faqItemSchema = z.object({
  question: z.string().trim().min(2).max(300),
  answer: z.string().trim().min(2).max(2000),
});

const faqCollectionSchema = z.object({
  eyebrow: z.string().trim().min(1).max(100),
  heading: z.string().trim().min(2).max(160),
  subheading: z.string().trim().max(400).default(""),
  path: z.string().trim().min(1).max(120),
  items: z.array(faqItemSchema).max(25),
});

const seoConfigSchema = z.object({
  pages: z.array(seoPageSchema).min(1).max(30),
  aeo: z.object({
    organization: z.object({
      name: z.string().trim().min(1).max(120),
      legalName: z.string().trim().min(1).max(160),
      slogan: z.string().trim().max(200).default(""),
      description: z.string().trim().min(10).max(2000),
      email: z.string().trim().email().max(254),
      phone: z.string().trim().min(5).max(40),
      streetAddress: z.string().trim().min(2).max(200),
      addressLocality: z.string().trim().min(2).max(100),
      addressCountry: z.string().trim().min(2).max(10),
      areaServed: z.string().trim().min(2).max(160),
    }),
    faqs: z.object({
      home: faqCollectionSchema,
      training: faqCollectionSchema,
      canvas: faqCollectionSchema,
    }),
  }),
  geo: z.object({
    llmsTxt: z.string().trim().min(20).max(32000),
    aiCrawlers: z.array(
      z.object({
        userAgent: z.string().trim().min(1).max(100),
        allow: z.boolean(),
      })
    ).max(40),
    rebuildWebhookUrl: z.string().trim().max(500).default(""),
  }),
  gscConfig: z.object({
    connected: z.boolean().default(false),
    siteUrl: z.string().trim().min(4).max(255).default("https://www.equation14.com/"),
    lastSyncedAt: z.string().max(64).default(""),
  }).optional(),
  ga4Config: z.object({
    connected: z.boolean().default(false),
    propertyId: z.string().trim().max(40).default(""),
    measurementId: z.string().trim().max(32).default("G-3V20G0TXMF"),
    lastSyncedAt: z.string().max(64).default(""),
  }).optional(),
});

function reconcileKeywordsWithMetrics(seoConfig, metricRows) {
  const byKeyword = new Map();
  for (const row of metricRows) {
    const key = String(row.keyword || "").trim().toLowerCase();
    if (!key) continue;
    const prev = byKeyword.get(key);
    if (!prev) {
      byKeyword.set(key, { ...row });
    } else {
      prev.impressions += Number(row.impressions || 0);
      prev.clicks += Number(row.clicks || 0);
      if (row.position !== null && row.position !== undefined) {
        prev.position =
          prev.position === null
            ? Number(row.position)
            : Number(((prev.position + Number(row.position)) / 2).toFixed(2));
      }
      prev.ctr = prev.impressions > 0 ? Number((prev.clicks / prev.impressions).toFixed(4)) : 0;
    }
  }

  const nowIso = new Date().toISOString();
  const nextPages = seoConfig.pages.map((page) => ({
    ...page,
    keywords: page.keywords.map((kw) => {
      const m = byKeyword.get(kw.keyword.trim().toLowerCase());
      if (!m) {
        if (kw.status === "paused") return kw;
        return metricRows.length > 0 && kw.clicks === 0 && kw.impressions === 0
          ? { ...kw, status: "underperforming", updatedAt: nowIso }
          : kw;
      }
      const isPerforming = m.clicks >= 1 || (m.impressions >= 15 && (m.position ?? 99) <= 20);
      return {
        ...kw,
        source: m.source || "gsc",
        impressions: Number(m.impressions || 0),
        clicks: Number(m.clicks || 0),
        position: m.position !== null && m.position !== undefined ? Number(m.position) : null,
        ctr: Number(m.ctr || 0),
        status: kw.status === "paused" ? "paused" : isPerforming ? "performing" : "underperforming",
        updatedAt: nowIso,
      };
    }),
  }));

  return { ...seoConfig, pages: nextPages };
}

router.put("/seo", requirePermission("seo:write"), async (req, res, next) => {
  try {
    const body = seoConfigSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const saved = await saveSeoConfig(pool, body);
    await appendAuditEntry(pool, actor, "Published SEO, AEO & GEO settings", "seo_config");
    return res.json({ ok: true, seoConfig: saved });
  } catch (error) {
    return next(error);
  }
});

router.get("/seo/insights", requirePermission("seo:read"), async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const pool = await ensureDatabaseReady();
    const insights = await fetchSeoInsights(pool);
    return res.json({ ok: true, insights });
  } catch (error) {
    return next(error);
  }
});

router.get("/seo/verify-endpoints", requirePermission("seo:read"), async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const rawOrigin = (process.env.PUBLIC_SITE_URL || "https://www.equation14.com").trim().replace(/\/+$/, "");
    const safeOrigin = isSafePublicHttpsUrl(rawOrigin) ? rawOrigin : "https://www.equation14.com";

    const probe = async (url) => {
      try {
        const r = await fetch(url, {
          headers: { "User-Agent": "EQ14-SEO-Verifier/1.0" },
          signal: AbortSignal.timeout(6500),
        });
        const text = r.ok ? await r.text() : "";
        return { ok: r.ok, status: r.status, length: text.length, text };
      } catch {
        return { ok: false, status: 0, length: 0, text: "" };
      }
    };

    const [robots, llms, sitemap, home] = await Promise.all([
      probe(`${safeOrigin}/robots.txt`),
      probe(`${safeOrigin}/llms.txt`),
      probe(`${safeOrigin}/sitemap.xml`),
      probe(`${safeOrigin}/`),
    ]);

    const allowedBots = (robots.text.match(/Allow:\s*\//gi) || []).length;
    const urlCount = (sitemap.text.match(/<loc>/gi) || []).length;

    return res.json({
      ok: true,
      checkedAt: new Date().toISOString(),
      siteOrigin: safeOrigin,
      checks: {
        robotsTxt: { ok: robots.ok && robots.text.includes("User-"), status: robots.status, allowedDirectives: allowedBots },
        llmsTxt: { ok: llms.ok && llms.length > 100, status: llms.status, bytes: llms.length },
        sitemapXml: { ok: sitemap.ok && urlCount > 0, status: sitemap.status, urls: urlCount },
        faqSchema: { ok: home.ok && home.text.includes("FAQPage") },
        orgSchema: { ok: home.ok && (home.text.includes("EducationalOrganization") || home.text.includes("Organization")) },
        ga4Tag: { ok: home.ok && home.text.includes("G-3V20G0TXMF") },
      },
    });
  } catch (error) {
    return next(error);
  }
});

const importGscSchema = z.object({
  replaceExisting: z.boolean().default(false),
  rows: z.array(
    z.object({
      keyword: z.string().trim().min(1).max(200),
      pagePath: z.string().trim().max(255).optional().default("/"),
      impressions: z.number().min(0).default(0),
      clicks: z.number().min(0).default(0),
      ctr: z.number().min(0).optional(),
      position: z.number().min(0).nullable().optional(),
    })
  ).min(1).max(1000),
});

router.post("/seo/import-gsc", requirePermission("seo:write"), async (req, res, next) => {
  try {
    const body = importGscSchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const normalizedRows = body.rows.map((r) => {
      let path = r.pagePath || "/";
      if (path.startsWith("http://") || path.startsWith("https://")) {
        try {
          path = new URL(path).pathname || "/";
        } catch {
          path = "/";
        }
      }
      return {
        keyword: r.keyword,
        pagePath: path,
        source: "gsc",
        impressions: r.impressions,
        clicks: r.clicks,
        ctr: r.ctr ?? (r.impressions > 0 ? r.clicks / r.impressions : 0),
        position: r.position ?? null,
      };
    });

    const importedCount = await upsertKeywordMetrics(pool, normalizedRows, body.replaceExisting);
    const currentSeo = await getSeoConfig(pool);
    const reconciled = reconcileKeywordsWithMetrics(currentSeo, normalizedRows);
    reconciled.gscConfig = {
      ...(reconciled.gscConfig || {}),
      connected: true,
      siteUrl: reconciled.gscConfig?.siteUrl || "https://equation14.com/",
      lastSyncedAt: new Date().toISOString(),
    };
    const savedSeo = await saveSeoConfig(pool, reconciled);
    const insights = await fetchSeoInsights(pool);
    await appendAuditEntry(
      pool,
      actor,
      `Imported ${importedCount} GSC ranking keywords`,
      savedSeo.gscConfig?.siteUrl || "equation14.com"
    );
    return res.json({ ok: true, importedCount, seoConfig: savedSeo, insights });
  } catch (error) {
    return next(error);
  }
});

const gscSyncSchema = z.object({
  siteUrl: z
    .string()
    .trim()
    .optional()
    .transform((val) => val || (process.env.GSC_SITE_URL || "sc-domain:equation14.com").trim())
    .refine(
      (val) => /^https?:\/\//i.test(val) || /^sc-domain:/i.test(val),
      "Enter a valid Search Console property URL (https://... or sc-domain:...)."
    ),
  accessToken: z.string().trim().min(10).max(4000).optional(),
  days: z.number().int().min(1).max(90).default(28),
});

async function queryGscAnalytics(siteUrl, token, payload) {
  const apiUrl = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
    siteUrl
  )}/searchAnalytics/query`;
  return fetch(apiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12000),
  });
}

router.post("/seo/gsc-sync", requirePermission("seo:write"), async (req, res, next) => {
  try {
    const body = gscSyncSchema.parse(req.body);
    let token = body.accessToken || process.env.GSC_ACCESS_TOKEN || "";
    let usedServiceAccount = false;
    let saError = "";
    if (!token) {
      try {
        token = await getSearchConsoleAccessToken();
        usedServiceAccount = Boolean(token);
      } catch (err) {
        saError = err instanceof Error ? err.message : String(err);
        token = "";
      }
    }
    if (!token) {
      return res.status(400).json({
        ok: false,
        error:
          (saError ? `${saError} — ` : "") +
          "Paste a GSC OAuth token, add the Service Account email in GSC Users, or use Upload GSC CSV.",
      });
    }

    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - body.days);
    const fmt = (d) => d.toISOString().slice(0, 10);
    const startDate = fmt(start);
    const endDate = fmt(end);

    let resolvedSiteUrl = body.siteUrl;
    let queryResp = await queryGscAnalytics(resolvedSiteUrl, token, {
      startDate,
      endDate,
      dimensions: ["query", "page"],
      dataState: "all",
      rowLimit: 250,
    });

    // If configured URL lacks permission or is mismatched, auto-detect accessible property from GSC /sites
    if (!queryResp.ok && (queryResp.status === 401 || queryResp.status === 403 || queryResp.status === 404)) {
      try {
        const sitesResp = await fetch("https://searchconsole.googleapis.com/webmasters/v3/sites", {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(8000),
        });
        if (sitesResp.ok) {
          const sitesJson = await sitesResp.json();
          const entries = Array.isArray(sitesJson?.siteEntry) ? sitesJson.siteEntry : [];
          const accessible =
            entries.find((e) => String(e.siteUrl || "").includes("equation14.com")) || entries[0];
          if (accessible?.siteUrl && accessible.siteUrl !== resolvedSiteUrl) {
            const retryResp = await queryGscAnalytics(accessible.siteUrl, token, {
              startDate,
              endDate,
              dimensions: ["query", "page"],
              dataState: "all",
              rowLimit: 250,
            });
            if (retryResp.ok) {
              resolvedSiteUrl = String(accessible.siteUrl);
              queryResp = retryResp;
            }
          }
        }
      } catch {
        // Keep original response error below
      }
    }

    if (!queryResp.ok) {
      const errText = await queryResp.text().catch(() => "");
      const saHint =
        usedServiceAccount && (queryResp.status === 401 || queryResp.status === 403)
          ? ` Make sure Google Search Console API is enabled and Service Account (${getGoogleAuthMetadata().clientEmail || "configured service account"}) is added under GSC Settings -> Users and permissions.`
          : "";
      return res.status(queryResp.status).json({
        ok: false,
        error: `Google Search Console API returned ${queryResp.status}: ${errText.slice(0, 200)}${saHint}`,
      });
    }

    const [queryOnlyResp, totalsResp, pagesResp, dateResp, sitemapsResp] = await Promise.all([
      queryGscAnalytics(resolvedSiteUrl, token, {
        startDate,
        endDate,
        dimensions: ["query"],
        dataState: "all",
        rowLimit: 250,
      }).catch(() => null),
      queryGscAnalytics(resolvedSiteUrl, token, {
        startDate,
        endDate,
        dimensions: [],
        dataState: "all",
      }).catch(() => null),
      queryGscAnalytics(resolvedSiteUrl, token, {
        startDate,
        endDate,
        dimensions: ["page"],
        dataState: "all",
        rowLimit: 25,
      }).catch(() => null),
      queryGscAnalytics(resolvedSiteUrl, token, {
        startDate,
        endDate,
        dimensions: ["date"],
        dataState: "all",
      }).catch(() => null),
      fetch(
        `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
          resolvedSiteUrl
        )}/sitemaps`,
        { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) }
      ).catch(() => null),
    ]);

    const gscJson = await queryResp.json();
    const rawRows = Array.isArray(gscJson?.rows) ? gscJson.rows : [];
    const parsedRows = rawRows.map((row) => {
      const query = String(row.keys?.[0] || "").trim();
      let pagePath;
      try {
        pagePath = new URL(String(row.keys?.[1] || "https://equation14.com/")).pathname || "/";
      } catch {
        pagePath = "/";
      }
      return {
        keyword: query,
        pagePath,
        source: "gsc",
        clicks: Number(row.clicks || 0),
        impressions: Number(row.impressions || 0),
        ctr: Number(row.ctr || 0),
        position: Number(row.position || 0),
      };
    });

    // If query+page was anonymized at low volume, merge property-level query rows
    if (parsedRows.length === 0 && queryOnlyResp?.ok) {
      const qoJson = await queryOnlyResp.json().catch(() => null);
      const qoRows = Array.isArray(qoJson?.rows) ? qoJson.rows : [];
      for (const row of qoRows) {
        const query = String(row.keys?.[0] || "").trim();
        if (!query) continue;
        parsedRows.push({
          keyword: query,
          pagePath: "/",
          source: "gsc",
          clicks: Number(row.clicks || 0),
          impressions: Number(row.impressions || 0),
          ctr: Number(row.ctr || 0),
          position: Number(row.position || 0),
        });
      }
    }

    const totalsJson = totalsResp?.ok ? await totalsResp.json().catch(() => null) : null;
    const totalRow = Array.isArray(totalsJson?.rows) ? totalsJson.rows[0] : null;
    const pagesJson = pagesResp?.ok ? await pagesResp.json().catch(() => null) : null;
    const dateJson = dateResp?.ok ? await dateResp.json().catch(() => null) : null;
    const sitemapsJson = sitemapsResp?.ok ? await sitemapsResp.json().catch(() => null) : null;
    const gscDateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" });

    const gscInsights = {
      siteUrl: resolvedSiteUrl,
      days: body.days,
      fetchedAt: new Date().toISOString(),
      totals: {
        clicks: Number(totalRow?.clicks || 0),
        impressions: Number(totalRow?.impressions || 0),
        ctr: Number(((Number(totalRow?.ctr || 0)) * 100).toFixed(2)),
        position: totalRow?.position ? Number(Number(totalRow.position).toFixed(1)) : null,
      },
      topPages: (() => {
        const merged = new Map();
        for (const r of Array.isArray(pagesJson?.rows) ? pagesJson.rows : []) {
          let pagePath;
          try {
            pagePath = new URL(String(r.keys?.[0] || "https://equation14.com/")).pathname || "/";
          } catch {
            pagePath = String(r.keys?.[0] || "/");
          }
          const normalizedPath = pagePath === "/" ? "/" : pagePath.replace(/\/+$/, "") + "/";
          const clicks = Number(r.clicks || 0);
          const impressions = Number(r.impressions || 0);
          const pos = r.position ? Number(r.position) : null;
          const prev = merged.get(normalizedPath) || {
            pagePath: normalizedPath,
            clicks: 0,
            impressions: 0,
            weightedPosSum: 0,
            weightedPosCount: 0,
          };
          prev.clicks += clicks;
          prev.impressions += impressions;
          if (pos !== null) {
            const weight = Math.max(1, impressions);
            prev.weightedPosSum += pos * weight;
            prev.weightedPosCount += weight;
          }
          merged.set(normalizedPath, prev);
        }
        return [...merged.values()]
          .map((item) => ({
            pagePath: item.pagePath,
            clicks: item.clicks,
            impressions: item.impressions,
            ctr: item.impressions > 0 ? Number(((item.clicks / item.impressions) * 100).toFixed(2)) : 0,
            position:
              item.weightedPosCount > 0
                ? Number((item.weightedPosSum / item.weightedPosCount).toFixed(1))
                : null,
          }))
          .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
      })(),
      dailyTrend: (Array.isArray(dateJson?.rows) ? dateJson.rows : []).slice(-14).map((r) => {
        const iso = String(r.keys?.[0] || "");
        const parsed = iso ? new Date(`${iso}T00:00:00Z`) : null;
        const label = parsed && !Number.isNaN(parsed.getTime()) ? gscDateFmt.format(parsed) : iso;
        return {
          dateKey: iso,
          label,
          clicks: Number(r.clicks || 0),
          impressions: Number(r.impressions || 0),
          ctr: Number(((Number(r.ctr || 0)) * 100).toFixed(2)),
          position: r.position ? Number(Number(r.position).toFixed(1)) : null,
        };
      }),
      sitemaps: (Array.isArray(sitemapsJson?.sitemap) ? sitemapsJson.sitemap : []).map((sm) => {
        const contents = Array.isArray(sm.contents) ? sm.contents : [];
        const submitted = contents.reduce((sum, c) => sum + Number(c.submitted || 0), 0);
        const indexed = contents.reduce((sum, c) => sum + Number(c.indexed || 0), 0);
        return {
          path: String(sm.path || ""),
          lastSubmitted: String(sm.lastSubmitted || ""),
          lastDownloaded: String(sm.lastDownloaded || ""),
          warnings: Number(sm.warnings || 0),
          errors: Number(sm.errors || 0),
          submitted,
          indexed,
        };
      }),
    };

    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    const importedCount = await upsertKeywordMetrics(pool, parsedRows, true);
    await saveGscInsights(pool, gscInsights);
    const currentSeo = await getSeoConfig(pool);
    const reconciled = reconcileKeywordsWithMetrics(currentSeo, parsedRows);
    reconciled.gscConfig = {
      connected: true,
      siteUrl: resolvedSiteUrl,
      lastSyncedAt: gscInsights.fetchedAt,
    };
    const savedSeo = await saveSeoConfig(pool, reconciled);
    const insights = await fetchSeoInsights(pool);
    await appendAuditEntry(
      pool,
      actor,
      `Synced GSC (${importedCount} queries, ${gscInsights.totals.impressions} impr)`,
      resolvedSiteUrl
    );

    return res.json({ ok: true, importedCount, seoConfig: savedSeo, insights, gscInsights });
  } catch (error) {
    return next(error);
  }
});

const resubmitSitemapSchema = z.object({
  siteUrl: z
    .string()
    .trim()
    .optional()
    .transform((val) => val || (process.env.GSC_SITE_URL || "sc-domain:equation14.com").trim()),
  sitemapUrl: z
    .string()
    .trim()
    .url()
    .optional()
    .default("https://www.equation14.com/sitemap.xml"),
});

router.post("/seo/gsc-resubmit-sitemap", requirePermission("seo:write"), async (req, res, next) => {
  try {
    const body = resubmitSitemapSchema.parse(req.body || {});
    const token = await getSearchConsoleWriteToken();
    const putUrl = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
      body.siteUrl
    )}/sitemaps/${encodeURIComponent(body.sitemapUrl)}`;
    const putResp = await fetch(putUrl, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!putResp.ok) {
      const errText = await putResp.text().catch(() => "");
      return res.status(putResp.status).json({
        ok: false,
        error: `Could not resubmit sitemap (${putResp.status}): ${errText.slice(0, 200)}`,
      });
    }

    const listResp = await fetch(
      `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
        body.siteUrl
      )}/sitemaps`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) }
    ).catch(() => null);
    const listJson = listResp?.ok ? await listResp.json().catch(() => null) : null;
    const pool = await ensureDatabaseReady();
    const prevInsights = (await fetchSeoInsights(pool))?.gscInsights;
    if (prevInsights && Array.isArray(listJson?.sitemap)) {
      const updatedGsc = {
        ...prevInsights,
        fetchedAt: new Date().toISOString(),
        sitemaps: listJson.sitemap.map((sm) => {
          const contents = Array.isArray(sm.contents) ? sm.contents : [];
          return {
            path: String(sm.path || ""),
            lastSubmitted: String(sm.lastSubmitted || ""),
            lastDownloaded: String(sm.lastDownloaded || ""),
            warnings: Number(sm.warnings || 0),
            errors: Number(sm.errors || 0),
            submitted: contents.reduce((sum, c) => sum + Number(c.submitted || 0), 0),
            indexed: contents.reduce((sum, c) => sum + Number(c.indexed || 0), 0),
          };
        }),
      };
      await saveGscInsights(pool, updatedGsc);
    }

    const actor = req.adminUser?.email || "Admin Desk";
    await appendAuditEntry(pool, actor, "Resubmitted sitemap.xml to Google Search Console", body.sitemapUrl);
    const insights = await fetchSeoInsights(pool);
    return res.json({ ok: true, insights });
  } catch (error) {
    return next(error);
  }
});

const ga4SyncSchema = z.object({
  propertyId: z
    .string()
    .trim()
    .transform((v) => v.replace(/^properties\//i, "").trim())
    .refine((v) => /^\d{6,15}$/.test(v), "Enter a valid numeric GA4 Property ID (e.g. 471234567)."),
  measurementId: z.string().trim().max(32).optional().default("G-3V20G0TXMF"),
  accessToken: z.string().trim().min(10).max(4000).optional(),
  days: z.number().int().min(1).max(90).default(28),
});

router.post("/seo/ga4-sync", requirePermission("seo:write"), async (req, res, next) => {
  try {
    const body = ga4SyncSchema.parse(req.body);
    let token = body.accessToken || process.env.GA4_ACCESS_TOKEN || "";
    let usedServiceAccount = false;
    let saError = "";
    if (!token) {
      try {
        token = await getAnalyticsAccessToken();
        usedServiceAccount = Boolean(token);
      } catch (err) {
        saError = err instanceof Error ? err.message : String(err);
        token = "";
      }
    }
    if (!token) {
      return res.status(400).json({
        ok: false,
        error:
          (saError ? `${saError} — ` : "") +
          "Paste a GA4 OAuth token (analytics.readonly) or add the Service Account email in GA4 Property Access Management.",
      });
    }

    const startDate = `${body.days}daysAgo`;
    const endDate = "today";
    const apiUrl = `https://analyticsdata.googleapis.com/v1beta/properties/${body.propertyId}:batchRunReports`;

    const response = await fetch(apiUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requests: [
          {
            dateRanges: [{ startDate, endDate }],
            metrics: [
              { name: "activeUsers" },
              { name: "sessions" },
              { name: "screenPageViews" },
              { name: "averageSessionDuration" },
              { name: "engagementRate" },
            ],
          },
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [{ name: "pagePath" }],
            metrics: [
              { name: "screenPageViews" },
              { name: "activeUsers" },
              { name: "averageSessionDuration" },
            ],
            orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
            limit: "10",
          },
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [{ name: "sessionDefaultChannelGroup" }],
            metrics: [
              { name: "sessions" },
              { name: "activeUsers" },
            ],
            orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
            limit: "8",
          },
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [{ name: "country" }],
            metrics: [
              { name: "sessions" },
              { name: "activeUsers" },
              { name: "screenPageViews" },
            ],
            orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
            limit: "15",
          },
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [{ name: "date" }],
            metrics: [
              { name: "sessions" },
              { name: "activeUsers" },
              { name: "screenPageViews" },
            ],
            orderBys: [{ dimension: { dimensionName: "date" }, desc: false }],
            limit: "31",
          },
        ],
      }),
      signal: AbortSignal.timeout(12000),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const saHint =
        usedServiceAccount && (response.status === 401 || response.status === 403)
          ? ` Make sure Google Analytics Data API is enabled and Service Account (${getGoogleAuthMetadata().clientEmail || "configured service account"}) has Viewer access under GA4 Admin -> Property access management.`
          : "";
      return res.status(response.status).json({
        ok: false,
        error: `Google Analytics Data API returned ${response.status}: ${errText.slice(0, 200)}${saHint}`,
      });
    }

    const gaJson = await response.json();
    const reports = Array.isArray(gaJson?.reports) ? gaJson.reports : [];
    const totalVals = reports[0]?.rows?.[0]?.metricValues || [];
    const gaDateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" });

    // Optional second lightweight batch for deviceCategory & city
    let extraReports = [];
    try {
      const extraRes = await fetch(apiUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          requests: [
            {
              dateRanges: [{ startDate, endDate }],
              dimensions: [{ name: "deviceCategory" }],
              metrics: [{ name: "sessions" }, { name: "activeUsers" }],
              orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
              limit: "6",
            },
            {
              dateRanges: [{ startDate, endDate }],
              dimensions: [{ name: "city" }, { name: "country" }],
              metrics: [{ name: "sessions" }, { name: "activeUsers" }],
              orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
              limit: "12",
            },
          ],
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (extraRes.ok) {
        const extraJson = await extraRes.json();
        extraReports = Array.isArray(extraJson?.reports) ? extraJson.reports : [];
      }
    } catch {
      extraReports = [];
    }

    const ga4Insights = {
      propertyId: body.propertyId,
      measurementId: body.measurementId || "G-3V20G0TXMF",
      days: body.days,
      fetchedAt: new Date().toISOString(),
      totals: {
        activeUsers: Math.round(Number(totalVals[0]?.value || 0)),
        sessions: Math.round(Number(totalVals[1]?.value || 0)),
        pageViews: Math.round(Number(totalVals[2]?.value || 0)),
        avgSessionDurationSec: Math.round(Number(totalVals[3]?.value || 0)),
        engagementRate: Number((Number(totalVals[4]?.value || 0) * 100).toFixed(1)),
      },
      topPages: (reports[1]?.rows || []).map((r) => ({
        pagePath: String(r.dimensionValues?.[0]?.value || "/"),
        pageViews: Math.round(Number(r.metricValues?.[0]?.value || 0)),
        activeUsers: Math.round(Number(r.metricValues?.[1]?.value || 0)),
        avgDurationSec: Math.round(Number(r.metricValues?.[2]?.value || 0)),
      })),
      channels: (reports[2]?.rows || []).map((r) => ({
        channel: String(r.dimensionValues?.[0]?.value || "Direct"),
        sessions: Math.round(Number(r.metricValues?.[0]?.value || 0)),
        activeUsers: Math.round(Number(r.metricValues?.[1]?.value || 0)),
      })),
      countries: (reports[3]?.rows || []).map((r) => ({
        country: String(r.dimensionValues?.[0]?.value || "Unknown"),
        sessions: Math.round(Number(r.metricValues?.[0]?.value || 0)),
        activeUsers: Math.round(Number(r.metricValues?.[1]?.value || 0)),
        pageViews: Math.round(Number(r.metricValues?.[2]?.value || 0)),
      })),
      dailyTrend: (reports[4]?.rows || []).map((r) => {
        const raw = String(r.dimensionValues?.[0]?.value || "");
        const iso = raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}` : raw;
        const parsed = iso ? new Date(`${iso}T00:00:00Z`) : null;
        const label = parsed && !Number.isNaN(parsed.getTime()) ? gaDateFmt.format(parsed) : iso;
        return {
          dateKey: iso,
          label,
          sessions: Math.round(Number(r.metricValues?.[0]?.value || 0)),
          activeUsers: Math.round(Number(r.metricValues?.[1]?.value || 0)),
          pageViews: Math.round(Number(r.metricValues?.[2]?.value || 0)),
        };
      }),
      devices: (extraReports[0]?.rows || []).map((r) => ({
        device: String(r.dimensionValues?.[0]?.value || "desktop"),
        sessions: Math.round(Number(r.metricValues?.[0]?.value || 0)),
        activeUsers: Math.round(Number(r.metricValues?.[1]?.value || 0)),
      })),
      cities: (extraReports[1]?.rows || []).map((r) => ({
        city: String(r.dimensionValues?.[0]?.value || "Unknown"),
        country: String(r.dimensionValues?.[1]?.value || ""),
        sessions: Math.round(Number(r.metricValues?.[0]?.value || 0)),
        activeUsers: Math.round(Number(r.metricValues?.[1]?.value || 0)),
      })),
    };

    const pool = await ensureDatabaseReady();
    const actor = req.adminUser?.email || "Admin Desk";
    await saveGa4Insights(pool, ga4Insights);
    const currentSeo = await getSeoConfig(pool);
    const updatedSeo = {
      ...currentSeo,
      ga4Config: {
        connected: true,
        propertyId: body.propertyId,
        measurementId: body.measurementId || "G-3V20G0TXMF",
        lastSyncedAt: ga4Insights.fetchedAt,
      },
    };
    const savedSeo = await saveSeoConfig(pool, updatedSeo);
    const insights = await fetchSeoInsights(pool);
    await appendAuditEntry(
      pool,
      actor,
      `Synced GA4 metrics (${ga4Insights.totals.pageViews} views / ${body.days}d)`,
      `properties/${body.propertyId}`
    );

    return res.json({ ok: true, seoConfig: savedSeo, insights, ga4Insights });
  } catch (error) {
    return next(error);
  }
});

const trendsQuerySchema = z.object({
  seeds: z.array(z.string().trim().min(2).max(120)).min(1).max(8),
  country: z.enum(["in", "us", "gb", "ae", "sg"]).default("in"),
});

const OFF_TOPIC_TREND_TERMS = [
  "job",
  "jobs",
  "hiring",
  "salary",
  "salaries",
  "vacancy",
  "vacancies",
  "career",
  "careers",
  "resume",
  "indiana",
  "indianapolis",
  "ohio",
  "texas",
  "co uk",
  "co to",
  "co to jest",
  "near me",
  "free download",
];

function isOffTopicTrendTerm(term) {
  const normalized = ` ${String(term || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  return OFF_TOPIC_TREND_TERMS.some((bad) => normalized.includes(` ${bad} `));
}

router.post("/seo/trends", requirePermission("seo:read"), async (req, res, next) => {
  try {
    const body = trendsQuerySchema.parse(req.body);
    const pool = await ensureDatabaseReady();
    const seoConfig = await getSeoConfig(pool);

    const existingKeywords = new Set();
    for (const page of seoConfig.pages) {
      for (const kw of page.keywords) {
        if (kw.status !== "paused") {
          existingKeywords.add(kw.keyword.trim().toLowerCase());
        }
      }
    }

    const suggestions = [];
    const seenTerms = new Set();

    await Promise.all(
      body.seeds.map(async (seed) => {
        try {
          const url = `https://suggestqueries.google.com/complete/search?client=firefox&gl=${encodeURIComponent(
            body.country
          )}&hl=en&q=${encodeURIComponent(seed)}`;
          const resp = await fetch(url, {
            headers: { "User-Agent": "EQ14-SEO-Discovery/1.0" },
            signal: AbortSignal.timeout(7000),
          });
          if (!resp.ok) return;
          const payload = await resp.json();
          const list = Array.isArray(payload?.[1]) ? payload[1] : [];
          list.forEach((rawTerm, idx) => {
            const term = String(rawTerm || "").trim();
            if (!term || term.length < 4 || isOffTopicTrendTerm(term)) return;
            const norm = term.toLowerCase();
            if (seenTerms.has(norm)) return;
            seenTerms.add(norm);
            suggestions.push({
              keyword: term,
              seed,
              rankOrder: idx + 1,
              alreadyTargeted: existingKeywords.has(norm),
              source: `Google Suggest (${body.country.toUpperCase()})`,
            });
          });
        } catch {
          // Skip transient seed lookup error gracefully
        }
      })
    );

    return res.json({
      ok: true,
      country: body.country,
      fetchedAt: new Date().toISOString(),
      suggestions: suggestions.sort((a, b) => a.rankOrder - b.rankOrder),
    });
  } catch (error) {
    return next(error);
  }
});

function isPrivateOrReservedIp(ip) {
  const clean = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (clean.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(clean.slice(7));
  }
  const ver = net.isIP(clean);
  if (ver === 4) {
    const parts = clean.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (ver === 6) {
    if (clean === "::" || clean === "::1") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd")) return true; // ULA fc00::/7
    if (/^fe[89ab]/.test(clean)) return true; // link-local fe80::/10
    return false;
  }
  return true;
}

function isSafePublicHttpsUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== "443") return false;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!host || !host.includes(".")) return false;
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
      return false;
    }
    if (net.isIP(host) && isPrivateOrReservedIp(host)) return false;
    return true;
  } catch {
    return false;
  }
}

async function assertPublicHttpsTarget(rawUrl) {
  if (!isSafePublicHttpsUrl(rawUrl)) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/\.+$/, "");
    if (net.isIP(host)) return !isPrivateOrReservedIp(host);
    const resolved = await dns.lookup(host, { all: true });
    if (!Array.isArray(resolved) || resolved.length === 0) return false;
    return resolved.every((entry) => !isPrivateOrReservedIp(entry.address));
  } catch {
    return false;
  }
}

router.post("/seo/trigger-rebuild", requirePermission("seo:write"), async (req, res, next) => {
  try {
    const pool = await ensureDatabaseReady();
    const seoConfig = await getSeoConfig(pool);
    const webhookUrl = seoConfig.geo?.rebuildWebhookUrl || "";
    if (!webhookUrl) {
      return res.status(400).json({
        ok: false,
        error: "No static deploy webhook URL configured in GEO settings.",
      });
    }
    if (!(await assertPublicHttpsTarget(webhookUrl))) {
      return res.status(400).json({
        ok: false,
        error: "Deploy webhook must be a valid public HTTPS URL.",
      });
    }

    const resp = await fetch(webhookUrl, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trigger: "eq14-admin-seo-sync", timestamp: new Date().toISOString() }),
      signal: AbortSignal.timeout(10000),
    });
    const actor = req.adminUser?.email || "Admin Desk";
    await appendAuditEntry(pool, actor, "Triggered static SEO rebuild webhook", `HTTP ${resp.status}`);
    return res.json({ ok: resp.ok, status: resp.status });
  } catch (error) {
    return next(error);
  }
});

export default router;
