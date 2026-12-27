import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { authenticateAdminUser, requireAdmin, signAdminToken } from "../middleware/auth.js";
import { appendAuditEntry, ensureDatabaseReady } from "../config/db.js";

const router = Router();

const LOGIN_WINDOW_MS =
  Math.max(1, Number(process.env.ADMIN_LOGIN_WINDOW_MINUTES || 15)) * 60 * 1000;
const LOGIN_MAX_FAILED_PER_ACCOUNT = Math.max(
  3,
  Number(process.env.ADMIN_LOGIN_MAX_ATTEMPTS || 5)
);
const LOGIN_MAX_FAILED_PER_IP = Math.max(
  LOGIN_MAX_FAILED_PER_ACCOUNT,
  Number(process.env.ADMIN_LOGIN_MAX_IP_ATTEMPTS || 15)
);
const MAX_TRACKED_ATTEMPT_KEYS = 2000;

/** Tracks failed login attempts per normalized admin email inside the sliding window. */
const accountFailedAttempts = new Map();

function pruneExpiredAttempts(now) {
  for (const [key, entry] of accountFailedAttempts.entries()) {
    const activeWindow = Math.max(entry.resetAt || 0, entry.lockedUntil || 0);
    if (activeWindow <= now) {
      accountFailedAttempts.delete(key);
    }
  }
  if (accountFailedAttempts.size > MAX_TRACKED_ATTEMPT_KEYS) {
    const excess = accountFailedAttempts.size - MAX_TRACKED_ATTEMPT_KEYS;
    let removed = 0;
    for (const key of accountFailedAttempts.keys()) {
      accountFailedAttempts.delete(key);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

function getAccountLockStatus(emailKey, now = Date.now()) {
  const entry = accountFailedAttempts.get(emailKey);
  if (!entry) {
    return { locked: false, attempts: 0, remainingAttempts: LOGIN_MAX_FAILED_PER_ACCOUNT };
  }
  if (entry.lockedUntil && entry.lockedUntil > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
    return {
      locked: true,
      retryAfterSeconds,
      lockedUntil: new Date(entry.lockedUntil).toISOString(),
      remainingAttempts: 0,
    };
  }
  if (entry.resetAt <= now) {
    accountFailedAttempts.delete(emailKey);
    return { locked: false, attempts: 0, remainingAttempts: LOGIN_MAX_FAILED_PER_ACCOUNT };
  }
  return {
    locked: false,
    attempts: entry.count,
    remainingAttempts: Math.max(0, LOGIN_MAX_FAILED_PER_ACCOUNT - entry.count),
  };
}

function recordFailedAccountAttempt(emailKey, now = Date.now()) {
  pruneExpiredAttempts(now);
  const existing = accountFailedAttempts.get(emailKey);
  const nextCount =
    existing && existing.resetAt > now ? existing.count + 1 : 1;
  const resetAt =
    existing && existing.resetAt > now ? existing.resetAt : now + LOGIN_WINDOW_MS;
  const isNowLocked = nextCount >= LOGIN_MAX_FAILED_PER_ACCOUNT;
  const lockedUntil = isNowLocked ? now + LOGIN_WINDOW_MS : 0;

  accountFailedAttempts.set(emailKey, {
    count: nextCount,
    resetAt,
    lockedUntil,
  });

  const remainingAttempts = Math.max(0, LOGIN_MAX_FAILED_PER_ACCOUNT - nextCount);
  const retryAfterSeconds = isNowLocked
    ? Math.max(1, Math.ceil((lockedUntil - now) / 1000))
    : 0;

  return {
    locked: isNowLocked,
    remainingAttempts,
    retryAfterSeconds,
    lockedUntil: isNowLocked ? new Date(lockedUntil).toISOString() : null,
  };
}

function formatWaitDuration(seconds) {
  const mins = Math.ceil(seconds / 60);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  return `${mins} minute${mins === 1 ? "" : "s"}`;
}

const ipLoginLimiter = rateLimit({
  windowMs: LOGIN_WINDOW_MS,
  max: LOGIN_MAX_FAILED_PER_IP,
  skipSuccessfulRequests: true,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  handler: (req, res) => {
    const resetTime = req.rateLimit?.resetTime instanceof Date
      ? req.rateLimit.resetTime.getTime()
      : Date.now() + LOGIN_WINDOW_MS;
    const retryAfterSeconds = Math.max(1, Math.ceil((resetTime - Date.now()) / 1000));
    res.setHeader("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({
      ok: false,
      code: "RATE_LIMITED",
      error: `Too many failed login attempts from this network. Try again in ${formatWaitDuration(retryAfterSeconds)}.`,
      retryAfterSeconds,
      lockedUntil: new Date(Date.now() + retryAfterSeconds * 1000).toISOString(),
      remainingAttempts: 0,
      maxAttempts: LOGIN_MAX_FAILED_PER_ACCOUNT,
    });
  },
});

const meLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, error: "Too many session checks. Please wait a moment." },
});

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  passcode: z.string().min(1).max(200),
});

router.post("/login", ipLoginLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ ok: false, error: "Enter a valid email and passcode." });
    }

    const emailKey = parsed.data.email.trim().toLowerCase();
    const lockState = getAccountLockStatus(emailKey);
    if (lockState.locked) {
      res.setHeader("Retry-After", String(lockState.retryAfterSeconds));
      return res.status(429).json({
        ok: false,
        code: "RATE_LIMITED",
        error: `Too many failed login attempts. Try again in ${formatWaitDuration(lockState.retryAfterSeconds)}.`,
        retryAfterSeconds: lockState.retryAfterSeconds,
        lockedUntil: lockState.lockedUntil,
        remainingAttempts: 0,
        maxAttempts: LOGIN_MAX_FAILED_PER_ACCOUNT,
      });
    }

    const result = await authenticateAdminUser(parsed.data.email, parsed.data.passcode);
    if (!result.ok) {
      if (result.status === 401) {
        const failure = recordFailedAccountAttempt(emailKey);
        if (failure.locked) {
          res.setHeader("Retry-After", String(failure.retryAfterSeconds));
          return res.status(429).json({
            ok: false,
            code: "RATE_LIMITED",
            error: `Too many failed login attempts. Login temporarily locked for ${formatWaitDuration(failure.retryAfterSeconds)}.`,
            retryAfterSeconds: failure.retryAfterSeconds,
            lockedUntil: failure.lockedUntil,
            remainingAttempts: 0,
            maxAttempts: LOGIN_MAX_FAILED_PER_ACCOUNT,
          });
        }
        return res.status(401).json({
          ok: false,
          error: result.error,
          remainingAttempts: failure.remainingAttempts,
          maxAttempts: LOGIN_MAX_FAILED_PER_ACCOUNT,
        });
      }
      return res.status(result.status).json({ ok: false, error: result.error });
    }

    accountFailedAttempts.delete(emailKey);
    const token = signAdminToken(result.user);
    void ensureDatabaseReady()
      .then((pool) =>
        appendAuditEntry(
          pool,
          result.user.email,
          "Signed in to Admin Console",
          result.user.fullName || result.user.email
        )
      )
      .catch(() => {});
    return res.json({
      ok: true,
      token,
      user: result.user,
    });
  } catch (error) {
    return next(error);
  }
});

router.get("/me", meLimiter, requireAdmin, (req, res) => {
  res.json({ ok: true, user: req.adminUser });
});

export default router;
