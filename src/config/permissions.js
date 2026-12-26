import crypto from "node:crypto";

export const ALL_PERMISSIONS = [
  "overview:view",
  "inquiries:read",
  "inquiries:write",
  "messages:read",
  "messages:write",
  "events:read",
  "events:write",
  "faculty:read",
  "faculty:write",
  "crm:read",
  "crm:write",
  "visitors:read",
  "visitors:write",
  "catalog:read",
  "catalog:write",
  "docs:read",
  "docs:write",
  "content:read",
  "content:write",
  "seo:read",
  "seo:write",
  "settings:read",
  "settings:write",
  "analytics:read",
  "analytics:write",
  "iam:manage",
];

export const ROLE_PRESETS = {
  super_admin: [...ALL_PERMISSIONS],
  operations_manager: [
    "overview:view",
    "inquiries:read",
    "inquiries:write",
    "messages:read",
    "messages:write",
    "events:read",
    "events:write",
    "faculty:read",
    "faculty:write",
    "visitors:read",
  ],
  content_editor: [
    "overview:view",
    "catalog:read",
    "catalog:write",
    "docs:read",
    "docs:write",
    "content:read",
    "content:write",
    "seo:read",
    "seo:write",
  ],
  analyst_viewer: [
    "overview:view",
    "inquiries:read",
    "messages:read",
    "events:read",
    "faculty:read",
    "visitors:read",
    "catalog:read",
    "docs:read",
    "content:read",
    "seo:read",
    "settings:read",
  ],
};

export function normalizePermissions(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = new Set(ALL_PERMISSIONS);
  const out = new Set();
  for (const item of raw) {
    const key = String(item || "").trim();
    if (key === "*") return [...ALL_PERMISSIONS];
    if (valid.has(key)) out.add(key);
  }
  return [...out];
}

export function resolveRolePermissions(roleName, customPermissions = []) {
  if (roleName && Object.prototype.hasOwnProperty.call(ROLE_PRESETS, roleName)) {
    return [...ROLE_PRESETS[roleName]];
  }
  return normalizePermissions(customPermissions);
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function hasUserPermission(user, permission) {
  if (!user) return false;
  if (user.isRoot) return true;
  const perms = Array.isArray(user.permissions) ? user.permissions : [];
  if (perms.includes("*")) return true;
  return perms.includes(permission);
}
