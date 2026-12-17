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

    if (!matchesDb && !matchesRootEnv) {
      return { ok: false, status: 401, error: "Invalid admin credentials." };
    }
    if (!dbUser.isActive) {
      return { ok: false, status: 403, error: "Account suspended by Main Administrator." };
    }

    await recordAdminLoginTimestamp(dbUser.id);
    const cleanUser = { ...dbUser };
    delete cleanUser.passwordHash;
    return { ok: true, user: cleanUser };
  }

  if (envPass && safeCompare(normalizedEmail, envEmail) && safeCompare(passcode, envPass)) {
    return { ok: true, user: buildRootUser(envEmail) };
  }

  return { ok: false, status: 401, error: "Invalid admin credentials." };
}

export function signAdminToken(user) {
  return jwt.sign(
    {
      sub: user.email,
      uid: user.id,
      role: "admin",
      roleName: user.roleName,
      isRoot: Boolean(user.isRoot),
    },
    getJwtSecret(),
    {
      algorithm: "HS256",
      expiresIn: "12h",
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

    const envEmail = (process.env.ADMIN_EMAIL || "admin@equation14.com").trim().toLowerCase();
    try {
      const pool = await ensureDatabaseReady();
      const uid = typeof decoded.uid === "string" ? decoded.uid : "";
      const liveUser = uid
        ? await findAdminUserById(pool, uid)
        : await findAdminUserByEmail(pool, String(decoded.sub));

      if (liveUser) {
        if (!liveUser.isActive) {
          return res.status(403).json({ ok: false, error: "Account has been suspended." });
        }
        req.adminUser = liveUser;
        return next();
      }
    } catch (dbError) {
      if (String(decoded.sub || "").toLowerCase() !== envEmail) {
        return next(dbError);
      }
    }

    if (String(decoded.sub || "").toLowerCase() === envEmail) {
      req.adminUser = buildRootUser(envEmail);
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
