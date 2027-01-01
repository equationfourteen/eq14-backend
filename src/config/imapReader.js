import tls from "node:tls";

/**
 * Lightweight zero-dependency IMAP4rev1 reader over TLS (port 993) to fetch
 * recent INBOX messages using existing SMTP/IMAP credentials.
 */

const KNOWN_IMAP_BY_SMTP = {
  "smtp.zoho.com": ["imap.zoho.com"],
  "smtppro.zoho.com": ["imap.zoho.com"],
  "smtp.zoho.in": ["imap.zoho.in"],
  "smtppro.zoho.in": ["imap.zoho.in"],
  "smtp.zoho.eu": ["imap.zoho.eu"],
  "smtp.gmail.com": ["imap.gmail.com"],
  "smtp.office365.com": ["outlook.office365.com"],
  "smtp-mail.outlook.com": ["outlook.office365.com"],
  "smtp.hostinger.com": ["imap.hostinger.com"],
  "smtpout.secureserver.net": ["imap.secureserver.net"],
  "smtp.mail.yahoo.com": ["imap.mail.yahoo.com"],
  "smtp.yandex.com": ["imap.yandex.com"],
  "smtp.fastmail.com": ["imap.fastmail.com"],
  "smtp.titan.email": ["imap.titan.email"],
  "smtp.migadu.com": ["imap.migadu.com"],
  "smtp.privateemail.com": ["mail.privateemail.com"],
};

export function normalizeMailHostname(rawInput) {
  let raw = String(rawInput || "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .toLowerCase();
  if (!raw) return "";

  if (raw.includes("://")) {
    try {
      const parsed = new URL(raw);
      if (parsed.hostname) {
        raw = parsed.hostname.toLowerCase();
      }
    } catch {
      raw = raw.replace(/^[a-z0-9+.-]+:\/\//i, "");
    }
  }

  raw = raw.split("/")[0].split("?")[0].split("#")[0].trim();
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0) {
    raw = raw.slice(0, colonIdx);
  }
  if (raw.startsWith("www.")) {
    raw = raw.slice(4);
  }
  return raw;
}

export function normalizeSmtpHost(rawInput) {
  const host = normalizeMailHostname(rawInput);
  if (!host) return "";
  switch (host) {
    case "gmail.com":
    case "googlemail.com":
    case "mail.google.com":
    case "accounts.google.com":
    case "smtp.googlemail.com":
      return "smtp.gmail.com";
    case "zoho.com":
    case "mail.zoho.com":
      return "smtp.zoho.com";
    case "zoho.in":
    case "mail.zoho.in":
      return "smtp.zoho.in";
    case "zoho.eu":
    case "mail.zoho.eu":
      return "smtp.zoho.eu";
    case "outlook.com":
    case "hotmail.com":
    case "live.com":
    case "office365.com":
    case "outlook.office365.com":
      return "smtp.office365.com";
    case "yahoo.com":
    case "mail.yahoo.com":
      return "smtp.mail.yahoo.com";
    case "hostinger.com":
    case "mail.hostinger.com":
    case "hpanel.hostinger.com":
      return "smtp.hostinger.com";
    default:
      return host;
  }
}

export function normalizeImapHostInput(rawInput) {
  const host = normalizeMailHostname(rawInput);
  if (!host) return "";
  switch (host) {
    case "gmail.com":
    case "googlemail.com":
    case "mail.google.com":
    case "accounts.google.com":
    case "smtp.gmail.com":
      return "imap.gmail.com";
    case "zoho.com":
    case "mail.zoho.com":
    case "smtp.zoho.com":
      return "imap.zoho.com";
    case "zoho.in":
    case "mail.zoho.in":
    case "smtp.zoho.in":
      return "imap.zoho.in";
    case "zoho.eu":
    case "mail.zoho.eu":
    case "smtp.zoho.eu":
      return "imap.zoho.eu";
    case "outlook.com":
    case "hotmail.com":
    case "live.com":
    case "office365.com":
    case "smtp.office365.com":
      return "outlook.office365.com";
    case "yahoo.com":
    case "mail.yahoo.com":
    case "smtp.mail.yahoo.com":
      return "imap.mail.yahoo.com";
    case "hostinger.com":
    case "mail.hostinger.com":
    case "smtp.hostinger.com":
      return "imap.hostinger.com";
    default:
      return host;
  }
}

export function inferImapCandidates(smtpHost, username = "") {
  const host = normalizeSmtpHost(smtpHost);
  const candidates = [];
  const pushUnique = (h) => {
    const clean = String(h || "").trim().toLowerCase();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };

  if (host) {
    if (host.startsWith("imap.")) pushUnique(host);
    if (KNOWN_IMAP_BY_SMTP[host]) {
      KNOWN_IMAP_BY_SMTP[host].forEach(pushUnique);
    }
    if (host.startsWith("smtp.")) {
      const rest = host.slice(5);
      pushUnique(`imap.${rest}`);
      pushUnique(`mail.${rest}`);
    } else if (host.startsWith("mail.")) {
      pushUnique(host);
      pushUnique(`imap.${host.slice(5)}`);
    } else {
      pushUnique(`imap.${host}`);
      pushUnique(host);
    }
  }

  const emailParts = String(username || "").trim().toLowerCase().split("@");
  if (emailParts.length === 2 && emailParts[1].includes(".")) {
    const userDomain = emailParts[1];
    if (userDomain === "gmail.com" || userDomain === "googlemail.com") {
      pushUnique("imap.gmail.com");
    } else if (userDomain === "outlook.com" || userDomain === "hotmail.com" || userDomain === "live.com") {
      pushUnique("outlook.office365.com");
    } else {
      pushUnique(`imap.${userDomain}`);
      pushUnique(`mail.${userDomain}`);
    }
  }

  return candidates;
}

export function inferImapHost(smtpHost, username = "") {
  return inferImapCandidates(smtpHost, username)[0] || "";
}

function decodeMimeWords(str) {
  return String(str || "").replace(
    /=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g,
    (_m, _charset, encoding, encoded) => {
      try {
        if (encoding.toUpperCase() === "B") {
          return Buffer.from(encoded, "base64").toString("utf8");
        }
        const qp = encoded
          .replace(/_/g, " ")
          .replace(/=([0-9A-Fa-f]{2})/g, (_h, hex) =>
            String.fromCharCode(parseInt(hex, 16))
          );
        return Buffer.from(qp, "latin1").toString("utf8");
      } catch {
        return encoded;
      }
    }
  );
}

function decodeQuotedPrintable(input) {
  const normalized = String(input || "").replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < normalized.length; i += 1) {
    if (
      normalized[i] === "=" &&
      i + 2 < normalized.length &&
      /^[0-9A-Fa-f]{2}$/.test(normalized.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(normalized.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(normalized.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseEmailAddressHeader(rawHeader) {
  const decoded = decodeMimeWords(rawHeader).replace(/\s+/g, " ").trim();
  const lt = decoded.lastIndexOf("<");
  const gt = decoded.lastIndexOf(">");
  if (lt >= 0 && gt > lt) {
    const emailPart = decoded.slice(lt + 1, gt).trim().toLowerCase();
    const namePart = decoded
      .slice(0, lt)
      .trim()
      .replace(/^["']|["']$/g, "")
      .replace(/\s+\.$/g, "")
      .trim();
    if (emailPart.includes("@")) {
      return { name: namePart, email: emailPart };
    }
  }
  const tokens = decoded.replace(/[<>"()]/g, " ").split(/\s+/);
  const foundEmail = tokens.find((t) => t.includes("@") && t.includes("."))?.toLowerCase() || "";
  const remainingName = decoded
    .replace(foundEmail, "")
    .replace(/[<>"]/g, "")
    .replace(/\s+\.$/g, "")
    .trim();
  return {
    name: remainingName,
    email: foundEmail,
  };
}

function formatAddressDisplay(rawHeader) {
  if (!rawHeader) return "";
  return String(rawHeader)
    .split(",")
    .map((part) => {
      const parsed = parseEmailAddressHeader(part);
      const emailLower = parsed.email.toLowerCase();
      const nameLower = parsed.name.toLowerCase();
      const localPart = (emailLower.split("@")[0] || "");
      const nameNorm = nameLower.replace(/[^a-z0-9]/g, "");
      const localNorm = localPart.replace(/[^a-z0-9]/g, "");
      const emailNorm = emailLower.replace(/[^a-z0-9]/g, "");
      if (
        parsed.name &&
        parsed.email &&
        nameNorm &&
        nameNorm !== localNorm &&
        nameNorm !== emailNorm
      ) {
        return `${parsed.name} <${parsed.email}>`;
      }
      return parsed.email || parsed.name;
    })
    .filter(Boolean)
    .join(", ");
}

function htmlToReadableText(html) {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|td|h[1-6]|blockquote|section|article)>/gi, "\n")
    .replace(/<(p|div|li|tr|h[1-6]|blockquote)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripResidualMimeArtifacts(text) {
  const lines = String(text || "").split(/\r?\n/);
  const cleaned = [];
  let skipHeaderContinuation = false;

  for (const line of lines) {
    const trimmed = line.trim();
    // Skip MIME boundary separator lines like ------=_Part_4114931_...
    if (/^--[-A-Za-z0-9'()+_.,/:=?]+(?:--)?$/.test(trimmed)) {
      skipHeaderContinuation = false;
      continue;
    }
    if (/^(Content-Type|Content-Transfer-Encoding|Content-Disposition|Content-ID|MIME-Version):/i.test(trimmed)) {
      skipHeaderContinuation = true;
      continue;
    }
    if (skipHeaderContinuation && (/^\s+boundary=/i.test(line) || /^\s+charset=/i.test(line))) {
      continue;
    }
    skipHeaderContinuation = false;
    cleaned.push(line);
  }

  return cleaned
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractBoundaryFromText(headerOrBody) {
  const m = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(String(headerOrBody || ""));
  return m ? (m[1] || m[2] || "").trim() : "";
}

function findFirstBoundaryLine(rawText) {
  const lines = String(rawText || "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed.startsWith("--") &&
      trimmed.length >= 10 &&
      trimmed.length <= 80 &&
      !trimmed.endsWith("--")
    ) {
      return trimmed.slice(2);
    }
  }
  return "";
}

function decodeLeafBody(headersLower, rawBody) {
  let content = String(rawBody || "");
  if (headersLower.includes("content-transfer-encoding: base64")) {
    try {
      content = Buffer.from(content.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {
      // keep raw on malformed base64
    }
  } else if (
    headersLower.includes("content-transfer-encoding: quoted-printable") ||
    /=\r?\n/.test(content) ||
    /=20\b/.test(content)
  ) {
    content = decodeQuotedPrintable(content);
  }

  const isHtml =
    headersLower.includes("text/html") ||
    (!headersLower.includes("text/plain") && /<\/(div|p|br|span|table|html|body)>/i.test(content));

  const readable = isHtml ? htmlToReadableText(content) : content;
  return stripResidualMimeArtifacts(readable);
}

function collectMimeParts(entityHeadersRaw, rawBody, depth = 0) {
  const out = { plain: [], html: [] };
  if (!rawBody || depth > 5) return out;

  const entityHeadersLower = String(entityHeadersRaw || "").toLowerCase();
  // Preserve exact boundary case from entityHeadersRaw because MIME boundaries are case-sensitive!
  const boundary =
    extractBoundaryFromText(entityHeadersRaw) || findFirstBoundaryLine(rawBody);

  if (boundary) {
    const marker = `--${boundary}`;
    const segments = String(rawBody).split(marker);
    if (segments.length > 1) {
      for (const seg of segments) {
        const trimmed = seg.trim();
        if (!trimmed || trimmed === "--" || trimmed.startsWith("--\r") || trimmed.startsWith("--\n")) {
          continue;
        }
        const splitIdx = seg.search(/\r?\n\r?\n/);
        if (splitIdx < 0) continue;
        const partHeadersRaw = seg.slice(0, splitIdx);
        const partBody = seg.slice(splitIdx).replace(/^\r?\n\r?\n/, "");
        const nested = collectMimeParts(partHeadersRaw, partBody, depth + 1);
        out.plain.push(...nested.plain);
        out.html.push(...nested.html);
      }
      if (out.plain.length > 0 || out.html.length > 0) {
        return out;
      }
    }
  }

  // Skip non-text binary attachments (images, pdfs, octet-stream)
  if (
    entityHeadersLower.includes("content-disposition: attachment") ||
    (entityHeadersLower.includes("content-type:") &&
      !entityHeadersLower.includes("text/plain") &&
      !entityHeadersLower.includes("text/html") &&
      !entityHeadersLower.includes("multipart/"))
  ) {
    return out;
  }

  const decoded = decodeLeafBody(entityHeadersLower, rawBody);
  if (!decoded) return out;

  if (entityHeadersLower.includes("text/html")) {
    out.html.push(decoded);
  } else {
    out.plain.push(decoded);
  }
  return out;
}

export function extractReadableTextFromMime(rawText, topContentType = "") {
  const body = String(rawText || "");
  if (!body.trim()) return "";

  const collected = collectMimeParts(
    `Content-Type: ${String(topContentType || "")}`,
    body,
    0
  );

  // Prefer cleanly formatted HTML->text when available & structured (many clients glue words in text/plain),
  // otherwise use text/plain cleanly.
  const htmlCandidate = collected.html.find((t) => t.trim().length > 0) || "";
  const plainCandidate = collected.plain.find((t) => t.trim().length > 0) || "";

  let chosen = plainCandidate || htmlCandidate;
  if (htmlCandidate && plainCandidate) {
    const plainLines = plainCandidate.split("\n").length;
    const htmlLines = htmlCandidate.split("\n").length;
    if (htmlLines > plainLines || /[a-z][A-Z][a-z]/.test(plainCandidate)) {
      chosen = htmlCandidate;
    }
  } else if (!chosen) {
    chosen = stripResidualMimeArtifacts(decodeQuotedPrintable(body));
  }

  return String(chosen || "").trim().slice(0, 6000);
}

function escapeImapString(val) {
  return `"${String(val || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function parseImapFetchRecords(rawResponse) {
  const results = [];
  const fetchRegex = /\*\s+(\d+)\s+FETCH\s+\(([\s\S]*?)(?=\r?\n\*\s+\d+\s+FETCH|\r?\nA\d{3}\s+(?:OK|NO|BAD))/g;
  let match;

  while ((match = fetchRegex.exec(rawResponse)) !== null) {
    const seq = Number(match[1]);
    const block = match[2];

    const uidMatch = /UID\s+(\d+)/i.exec(block);
    const uid = uidMatch ? uidMatch[1] : String(seq);
    const flagsMatch = /FLAGS\s+\(([^)]*)\)/i.exec(block);
    const seen = flagsMatch ? /\\Seen/i.test(flagsMatch[1]) : true;
    const dateMatch = /INTERNALDATE\s+"([^"]+)"/i.exec(block);

    const literals = [];
    let cursor = 0;
    while (cursor < block.length) {
      const litHeader = /\{(\d+)\}\r?\n/.exec(block.slice(cursor));
      if (!litHeader) break;
      const litStart = cursor + litHeader.index;
      const byteLen = Number(litHeader[1]);
      const dataStart = litStart + litHeader[0].length;
      const labelSlice = block.slice(Math.max(0, litStart - 64), litStart).toUpperCase();
      const rawBuf = Buffer.from(block.slice(dataStart), "latin1");
      const content = rawBuf.subarray(0, byteLen).toString("utf8");
      literals.push({ labelSlice, content });
      cursor = dataStart + content.length;
    }

    const headerChunk =
      literals.find((l) => l.labelSlice.includes("HEADER"))?.content || "";
    const textChunk =
      literals.find((l) => l.labelSlice.includes("[TEXT]"))?.content || "";

    const unfoldedHeaders = headerChunk.replace(/\r?\n[ \t]+/g, " ");
    const headerMap = new Map();
    for (const line of unfoldedHeaders.split(/\r?\n/)) {
      const colonIdx = line.indexOf(":");
      if (colonIdx > 0) {
        const key = line.slice(0, colonIdx).trim().toLowerCase();
        const val = decodeMimeWords(line.slice(colonIdx + 1)).trim();
        if (!headerMap.has(key)) headerMap.set(key, val);
      }
    }
    const getHeader = (name) => headerMap.get(String(name).toLowerCase()) || "";

    const fromParsed = parseEmailAddressHeader(getHeader("From"));
    const subject = getHeader("Subject") || "(No Subject)";
    const rawDate = getHeader("Date") || (dateMatch ? dateMatch[1] : "");
    const parsedTime = Date.parse(rawDate);
    const isoDate = Number.isNaN(parsedTime)
      ? new Date().toISOString()
      : new Date(parsedTime).toISOString();

    const bodyText = extractReadableTextFromMime(textChunk, getHeader("Content-Type"));

    results.push({
      id: `IMAP-${uid}`,
      uid,
      fromName: fromParsed.name || fromParsed.email || "Unknown Sender",
      fromEmail: fromParsed.email,
      to: formatAddressDisplay(getHeader("To")),
      subject,
      body: bodyText || "(Empty message body)",
      snippet: bodyText.replace(/\s+/g, " ").trim().slice(0, 140),
      receivedAt: isoDate,
      unread: !seen,
    });
  }

  return results.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
}

function connectAndFetchImapSingleHost({
  imapHost,
  port = 993,
  username,
  password,
  limit = 25,
}) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host: imapHost,
        port,
        servername: imapHost,
        rejectUnauthorized: true,
      },
      () => {}
    );

    socket.setTimeout(10000);
    let buffer = "";
    let step = "greeting";
    let totalExists = 0;
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishOk = (messages) => {
      if (settled) return;
      settled = true;
      try {
        socket.write("A004 LOGOUT\r\n");
      } catch {
        // ignore close write errors
      }
      socket.end();
      resolve(messages);
    };

    socket.on("timeout", () => finishError(new Error(`IMAP connection timed out (${imapHost}:${port}).`)));
    socket.on("error", (err) => finishError(err));

    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");

      if (step === "greeting") {
        if (/^\*\s+(OK|PREAUTH)/im.test(buffer)) {
          step = "login";
          buffer = "";
          socket.write(`A001 LOGIN ${escapeImapString(username)} ${escapeImapString(password)}\r\n`);
        } else if (/^\*\s+BYE/im.test(buffer)) {
          finishError(new Error("IMAP server closed connection during greeting."));
        }
        return;
      }

      if (step === "login") {
        if (/^A001\s+OK\b/im.test(buffer)) {
          step = "select";
          buffer = "";
          socket.write('A002 SELECT "INBOX"\r\n');
        } else if (/^A001\s+(NO|BAD)\b/im.test(buffer)) {
          const authErr = new Error(
            "IMAP login rejected. Check email username/app password or enable IMAP in mail settings."
          );
          authErr.isAuthError = true;
          finishError(authErr);
        }
        return;
      }

      if (step === "select") {
        const existsMatch = /\*\s+(\d+)\s+EXISTS/i.exec(buffer);
        if (existsMatch) {
          totalExists = Number(existsMatch[1]);
        }
        if (/^A002\s+OK\b/im.test(buffer)) {
          if (totalExists <= 0) {
            finishOk([]);
            return;
          }
          const startSeq = Math.max(1, totalExists - Math.max(1, limit) + 1);
          step = "fetch";
          buffer = "";
          socket.write(
            `A003 FETCH ${startSeq}:${totalExists} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE CONTENT-TYPE)] BODY.PEEK[TEXT]<0.32768>)\r\n`
          );
        } else if (/^A002\s+(NO|BAD)\b/im.test(buffer)) {
          finishError(new Error("Could not open INBOX folder via IMAP."));
        }
        return;
      }

      if (step === "fetch") {
        if (/\r?\nA003\s+OK\b/i.test(buffer)) {
          try {
            const messages = parseImapFetchRecords(buffer);
            finishOk(messages);
          } catch (parseErr) {
            finishError(parseErr);
          }
        } else if (/\r?\nA003\s+(NO|BAD)\b/i.test(buffer)) {
          finishError(new Error("IMAP fetch failed."));
        }
      }
    });
  });
}

export async function fetchImapInboxMessages({
  host,
  port = 993,
  username,
  password,
  limit = 25,
}) {
  const candidates = inferImapCandidates(host, username);
  if (candidates.length === 0 || !username || !password) {
    throw new Error("SMTP host, username, and password are required to sync built-in IMAP Inbox.");
  }

  let lastError = null;
  for (const candidateHost of candidates) {
    try {
      const messages = await connectAndFetchImapSingleHost({
        imapHost: candidateHost,
        port,
        username,
        password,
        limit,
      });
      return { imapHost: candidateHost, messages };
    } catch (err) {
      lastError = err;
      if (err && typeof err === "object" && err.isAuthError) {
        throw err;
      }
    }
  }
  throw lastError || new Error("Unable to connect to IMAP Inbox.");
}
