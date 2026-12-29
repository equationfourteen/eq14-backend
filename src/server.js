import express from "express";
import cors from "cors";
import helmet from "helmet";
import { z } from "zod";
import { ensureDatabaseReady } from "./config/db.js";
import authRouter from "./routes/auth.js";
import publicRouter from "./routes/public.js";
import adminRouter from "./routes/admin.js";

const app = express();
const port = Number(process.env.PORT || "4000");

app.set("trust proxy", 1);
app.use(
  helmet({
    frameguard: { action: "deny" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", 'fonts.googleapis.com', 'max-shares.svg'],
        fontSrc: ["'self'", 'fonts.googleapis.com', 'data:'],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'", 'https://eq14-backend.onrender.com'],
        imgSrc: ["'self'", 'data:', 'https:'],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
      },
    },
  })
);

const configuredOrigins = (
  process.env.ALLOWED_ORIGINS ||
  "http://localhost:3000,http://localhost:3001,https://equation14.com,https://www.equation14.com"
)
  .split(",")
  .map((o) => o.trim().replace(/\/+$/, ""))
  .filter(Boolean);

// The deployed admin app lives on its own subdomain. Keep it allowed even when
// a host's ALLOWED_ORIGINS env var is stale or only lists the marketing domain.
const allowedOrigins = [
  ...new Set([
    ...configuredOrigins,
    "https://equation14.com",
    "https://www.equation14.com",
    "https://admin.equation14.com",
    "https://www.admin.equation14.com",
  ]),
];

const allowVercelPreviews = process.env.ALLOW_VERCEL_PREVIEWS === "true";

function isOriginAllowed(origin) {
  const normalized = origin.replace(/\/+$/, "");
  if (allowedOrigins.includes(normalized)) return true;
  if (allowVercelPreviews && /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(normalized)) {
    return true;
  }
  return false;
}

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || isOriginAllowed(origin)) {
        callback(null, true);
        return;
      }
      callback(new Error("Origin not allowed by CORS"));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    exposedHeaders: ["Retry-After", "RateLimit", "RateLimit-Policy"],
    credentials: true,
  })
);

const standardJsonParser = express.json({ limit: "64kb" });
const docsJsonParser = express.json({ limit: "512kb" });
app.use((req, res, next) => {
  if (
    req.path === "/api/admin/storage/upload" ||
    req.path === "/api/admin/profile/avatar" ||
    req.path === "/api/admin/site-builder/media" ||
    req.path === "/api/admin/docs/media" ||
    req.path === "/api/admin/crm/import"
  ) {
    return next();
  }
  if (
    req.path === "/api/admin/docs" ||
    req.path.startsWith("/api/admin/docs/") ||
    req.path === "/api/admin/seo" ||
    req.path.startsWith("/api/admin/seo/")
  ) {
    return docsJsonParser(req, res, next);
  }
  return standardJsonParser(req, res, next);
});

function extractErrorInfo(err) {
  const nested = Array.isArray(err?.errors) && err.errors.length > 0 ? err.errors[0] : null;
  const code = String(err?.code || nested?.code || "");
  const message =
    (err instanceof Error && err.message) ||
    (nested instanceof Error && nested.message) ||
    (code ? `Database connection error (${code})` : "Internal server error");
  return { code, message };
}

const DB_OFFLINE_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "ECONNRESET",
  "EAI_AGAIN",
]);

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "eq14-backend",
    status: "running",
    health: "/api/health",
  });
});

app.get("/api/ping", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    service: "eq14-backend",
    ts: Date.now(),
  });
});

app.get("/api/health", async (_req, res) => {
  try {
    const dbMeta = await ensureDatabaseReady();
    res.json({
      ok: true,
      status: dbMeta.offline ? "degraded" : "healthy",
      database: dbMeta.provider,
      spreadsheetId: dbMeta.spreadsheetId || "",
      serviceAccount: dbMeta.clientEmail || "",
      ...(dbMeta.offline
        ? {
            warning:
              "Google Sheets/Drive are unavailable. Using local file store so the app keeps working.",
            googleError: dbMeta.googleError || "",
          }
        : {}),
    });
  } catch (error) {
    const { message } = extractErrorInfo(error);
    res.status(503).json({
      ok: false,
      status: "degraded",
      error: message,
    });
  }
});

app.use("/api/v1/auth", authRouter);
app.use("/api/public", publicRouter);
app.use("/api/admin", adminRouter);

app.use((err, _req, res, _next) => {
  void _next;
  if (err instanceof z.ZodError) {
    const issue = err.issues[0];
    const pathPrefix = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    return res.status(400).json({
      ok: false,
      error: `${pathPrefix}${issue?.message || "Validation failed."}`,
    });
  }

  const { code, message: rawMessage } = extractErrorInfo(err);
  if (DB_OFFLINE_CODES.has(code)) {
    return res.status(503).json({
      ok: false,
      error: `Google Sheets database API is temporarily unreachable (${code}). Retry shortly.`,
    });
  }

  const status = rawMessage.includes("CORS") ? 403 : 500;
  return res.status(status).json({ ok: false, error: rawMessage });
});

const KEEP_ALIVE_INTERVAL_MS = 10 * 60 * 1000;

function startKeepAliveLoop() {
  const rawBase =
    process.env.KEEP_ALIVE_URL?.trim() ||
    (process.env.NODE_ENV === "production" ? process.env.RENDER_EXTERNAL_URL?.trim() : "") ||
    "";
  const targetBase = rawBase.replace(/\/+$/, "");
  if (!targetBase) return;

  const timer = setInterval(async () => {
    try {
      const res = await fetch(`${targetBase}/api/health`, {
        method: "GET",
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        console.warn(`[keep-alive] ${targetBase}/api/health returned HTTP ${res.status}`);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[keep-alive] ping error: ${msg}`);
    }
  }, KEEP_ALIVE_INTERVAL_MS);

  timer.unref();
  console.log(`[keep-alive] 10-minute ping active for ${targetBase}/api/health`);
}

app.listen(port, () => {
  console.log(`EQ14 Express Backend running on http://localhost:${port}`);
  startKeepAliveLoop();
});
