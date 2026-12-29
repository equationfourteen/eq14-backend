import crypto from "node:crypto";
import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  appendAuditEntry,
  createEventInquiry,
  createGeneralInquiry,
  createResourceApplication,
  createTrainingInquiry,
  ensureDatabaseReady,
  fetchPublicData,
  getSeoConfig,
  linkVisitorLead,
  recordVisitorHit,
} from "../config/db.js";
import { fetchDriveFileStream } from "../config/googleDrive.js";
import { extractClientIp, extractGeo, parseUserAgent } from "../utils/visitorMeta.js";

const router = Router();

function generateRecordId(prefix) {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto
    .randomBytes(2)
    .toString("hex")
    .toUpperCase()}`;
}

// Drive file IDs are immutable, so proxied media can be cached in memory.
const MEDIA_CACHE_MAX_BYTES = 150 * 1024 * 1024;
const MEDIA_CACHE_MAX_FILE_BYTES = 30 * 1024 * 1024;
const mediaCache = new Map();
let mediaCacheBytes = 0;

function readMediaCache(fileId) {
  const entry = mediaCache.get(String(fileId));
  if (!entry) return null;
  mediaCache.delete(String(fileId));
  mediaCache.set(String(fileId), entry);
  return entry;
}

function writeMediaCache(fileId, entry) {
  if (!entry || entry.buffer.length > MEDIA_CACHE_MAX_FILE_BYTES) return;
  const key = String(fileId);
  const existing = mediaCache.get(key);
  if (existing) {
    mediaCacheBytes -= existing.buffer.length;
    mediaCache.delete(key);
  }
  mediaCache.set(key, entry);
  mediaCacheBytes += entry.buffer.length;
  while (mediaCacheBytes > MEDIA_CACHE_MAX_BYTES) {
    const oldestKey = mediaCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = mediaCache.get(oldestKey);
    mediaCacheBytes -= oldest?.buffer?.length || 0;
    mediaCache.delete(oldestKey);
  }
}

function parseRange(rangeHeader, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || "").trim());
  if (!match) return null;
  let start = match[1] === "" ? null : Number(match[1]);
  let end = match[2] === "" ? null : Number(match[2]);
  if (start === null && end === null) return null;
  if (start === null) {
    start = Math.max(0, total - end);
    end = total - 1;
  } else {
    end = end === null ? total - 1 : Math.min(end, total - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return { invalid: true };
  }
  return { start, end };
}

const trackLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, error: "Too many tracking requests." },
});

const trackSchema = z.object({
  sessionId: z.string().trim().min(6).max(64),
  viewId: z.string().trim().min(6).max(48),
  pagePath: z.string().trim().min(1).max(255),
  pageTitle: z.string().trim().max(160).optional().default(""),
  referrer: z.string().trim().max(500).optional().default(""),
  timeSpentSeconds: z.number().int().min(0).max(86400).optional().default(0),
  consentGiven: z.boolean().optional().default(true),
  utmSource: z.string().trim().max(120).optional().default(""),
  utmMedium: z.string().trim().max(120).optional().default(""),
  utmCampaign: z.string().trim().max(160).optional().default(""),
  utmTerm: z.string().trim().max(200).optional().default(""),
  searchQuery: z.string().trim().max(240).optional().default(""),
});

const inquiryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 12,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, error: "Too many submissions. Please wait a minute and retry." },
});

const industrySchema = z.object({
  type: z.literal("industry-inquiry"),
  fullName: z.string().trim().min(2).max(160),
  company: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().min(7).max(24),
  designation: z.string().trim().min(2).max(160),
  industry: z.string().trim().min(2).max(160),
  employees: z.string().trim().min(1).max(40),
  trainingRequired: z.string().trim().min(2).max(240),
  topics: z.string().trim().min(3).max(3000),
  trainingMode: z.string().trim().min(1).max(32),
  location: z.string().trim().max(255).optional().default(""),
  expectedDate: z.string().trim().min(1).max(40),
  duration: z.string().trim().min(1).max(80),
  message: z.string().trim().max(3000).optional().default(""),
});

const eventSchema = z.object({
  type: z.literal("event-planning"),
  fullName: z.string().trim().min(2).max(160),
  company: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().min(7).max(24),
  designation: z.string().trim().max(160).optional().default(""),
  eventType: z.string().trim().min(1).max(100),
  attendees: z.string().trim().min(1).max(40),
  preferredDate: z.string().trim().min(1).max(40),
  location: z.string().trim().min(2).max(160),
  duration: z.string().trim().max(80).optional().default(""),
  budgetRange: z.string().trim().max(80).optional().default(""),
  message: z.string().trim().min(10).max(3000),
});

const resourceSchema = z.object({
  type: z.literal("resource-person-application"),
  fullName: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(254),
  mobile: z.string().trim().min(7).max(24),
  currentLocation: z.string().trim().min(2).max(160),
  currentDesignation: z.string().trim().min(2).max(160),
  currentOrganization: z.string().trim().max(160).optional().default(""),
  totalExperience: z.string().trim().min(1).max(80),
  trainingExperience: z.string().trim().max(160).optional().default(""),
  expertise: z.string().trim().min(2).max(240),
  topics: z.string().trim().min(3).max(3000),
  industries: z.string().trim().max(255).optional().default(""),
  engagementType: z.string().trim().min(1).max(60),
  trainingMode: z.string().trim().min(1).max(32),
  availability: z.string().trim().min(2).max(160),
  linkedin: z
    .string()
    .trim()
    .max(500)
    .optional()
    .default("")
    .refine((value) => {
      if (!value) return true;
      try {
        const parsed = new URL(value);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
      } catch {
        return false;
      }
    }, "Invalid URL"),
  resumeFileName: z.string().trim().max(255).optional().default(""),
  bio: z.string().trim().min(20).max(3000),
});

const generalContactSchema = z.object({
  type: z.literal("general-contact"),
  fullName: z.string().trim().min(2).max(160),
  phone: z.string().trim().min(7).max(24),
  email: z.string().trim().email().max(254),
  message: z.string().trim().min(5).max(3000),
});

const publicPayloadSchema = z.discriminatedUnion("type", [
  generalContactSchema,
  industrySchema,
  eventSchema,
  resourceSchema,
]);

router.get("/content", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const pool = await ensureDatabaseReady();
    const data = await fetchPublicData(pool);
    return res.json({ ok: true, ...data });
  } catch (error) {
    return next(error);
  }
});

router.get("/docs", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const pool = await ensureDatabaseReady();
    const data = await fetchPublicData(pool);
    const category = String(req.query.category || "").trim();
    const docs = category
      ? (data.docs || []).filter((doc) => doc.category.toLowerCase() === category.toLowerCase())
      : data.docs || [];
    return res.json({ ok: true, docs });
  } catch (error) {
    return next(error);
  }
});

router.get("/seo-export", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const pool = await ensureDatabaseReady();
    const seoConfig = await getSeoConfig(pool);
    return res.json({ ok: true, seoConfig });
  } catch (error) {
    return next(error);
  }
});

router.get("/llms.txt", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=60");
    res.type("text/plain; charset=utf-8");
    const pool = await ensureDatabaseReady();
    const [seoConfig, publicData] = await Promise.all([
      getSeoConfig(pool),
      fetchPublicData(pool),
    ]);
    const siteUrl = (process.env.PUBLIC_SITE_URL || "https://www.equation14.com").replace(/\/+$/, "");
    const baseTxt = String(seoConfig.geo.llmsTxt || "").trimEnd();
    const docs = Array.isArray(publicData?.docs) ? publicData.docs.slice(0, 30) : [];
    const docsBlock =
      docs.length > 0
        ? [
            "",
            "## Published EQ14 Docs, Insights & Updates",
            ...docs.map((doc) => {
              const slugKey = encodeURIComponent(doc.slug || doc.id);
              const label = String(doc.title || "").trim() || "EQ14 Photo Update";
              const meta = [doc.category, doc.tag, doc.publishedDate].filter(Boolean).join(" | ");
              const summary = doc.summary ? `: ${String(doc.summary).trim()}` : "";
              return `- [${label}](${siteUrl}/docs/${slugKey}/) (${meta})${summary}`;
            }),
          ].join("\n")
        : "";
    return res.send(`${baseTxt}${docsBlock ? `\n${docsBlock}` : ""}\n`);
  } catch (error) {
    return next(error);
  }
});

router.get("/robots.txt", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=60");
    res.type("text/plain; charset=utf-8");
    const pool = await ensureDatabaseReady();
    const seoConfig = await getSeoConfig(pool);
    const lines = [];
    for (const bot of seoConfig.geo.aiCrawlers || []) {
      lines.push(`User-agent: ${bot.userAgent}`);
      lines.push(bot.allow ? "Allow: /" : "Disallow: /");
      lines.push("Disallow: /api/");
      lines.push("");
    }
    const siteUrl = (process.env.PUBLIC_SITE_URL || "https://www.equation14.com").replace(/\/+$/, "");
    lines.push("User-agent: *");
    lines.push("Allow: /");
    lines.push("Disallow: /api/");
    lines.push("");
    lines.push(`Host: ${siteUrl}`);
    lines.push(`Sitemap: ${siteUrl}/sitemap.xml`);
    return res.send(lines.join("\n"));
  } catch (error) {
    return next(error);
  }
});

router.get("/sitemap.xml", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.type("application/xml; charset=utf-8");
    const pool = await ensureDatabaseReady();
    const [seoConfig, publicData] = await Promise.all([
      getSeoConfig(pool),
      fetchPublicData(pool),
    ]);
    const siteUrl = (process.env.PUBLIC_SITE_URL || "https://www.equation14.com").replace(/\/+$/, "");
    const nowIso = new Date().toISOString();
    const pageUrls = (seoConfig.pages || [])
      .filter((p) => p.indexable !== false)
      .map((p) => {
        const cleanPath = p.path === "/" ? "/" : p.path.endsWith("/") ? p.path : `${p.path}/`;
        return `  <url>\n    <loc>${siteUrl}${cleanPath}</loc>\n    <lastmod>${nowIso}</lastmod>\n    <changefreq>${p.changeFrequency || "monthly"}</changefreq>\n    <priority>${Number(p.priority ?? 0.7).toFixed(1)}</priority>\n  </url>`;
      });
    const docUrls = (Array.isArray(publicData?.docs) ? publicData.docs : []).map((doc) => {
      const slugKey = encodeURIComponent(doc.slug || doc.id);
      const lastMod = doc.updatedAt || doc.publishedDate || nowIso;
      const freq = doc.category === "News" || doc.category === "Update" ? "weekly" : "monthly";
      const prio = doc.featured ? "0.85" : "0.75";
      return `  <url>\n    <loc>${siteUrl}/docs/${slugKey}/</loc>\n    <lastmod>${lastMod}</lastmod>\n    <changefreq>${freq}</changefreq>\n    <priority>${prio}</priority>\n  </url>`;
    });
    const urls = [...pageUrls, ...docUrls].join("\n");
    return res.send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
    );
  } catch (error) {
    return next(error);
  }
});

router.get("/media/:fileId", async (req, res, next) => {
  try {
    const fileId = req.params.fileId;
    const rangeHeader = String(req.headers.range || "");
    let entry = readMediaCache(fileId);

    if (!entry && !rangeHeader) {
      const result = await fetchDriveFileStream(fileId, "", { publicOnly: true });
      if (!result.ok) {
        return res.status(result.status || 404).json({ ok: false, error: result.error });
      }
      entry = {
        buffer: result.buffer,
        fileName: result.fileName,
        mimeType: result.mimeType,
      };
      writeMediaCache(fileId, entry);
    }

    if (entry) {
      const safeName = String(entry.fileName || "file").replace(/["\r\n]/g, "_");
      const safeMime =
        entry.mimeType === "text/html" || entry.mimeType === "image/svg+xml"
          ? "application/octet-stream"
          : entry.mimeType || "application/octet-stream";
      const total = entry.buffer.length;
      res.set("Cache-Control", "public, max-age=31536000, immutable");
      res.set("Cross-Origin-Resource-Policy", "cross-origin");
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Accept-Ranges", "bytes");
      res.set("Content-Disposition", `inline; filename="${safeName}"`);
      res.type(safeMime);
      if (rangeHeader) {
        const range = parseRange(rangeHeader, total);
        if (!range || range.invalid) {
          res.set("Content-Range", `bytes */${total}`);
          return res.status(416).end();
        }
        const { start, end } = range;
        res.status(206);
        res.set("Content-Range", `bytes ${start}-${end}/${total}`);
        return res.send(entry.buffer.subarray(start, end + 1));
      }
      return res.send(entry.buffer);
    }

    // Not cached yet (ranged request for a large file): proxy the range from Drive.
    const result = await fetchDriveFileStream(fileId, rangeHeader, { publicOnly: true });
    if (!result.ok) {
      return res.status(result.status || 404).json({ ok: false, error: result.error });
    }
    const safeName = String(result.fileName || "file").replace(/["\r\n]/g, "_");
    const safeMime =
      result.mimeType === "text/html" || result.mimeType === "image/svg+xml"
        ? "application/octet-stream"
        : result.mimeType;
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Accept-Ranges", "bytes");
    res.set("Content-Disposition", `inline; filename="${safeName}"`);
    res.type(safeMime);
    if (result.status === 206 && result.contentRange) {
      res.status(206);
      res.set("Content-Range", result.contentRange);
    }
    return res.send(result.buffer);
  } catch (error) {
    return next(error);
  }
});

router.post(
  "/track",
  trackLimiter,
  express.text({ type: "text/plain", limit: "16kb" }),
  async (req, res, next) => {
    try {
      let rawBody = req.body;
      if (typeof rawBody === "string") {
        try {
          rawBody = JSON.parse(rawBody);
        } catch {
          return res.status(400).json({ ok: false, error: "Invalid tracking payload." });
        }
      }

      const data = trackSchema.parse(rawBody);
      const pool = await ensureDatabaseReady();
      const ipAddress = extractClientIp(req);
      const geo = extractGeo(req);
      const ua = parseUserAgent(req.headers["user-agent"]);

      await recordVisitorHit(pool, {
        sessionId: data.sessionId,
        viewId: data.viewId,
        pagePath: data.pagePath,
        pageTitle: data.pageTitle,
        referrer: data.referrer,
        timeSpentSeconds: data.timeSpentSeconds,
        consentGiven: data.consentGiven,
        ipAddress,
        country: geo.country,
        city: geo.city,
        deviceType: ua.deviceType,
        browser: ua.browser,
        os: ua.os,
        userAgent: ua.userAgent,
        utmSource: data.utmSource,
        utmMedium: data.utmMedium,
        utmCampaign: data.utmCampaign,
        utmTerm: data.utmTerm,
        searchQuery: data.searchQuery,
      });

      return res.json({ ok: true });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          ok: false,
          error: error.issues[0]?.message || "Invalid tracking payload.",
        });
      }
      return next(error);
    }
  }
);

// Sequential background queue for public inquiry submissions so the HTTP
// response returns immediately (202 Accepted) while Google Sheets writes
// process reliably in the background with automatic retries.
let publicInquiryQueue = Promise.resolve();

function enqueuePublicInquiry(label, taskFn) {
  publicInquiryQueue = publicInquiryQueue
    .then(async () => {
      const retryDelays = [1500, 4000];
      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        try {
          await taskFn();
          return;
        } catch (err) {
          if (attempt < retryDelays.length) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            continue;
          }
          console.error(`[public-inquiry-queue] Failed after retries (${label}):`, err?.message || err);
        }
      }
    })
    .catch((err) => {
      console.error(`[public-inquiry-queue] Unexpected error (${label}):`, err?.message || err);
    });
}

router.post("/inquiries", inquiryLimiter, async (req, res, next) => {
  try {
    if (
      (typeof req.body?.companyWebsite === "string" && req.body.companyWebsite.trim()) ||
      (typeof req.body?.eq_hp_trap === "string" && req.body.eq_hp_trap.trim())
    ) {
      return res.status(200).json({ ok: true, id: "IGNORED" });
    }

    const sessionId =
      typeof req.body?.sessionId === "string" ? req.body.sessionId.trim().slice(0, 64) : "";

    const data = publicPayloadSchema.parse(req.body);

    if (data.type === "general-contact") {
      const id = generateRecordId("MSG");
      enqueuePublicInquiry(id, async () => {
        const pool = await ensureDatabaseReady();
        await createGeneralInquiry({
          id,
          fullName: data.fullName,
          phone: data.phone,
          email: data.email,
          message: data.message,
        });
        await linkVisitorLead(pool, sessionId, {
          id,
          leadType: "Contact",
          fullName: data.fullName,
          email: data.email,
          phone: data.phone,
          company: "",
        });
        await appendAuditEntry(pool, "Website Form", `Received contact message ${id}`, data.fullName);
      });
      return res.status(202).json({ ok: true, id, queued: true });
    }

    if (data.type === "industry-inquiry") {
      const id = generateRecordId("TRN");
      enqueuePublicInquiry(id, async () => {
        const pool = await ensureDatabaseReady();
        await createTrainingInquiry({
          id,
          fullName: data.fullName,
          company: data.company,
          email: data.email,
          phone: data.phone,
          designation: data.designation,
          industry: data.industry,
          employees: data.employees,
          trainingRequired: data.trainingRequired,
          topics: data.topics,
          trainingMode: data.trainingMode,
          location: data.location,
          expectedDate: data.expectedDate,
          duration: data.duration,
          message: data.message,
        });
        await linkVisitorLead(pool, sessionId, {
          id,
          leadType: "Training",
          fullName: data.fullName,
          email: data.email,
          phone: data.phone,
          company: data.company,
        });
        await appendAuditEntry(pool, "Website Form", `Received training inquiry ${id}`, data.company);
      });
      return res.status(202).json({ ok: true, id, queued: true });
    }

    if (data.type === "event-planning") {
      const id = generateRecordId("EVT");
      enqueuePublicInquiry(id, async () => {
        const pool = await ensureDatabaseReady();
        await createEventInquiry({
          id,
          fullName: data.fullName,
          company: data.company,
          email: data.email,
          phone: data.phone,
          designation: data.designation,
          eventType: data.eventType,
          attendees: data.attendees,
          preferredDate: data.preferredDate,
          location: data.location,
          duration: data.duration,
          budgetRange: data.budgetRange,
          message: data.message,
        });
        await linkVisitorLead(pool, sessionId, {
          id,
          leadType: "Event",
          fullName: data.fullName,
          email: data.email,
          phone: data.phone,
          company: data.company,
        });
        await appendAuditEntry(pool, "Website Form", `Received event request ${id}`, data.company);
      });
      return res.status(202).json({ ok: true, id, queued: true });
    }

    const id = generateRecordId("FAC");
    enqueuePublicInquiry(id, async () => {
      const pool = await ensureDatabaseReady();
      await createResourceApplication({
        id,
        fullName: data.fullName,
        email: data.email,
        mobile: data.mobile,
        currentLocation: data.currentLocation,
        currentDesignation: data.currentDesignation,
        currentOrganization: data.currentOrganization,
        totalExperience: data.totalExperience,
        trainingExperience: data.trainingExperience,
        expertise: data.expertise,
        topics: data.topics,
        industries: data.industries,
        engagementType: data.engagementType,
        trainingMode: data.trainingMode,
        availability: data.availability,
        linkedin: data.linkedin,
        resumeFileName: data.resumeFileName,
        bio: data.bio,
      });
      await linkVisitorLead(pool, sessionId, {
        id,
        leadType: "Faculty",
        fullName: data.fullName,
        email: data.email,
        phone: data.mobile,
        company: data.currentOrganization || data.currentDesignation,
      });
      await appendAuditEntry(pool, "Website Form", `Received faculty application ${id}`, data.fullName);
    });
    return res.status(202).json({ ok: true, id, queued: true });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({
        ok: false,
        error: error.issues[0]?.message || "Invalid inquiry payload.",
      });
    }
    return next(error);
  }
});

export default router;
