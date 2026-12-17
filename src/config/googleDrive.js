import {
  getAppsScriptBridgeConfig,
  getDriveUploadMode,
  getGoogleAuthMetadata,
  getGoogleDriveFolderId,
  googleDriveWriteFetch,
  googleFetch,
} from "./googleAuth.js";

function sanitizeDriveQueryValue(val) {
  return String(val || "").replace(/['\\]/g, "");
}

async function listFolderTreeRecursive(rootFolderId) {
  const collected = [];
  const visited = new Set();

  async function walk(currentId, prefix = "") {
    if (!currentId || visited.has(currentId) || visited.size > 40) return;
    visited.add(currentId);

    let pageToken = "";
    do {
      const listUrl = new URL("https://www.googleapis.com/drive/v3/files");
      listUrl.searchParams.set("pageSize", "100");
      listUrl.searchParams.set(
        "q",
        `'${sanitizeDriveQueryValue(currentId)}' in parents and trashed = false`
      );
      listUrl.searchParams.set("orderBy", "modifiedTime desc");
      listUrl.searchParams.set("supportsAllDrives", "true");
      listUrl.searchParams.set("includeItemsFromAllDrives", "true");
      listUrl.searchParams.set(
        "fields",
        "nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,owners(emailAddress))"
      );
      if (pageToken) listUrl.searchParams.set("pageToken", pageToken);

      const res = await googleFetch(listUrl.toString());
      if (!res.ok) break;
      const json = await res.json();
      const items = Array.isArray(json.files) ? json.files : [];

      for (const item of items) {
        if (item.mimeType === "application/vnd.google-apps.folder") {
          await walk(String(item.id), `${prefix}${String(item.name || "")}/`);
        } else {
          collected.push({
            id: String(item.id),
            name: String(item.name),
            folderPath: prefix.replace(/\/$/, ""),
            mimeType: String(item.mimeType || ""),
            size: Number(item.size || 0),
            modifiedTime: String(item.modifiedTime || ""),
            webViewLink: String(item.webViewLink || ""),
            proxyUrl: `/api/public/media/${String(item.id)}`,
          });
        }
      }

      pageToken = String(json.nextPageToken || "");
    } while (pageToken);
  }

  await walk(rootFolderId);
  return collected;
}

export async function inspectDriveStorage() {
  const authMeta = getGoogleAuthMetadata();
  if (!authMeta.configured) {
    return {
      ok: false,
      connected: false,
      canUploadFiles: false,
      uploadMode: getDriveUploadMode(),
      clientEmail: "",
      folderId: authMeta.driveFolderId,
      quota: null,
      files: [],
      error: authMeta.error || "Google credentials not configured.",
    };
  }

  const folderId = getGoogleDriveFolderId();
  const aboutRes = await googleFetch(
    "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName),storageQuota"
  );
  const aboutJson = aboutRes.ok ? await aboutRes.json() : null;

  let folderMeta = null;
  if (folderId) {
    const fRes = await googleFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        folderId
      )}?supportsAllDrives=true&fields=id,name,driveId,capabilities(canAddChildren),owners(emailAddress)`
    );
    if (fRes.ok) {
      folderMeta = await fRes.json();
    }
  }

  const files = folderId ? await listFolderTreeRecursive(folderId) : [];
  const uploadMode = getDriveUploadMode();
  const hasSharedDrive = Boolean(folderMeta?.driveId);
  const quotaLimit = Number(aboutJson?.storageQuota?.limit ?? 0);
  const canUploadFiles =
    uploadMode === "apps-script" ||
    uploadMode === "oauth-user" ||
    hasSharedDrive ||
    quotaLimit > 0;

  return {
    ok: true,
    connected: aboutRes.ok && (!folderId || Boolean(folderMeta)),
    canUploadFiles,
    uploadMode,
    folderName: folderMeta?.name ? String(folderMeta.name) : "",
    folderOwner: folderMeta?.owners?.[0]?.emailAddress
      ? String(folderMeta.owners[0].emailAddress)
      : "",
    isSharedDrive: hasSharedDrive,
    clientEmail: String(aboutJson?.user?.emailAddress || authMeta.clientEmail),
    folderId,
    quota: aboutJson?.storageQuota ?? null,
    files,
  };
}

async function uploadViaAppsScript({
  fileName,
  mimeType,
  contentBuffer,
  folderId,
  subfolder = "",
}) {
  const { url, secret } = getAppsScriptBridgeConfig();
  if (!url) {
    return { ok: false, error: "GOOGLE_DRIVE_APPS_SCRIPT_URL is not configured." };
  }

  const resp = await fetch(url, {
    method: "POST",
    redirect: "follow",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret,
      folder_id: folderId,
      subfolder,
      filename: fileName,
      mime_type: mimeType,
      data_base64: contentBuffer.toString("base64"),
    }),
    signal: AbortSignal.timeout(60000),
  });

  const text = await resp.text();
  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        error:
          'Apps Script bridge returned HTTP ' +
          resp.status +
          ' (Google Login required). Open script.google.com -> Deploy -> Manage deployments -> Edit -> set "Who has access" to "Anyone" -> Deploy.',
      };
    }
    return {
      ok: false,
      error: `Apps Script bridge returned HTTP ${resp.status}: ${text.slice(0, 200)}`,
    };
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: `Apps Script bridge returned non-JSON (ensure Web App "Who has access" is set to Anyone): ${text.slice(0, 200)}`,
    };
  }

  if (!data.success || !data.file_id) {
    return { ok: false, error: data.error || "Apps Script upload failed." };
  }

  const fileId = String(data.file_id);
  return {
    ok: true,
    file: {
      id: fileId,
      name: String(data.name || fileName),
      folderPath: subfolder,
      mimeType: String(data.mime_type || mimeType),
      size: Number(data.size || contentBuffer.length),
      webViewLink: String(data.web_view_link || `https://drive.google.com/file/d/${fileId}/view`),
      proxyUrl: `/api/public/media/${fileId}`,
      modifiedTime: new Date().toISOString(),
    },
  };
}

export async function uploadFileToDrive({
  fileName,
  mimeType = "application/json",
  content,
  folderId = getGoogleDriveFolderId(),
  subfolder = "",
}) {
  const bodyBuffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");

  if (getAppsScriptBridgeConfig().url) {
    return uploadViaAppsScript({
      fileName,
      mimeType,
      contentBuffer: bodyBuffer,
      folderId,
      subfolder,
    });
  }

  const metadata = {
    name: fileName,
    mimeType,
    ...(folderId ? { parents: [folderId] } : {}),
  };

  const boundary = `eq14_boundary_${Date.now().toString(36)}`;
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(
      metadata
    )}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    "utf8"
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--`, "utf8");
  const multipartBody = Buffer.concat([preamble, bodyBuffer, epilogue]);

  const res = await googleDriveWriteFetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size,webViewLink,modifiedTime",
    {
      method: "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: multipartBody,
    }
  );

  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = json?.error?.errors?.[0]?.reason || "";
    const msg = json?.error?.message || `Google Drive upload failed (HTTP ${res.status})`;
    return {
      ok: false,
      quotaExceeded: reason === "storageQuotaExceeded" || res.status === 403,
      error: msg,
    };
  }

  const fileId = String(json.id);
  return {
    ok: true,
    file: {
      id: fileId,
      name: String(json.name || fileName),
      folderPath: "",
      mimeType: String(json.mimeType || mimeType),
      size: Number(json.size || bodyBuffer.length),
      webViewLink: String(json.webViewLink || `https://drive.google.com/file/d/${fileId}/view`),
      proxyUrl: `/api/public/media/${fileId}`,
      modifiedTime: String(json.modifiedTime || new Date().toISOString()),
    },
  };
}

export async function deleteDriveFile(fileId) {
  const { url, secret } = getAppsScriptBridgeConfig();
  if (url) {
    try {
      const resp = await fetch(url, {
        method: "POST",
        redirect: "follow",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", secret, file_id: fileId }),
        signal: AbortSignal.timeout(30000),
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        if (data.success) return { ok: true, status: 200 };
      }
    } catch {
      // Fallback to Drive API delete below
    }
  }

  const res = await googleDriveWriteFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    { method: "DELETE" }
  );
  return { ok: res.ok, status: res.status };
}

export async function fetchDriveFileStream(fileId) {
  const cleanId = String(fileId || "").trim();
  if (!/^[A-Za-z0-9_-]{10,120}$/.test(cleanId)) {
    return { ok: false, status: 400, error: "Invalid Drive file ID." };
  }

  const metaRes = await googleFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      cleanId
    )}?supportsAllDrives=true&fields=id,name,mimeType,size`
  );
  if (!metaRes.ok) {
    return { ok: false, status: metaRes.status, error: "Drive file not found." };
  }
  const meta = await metaRes.json();

  const mediaRes = await googleFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      cleanId
    )}?alt=media&supportsAllDrives=true`
  );
  if (!mediaRes.ok) {
    return { ok: false, status: mediaRes.status, error: "Failed downloading Drive file." };
  }

  const arrayBuf = await mediaRes.arrayBuffer();
  return {
    ok: true,
    buffer: Buffer.from(arrayBuf),
    fileName: String(meta.name || cleanId),
    mimeType: String(meta.mimeType || "application/octet-stream"),
  };
}
