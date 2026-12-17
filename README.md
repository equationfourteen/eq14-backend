# eq14-backend

Express API server for **EQ14** (Corporate Training, Corporate Canvas, Admin Console, SEO/AEO/GEO Manager), powered by **Google Sheets** (database) and **Google Drive** (file storage & backups).

## Quick Start

1. Copy `env.example` to `.env` and fill in your Google Sheets ID, Google Drive folder ID, Apps Script Web App URL (from `scripts/google_drive_bridge.gs`), service account JSON path/payload, and JWT/Admin secrets.
2. Install dependencies & initialize worksheet tabs:
   ```bash
   npm install
   npm run db:init
   npm run dev
   ```
3. Server listens on `http://localhost:4000` (`/api/health`, `/api/public/*`, `/api/v1/auth/*`, `/api/admin/*`).
