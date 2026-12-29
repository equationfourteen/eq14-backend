import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import {
  ensureDatabaseReady,
  findAdminUserByEmail,
  findAdminUserById,
  recordAdminLoginTimestamp,
} from "../config/db.js";
import { hasUserPermission, verifyPassword } from "../config/permissions.js";

function getJwtSecret() {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret || secret.length < 16) {
    throw new Error("JWT_SECRET must be set (minimum 16 chars) in backend/.env.");
  }
  return secret;
}

function safeCompare(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function buildRootUser(envEmail) {
  return {
    id: "USR-ROOT",
    fullName: "Main Administrator",
    email: envEmail,
    roleName: "super_admin",
    permissions: ["*"],
    isActive: true,
    isRoot: true,
  };
}

// Constant dummy scrypt hash used when no matching user exists so login timing
// cannot reveal whether an email is registered (eliminates password/account oracle).
const DUMMY_SCRYPT_HASH =
  "scrypt$00112233445566778899aabbccddeeff$" + "0".repeat(128);

// In-memory JWT revocation & per-user invalidation timestamps (cleared past TTL).
const MAX_REVOKED_TOKENS = 5000;
const revokedJtis = new Map();
const userInvalidBefore = new Map();

function pruneRevokedTokens(now = Date.now()) {
  for (const [jti, expMs] of revokedJtis.entries()) {
    if (expMs <= now) revokedJtis.delete(jti);
  }
  while (revokedJtis.size > MAX_REVOKED_TOKENS) {
    const first = revokedJtis.keys().next().value;
    if (first === undefined) break;
    revokedJtis.delete(first);
  }
}

export function revokeAdminToken(decodedOrToken) {
  try {
    const decoded =
      typeof decodedOrToken === "string"
        ? jwt.verify(decodedOrToken, getJwtSecret(), { algorithms: ["HS256"] })
        : decodedOrToken;
    const jti = typeof decoded?.jti === "string" ? decoded.jti : "";
    if (!jti) return;
    pruneRevokedTokens();
    const expMs = typeof decoded.exp === "number" ? decoded.exp * 1000 : Date.now() + 8 * 3600 * 1000;
    revokedJtis.set(jti, expMs);
  } catch {
    // Ignore invalid/expired token on logout
  }
}

export function invalidateUserTokens(userId) {
  const id = String(userId || "").trim();
  if (!id) return;
  userInvalidBefore.set(id, Date.now());
}

export async function authenticateAdminUser(email, passcode) {
  const normalizedEmail = email.trim().toLowerCase();
  const envEmail = (process.env.ADMIN_EMAIL || "admin@equation14.com").trim().toLowerCase();
  const envPass = (process.env.ADMIN_PASSCODE || "").trim();

  let pool;
  let dbUser;
  try {
    pool = await ensureDatabaseReady();
    dbUser = await findAdminUserByEmail(pool, normalizedEmail);
  } catch (err) {
    // Allow Main Administrator verified via env credentials when Google Sheets API is temporarily unreachable
    if (envPass && safeCompare(normalizedEmail, envEmail) && safeCompare(passcode, envPass)) {
      return { ok: true, user: buildRootUser(envEmail) };
    }
    throw err;
  }

  if (dbUser) {
    const matchesDb = verifyPassword(passcode, dbUser.passwordHash);
    const matchesRootEnv =
      dbUser.isRoot && envPass && safeCompare(normalizedEmail, envEmail) && safeCompare(passcode, envPass);

    // Return identical 401 regardless of password correctness or suspension status
    // so attackers cannot probe whether a suspended account's password was right.
    if ((!matchesDb && !matchesRootEnv) || !dbUser.isActive) {
      return { ok: false, status: 401, error: "Invalid admin credentials." };
    }

    await recordAdminLoginTimestamp(dbUser.id);
    const cleanUser = { ...dbUser };
    delete cleanUser.passwordHash;
    return { ok: true, user: cleanUser };
  }

  // Always perform a dummy scrypt work factor when email is unknown or falls back to env check.
  verifyPassword(passcode, DUMMY_SCRYPT_HASH);
  if (envPass && safeCompare(normalizedEmail, envEmail) && safeCompare(passcode, envPass)) {
    return { ok: true, user: buildRootUser(envEmail) };
  }

  return { ok: false, status: 401, error: "Invalid admin credentials." };
}

export function signAdminToken(user) {
  return jwt.sign(
    {
      jti: crypto.randomUUID(),
      sub: user.email,
      uid: user.id,
      role: "admin",
      roleName: user.roleName,
      isRoot: Boolean(user.isRoot),
    },
    getJwtSecret(),
    {
      algorithm: "HS256",
      expiresIn: "8h",
    }
  );
}

export async function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (!token) {
    return res.status(401).json({ ok: false, error: "Authentication required." });
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] });
    if (!decoded || typeof decoded !== "object" || decoded.role !== "admin") {
      return res.status(403).json({ ok: false, error: "Forbidden." });
    }

    const jti = typeof decoded.jti === "string" ? decoded.jti : "";
    if (jti && revokedJtis.has(jti)) {
      return res.status(401).json({ ok: false, error: "Session has been signed out." });
    }

    const uid = typeof decoded.uid === "string" ? decoded.uid : "";
    const invalidBeforeMs = uid ? userInvalidBefore.get(uid) || 0 : 0;
    const issuedAtMs = typeof decoded.iat === "number" ? decoded.iat * 1000 : 0;
    if (invalidBeforeMs && issuedAtMs < invalidBeforeMs) {
      return res.status(401).json({ ok: false, error: "Session invalidated. Please sign in again." });
    }

    const envEmail = (process.env.ADMIN_EMAIL || "admin@equation14.com").trim().toLowerCase();
    try {
      const pool = await ensureDatabaseReady();
      const liveUser = uid
        ? await findAdminUserById(pool, uid)
        : await findAdminUserByEmail(pool, String(decoded.sub));

      if (liveUser) {
        if (!liveUser.isActive) {
          return res.status(403).json({ ok: false, error: "Account has been suspended." });
        }
        req.adminUser = liveUser;
        req.adminTokenDecoded = decoded;
        return next();
      }
    } catch (dbError) {
      if (String(decoded.sub || "").toLowerCase() !== envEmail) {
        return next(dbError);
      }
    }

    if (String(decoded.sub || "").toLowerCase() === envEmail) {
      req.adminUser = buildRootUser(envEmail);
      req.adminTokenDecoded = decoded;
      return next();
    }

    return res.status(401).json({ ok: false, error: "Admin user no longer exists." });
  } catch {
    return res.status(401).json({ ok: false, error: "Invalid or expired session token." });
  }
}

export function requirePermission(permission) {
  return (req, res, next) => {
    if (hasUserPermission(req.adminUser, permission)) {
      return next();
    }
    return res.status(403).json({
      ok: false,
      error: `Access denied: missing IAM permission (${permission}).`,
    });
  };
}
