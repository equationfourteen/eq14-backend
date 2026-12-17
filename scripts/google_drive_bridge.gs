/**
 * Google Apps Script Bridge for EQ14 Google Drive Uploads & Deletes
 *
 * Setup (takes ~60 seconds, 100% free on equationfourteen@gmail.com):
 * 1. Open https://script.google.com and click "New project".
 * 2. Paste this entire file and save it as "EQ14 Drive Bridge".
 * 3. Click "Deploy" -> "New deployment" -> Type: "Web app".
 *    - Execute as: "Me (equationfourteen@gmail.com)"
 *    - Who has access: "Anyone"
 * 4. Authorize Drive access once when prompted.
 * 5. Copy the Web App URL (ends with /exec) into backend/.env as:
 *    GOOGLE_DRIVE_APPS_SCRIPT_URL=https://script.google.com/macros/s/.../exec
 */

var TARGET_FOLDER_ID = "1XtPf2mYzRi-22Z9ezUs-DJZxUEOexIYz";
// Optional: set the same secret in backend/.env as GOOGLE_DRIVE_APPS_SCRIPT_SECRET
var BRIDGE_SECRET = "";

function doGet() {
  return ContentService.createTextOutput(
    JSON.stringify({ ok: true, service: "eq14-drive-bridge" })
  ).setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateSubfolder(rootFolder, subfolderName) {
  if (!subfolderName) return rootFolder;
  var cleanName = String(subfolderName).replace(/[\\/:*?"<>|]/g, "_").trim();
  if (!cleanName) return rootFolder;
  var matches = rootFolder.getFoldersByName(cleanName);
  if (matches.hasNext()) {
    return matches.next();
  }
  return rootFolder.createFolder(cleanName);
}

function doPost(e) {
  try {
    var payload = JSON.parse(e.postData.contents);

    if (BRIDGE_SECRET && payload.secret !== BRIDGE_SECRET) {
      return ContentService.createTextOutput(
        JSON.stringify({ success: false, error: "Unauthorized secret" })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    if (payload.action === "delete") {
      if (!payload.file_id) {
        return ContentService.createTextOutput(
          JSON.stringify({ success: false, error: "file_id is required" })
        ).setMimeType(ContentService.MimeType.JSON);
      }
      var targetFile = DriveApp.getFileById(payload.file_id);
      targetFile.setTrashed(true);
      return ContentService.createTextOutput(
        JSON.stringify({ success: true, deleted: true, file_id: payload.file_id })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    var folderId = payload.folder_id || TARGET_FOLDER_ID;
    var filename = payload.filename || ("eq14_upload_" + Date.now());
    var mimeType = payload.mime_type || "application/octet-stream";
    var bytes = Utilities.base64Decode(payload.data_base64);
    var blob = Utilities.newBlob(bytes, mimeType, filename);

    var rootFolder = DriveApp.getFolderById(folderId);
    var destination = payload.subfolder ? getOrCreateSubfolder(rootFolder, payload.subfolder) : rootFolder;
    var file = destination.createFile(blob);

    try {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    } catch (shareErr) {}

    return ContentService.createTextOutput(
      JSON.stringify({
        success: true,
        file_id: file.getId(),
        name: file.getName(),
        mime_type: file.getMimeType(),
        size: file.getSize(),
        web_view_link: file.getUrl()
      })
    ).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ success: false, error: err.toString() })
    ).setMimeType(ContentService.MimeType.JSON);
  }
}
