import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/drive",
].join(" ");

let cachedCreds = null;
let cachedSaToken = "";
let cachedSaExpiryMs = 0;
let inFlightSaPromise = null;

let cachedUserToken = "";
let cachedUserExpiryMs = 0;
let inFlightUserPromise = null;

function resolveCredentialsPath() {
  const configured = (process.env.GOOGLE_SERVICE_ACCOUNT_PATH || "").trim();
  const candidates = [
    configured ? path.resolve(process.cwd(), configured) : "",
    configured ? path.resolve(configured) : "",
    path.resolve(process.cwd(), "service-account.json"),
    path.resolve(process.cwd(), "../service-account.json"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "";
}

export function loadServiceAccountCredentials() {
  if (cachedCreds) return cachedCreds;

  let inlineJson = (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "").trim();
  if (inlineJson) {
    if (
      (inlineJson.startsWith('"') && inlineJson.endsWith('"')) ||
      (inlineJson.startsWith("'") && inlineJson.endsWith("'"))
    ) {
      inlineJson = inlineJson.slice(1, -1).trim();
    }
    const decoded = inlineJson.startsWith("{")
      ? inlineJson
      : Buffer.from(inlineJson, "base64").toString("utf8").trim();
    const parsed = JSON.parse(decoded);
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error("Invalid GOOGLE_SERVICE_ACCOUNT_JSON payload.");
    }
    parsed.private_key = String(parsed.private_key).replace(/\\n/g, "\n");
    cachedCreds = parsed;
    return cachedCreds;
  }

  const filePath = resolveCredentialsPath();
  if (!filePath) {
    throw new Error(
      "Google Service Account JSON not found. Set GOOGLE_SERVICE_ACCOUNT_PATH or GOOGLE_SERVICE_ACCOUNT_JSON in backend/.env."
    );
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error("Invalid Google Service Account JSON file.");
  }
  cachedCreds = parsed;
  return cachedCreds;
}

export function getGoogleSpreadsheetId() {
  const id = (process.env.GOOGLE_SPREADSHEET_ID || "").trim();
  if (!id) {
    throw new Error("GOOGLE_SPREADSHEET_ID is required in backend/.env.");
  }
  return id;
}

export function getGoogleDriveFolderId() {
  return (process.env.GOOGLE_DRIVE_FOLDER_ID || "").trim();
}

export function getAppsScriptBridgeConfig() {
  return {
    url: (process.env.GOOGLE_DRIVE_APPS_SCRIPT_URL || "").trim(),
    secret: (process.env.GOOGLE_DRIVE_APPS_SCRIPT_SECRET || "").trim(),
  };
}

function loadOAuthClientInfo() {
  const clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || "").trim();
  const clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim();
  if (clientId && clientSecret) {
    return { clientId, clientSecret };
  }

  const secretPath = (process.env.GOOGLE_OAUTH_CLIENT_SECRET_FILE || "").trim();
  if (secretPath) {
    const resolved = path.resolve(process.cwd(), secretPath);
    if (fs.existsSync(resolved)) {
      const data = JSON.parse(fs.readFileSync(resolved, "utf8"));
      const info = data.installed || data.web || {};
      if (info.client_id && info.client_secret) {
        return { clientId: info.client_id, clientSecret: info.client_secret };
      }
    }
  }
  return null;
}

export function hasUserOAuthConfig() {
  const refreshToken = (process.env.GOOGLE_OAUTH_REFRESH_TOKEN || "").trim();
  return Boolean(refreshToken && loadOAuthClientInfo());
}

export function getDriveUploadMode() {
  if (getAppsScriptBridgeConfig().url) return "apps-script";
  if (hasUserOAuthConfig()) return "oauth-user";
  return "service-account";
}

export function getGoogleAuthMetadata() {
  try {
    const creds = loadServiceAccountCredentials();
    return {
      configured: true,
      projectId: String(creds.project_id || ""),
      clientEmail: String(creds.client_email || ""),
      spreadsheetId: (process.env.GOOGLE_SPREADSHEET_ID || "").trim(),
      driveFolderId: getGoogleDriveFolderId(),
      driveUploadMode: getDriveUploadMode(),
    };
  } catch (error) {
    return {
      configured: false,
      projectId: "",
      clientEmail: "",
      spreadsheetId: (process.env.GOOGLE_SPREADSHEET_ID || "").trim(),
      driveFolderId: getGoogleDriveFolderId(),
      driveUploadMode: getDriveUploadMode(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function encodeBase64UrlJson(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

async function mintServiceAccountToken() {
  const creds = loadServiceAccountCredentials();
  const nowSec = Math.floor(Date.now() / 1000);
  const header = encodeBase64UrlJson({ alg: "RS256", typ: "JWT" });
  const claimSet = encodeBase64UrlJson({
    iss: creds.client_email,
    scope: GOOGLE_SCOPES,
    aud: "https://oauth2.googleapis.com/token",
    iat: nowSec,
    exp: nowSec + 3600,
  });

  const unsignedJwt = `${header}.${claimSet}`;
  const signature = crypto
    .createSign("RSA-SHA256")
    .update(unsignedJwt)
    .sign(creds.private_key, "base64url");

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsignedJwt}.${signature}`,
    }),
    signal: AbortSignal.timeout(12000),
  });

  const data = await response.json();
  if (!response.ok || !data.access_token) {
    const detail = data?.error_description || data?.error || `HTTP ${response.status}`;
    const hint = /invalid jwt signature|invalid_grant/i.test(String(detail))
      ? " The service account key is invalid or was revoked. Open Google Cloud Console > IAM & Admin > Service Accounts > " +
        (creds.client_email || "your service account") +
        " > Keys, create a new JSON key, and replace GOOGLE_SERVICE_ACCOUNT_PATH (or GOOGLE_SERVICE_ACCOUNT_JSON) in backend/.env."
      : "";
    throw new Error(`Google OAuth failed: ${detail}.${hint}`);
  }

  const expiresInSec = Number(data.expires_in || 3600);
  cachedSaToken = String(data.access_token);
  cachedSaExpiryMs = Date.now() + Math.max(60, expiresInSec - 300) * 1000;
  return cachedSaToken;
}

async function mintUserOAuthToken() {
  const refreshToken = (process.env.GOOGLE_OAUTH_REFRESH_TOKEN || "").trim();
  const client = loadOAuthClientInfo();
  if (!refreshToken || !client) return null;

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(12000),
  });

  const data = await response.json();
  if (!response.ok || !data.access_token) {
    const detail = data?.error_description || data?.error || `HTTP ${response.status}`;
    throw new Error(`Google User OAuth refresh failed: ${detail}`);
  }

  const expiresInSec = Number(data.expires_in || 3600);
  cachedUserToken = String(data.access_token);
  cachedUserExpiryMs = Date.now() + Math.max(60, expiresInSec - 300) * 1000;
  return cachedUserToken;
}

export async function getGoogleAccessToken() {
  if (cachedSaToken && Date.now() < cachedSaExpiryMs) {
    return cachedSaToken;
  }
  if (!inFlightSaPromise) {
    inFlightSaPromise = mintServiceAccountToken().finally(() => {
      inFlightSaPromise = null;
    });
  }
  return inFlightSaPromise;
}

export async function getGoogleUserAccessToken() {
  if (!hasUserOAuthConfig()) return null;
  if (cachedUserToken && Date.now() < cachedUserExpiryMs) {
    return cachedUserToken;
  }
  if (!inFlightUserPromise) {
    inFlightUserPromise = mintUserOAuthToken().finally(() => {
      inFlightUserPromise = null;
    });
  }
  return inFlightUserPromise;
}

export async function googleFetch(url, options = {}) {
  const token = await getGoogleAccessToken();
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);

  return fetch(url, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(15000),
  });
}

export async function googleDriveWriteFetch(url, options = {}) {
  const userToken = await getGoogleUserAccessToken();
  const token = userToken || (await getGoogleAccessToken());
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);

  return fetch(url, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(60000),
  });
}

const scopedTokenCache = new Map();

/**
 * Mints and caches a read-only Service Account OAuth token for an arbitrary Google API scope.
 */
async function mintScopedServiceAccountToken(scope, label) {
  const cached = scopedTokenCache.get(scope);
  if (cached && Date.now() < cached.expiryMs) {
    return cached.token;
  }

  const creds = loadServiceAccountCredentials();
  const nowSec = Math.floor(Date.now() / 1000);
  const header = encodeBase64UrlJson({ alg: "RS256", typ: "JWT" });
  const claimSet = encodeBase64UrlJson({
    iss: creds.client_email,
    scope,
    aud: "https://oauth2.googleapis.com/token",
    iat: nowSec,
    exp: nowSec + 3600,
  });

  const unsignedJwt = `${header}.${claimSet}`;
  const signature = crypto
    .createSign("RSA-SHA256")
    .update(unsignedJwt)
    .sign(creds.private_key, "base64url");

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsignedJwt}.${signature}`,
    }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) {
    const detail = data?.error_description || data?.error || `HTTP ${response.status}`;
    throw new Error(`${label} Service Account OAuth failed: ${detail}`);
  }
  const expiresInSec = Number(data.expires_in || 3600);
  const token = String(data.access_token);
  scopedTokenCache.set(scope, {
    token,
    expiryMs: Date.now() + Math.max(60, expiresInSec - 300) * 1000,
  });
  return token;
}

/**
 * Mints a read-only Search Console access token via the configured Service Account.
 * Works once the Service Account email is added as a user in Google Search Console.
 */
export function getSearchConsoleAccessToken() {
  return mintScopedServiceAccountToken(
    "https://www.googleapis.com/auth/webmasters.readonly",
    "Search Console"
  );
}

/**
 * Mints a read/write Search Console access token so the admin can resubmit
 * sitemaps when indexed URLs drop behind. Requires siteFullUser on GSC.
 */
export function getSearchConsoleWriteToken() {
  return mintScopedServiceAccountToken(
    "https://www.googleapis.com/auth/webmasters",
    "Search Console Write"
  );
}

/**
 * Mints a read-only Google Analytics 4 Data API access token via the Service Account.
 * Works once the Service Account email has Viewer access on the GA4 property.
 */
export function getAnalyticsAccessToken() {
  return mintScopedServiceAccountToken(
    "https://www.googleapis.com/auth/analytics.readonly",
    "Google Analytics"
  );
}
