import { ensureDatabaseReady } from "../src/config/db.js";
import { getGoogleAuthMetadata } from "../src/config/googleAuth.js";

const meta = getGoogleAuthMetadata();
await ensureDatabaseReady(true);

console.log(
  `Google Sheets database initialized cleanly on spreadsheet "${meta.spreadsheetId}" (${meta.clientEmail}).`
);
