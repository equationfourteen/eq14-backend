export function extractClientIp(req) {
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) {
    return normalizeIp(cfIp);
  }

  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    const first = forwarded.split(",")[0];
    if (first && first.trim()) return normalizeIp(first);
  }

  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return normalizeIp(realIp);
  }

  return normalizeIp(req.ip || req.socket?.remoteAddress || "unknown");
}

function normalizeIp(raw) {
  const cleaned = String(raw || "").trim();
  if (!cleaned) return "unknown";
  if (cleaned.startsWith("::ffff:")) return cleaned.slice(7);
  if (cleaned === "::1") return "127.0.0.1";
  return cleaned.slice(0, 64);
}

export function extractGeo(req) {
  let country = "";
  let city = "";

  const nfGeo = req.headers["x-nf-client-geo"];
  if (typeof nfGeo === "string" && nfGeo.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(nfGeo);
      if (parsed?.country?.name) country = String(parsed.country.name);
      else if (parsed?.country?.code) country = String(parsed.country.code);
      if (parsed?.city) city = String(parsed.city);
    } catch {
      // Ignore malformed proxy geo JSON
    }
  }

  if (!country) {
    const cHeader =
      req.headers["cf-ipcountry"] ||
      req.headers["x-vercel-ip-country"] ||
      req.headers["x-nf-country"];
    if (typeof cHeader === "string" && cHeader.trim() && cHeader !== "XX") {
      country = cHeader.trim();
    }
  }

  if (!city) {
    const cityHeader = req.headers["cf-ipcity"] || req.headers["x-vercel-ip-city"];
    if (typeof cityHeader === "string" && cityHeader.trim()) {
      try {
        city = decodeURIComponent(cityHeader.trim());
      } catch {
        city = cityHeader.trim();
      }
    }
  }

  return {
    country: country.slice(0, 80),
    city: city.slice(0, 100),
  };
}

export function parseUserAgent(rawUa) {
  const ua = String(rawUa || "").trim();
  if (!ua) {
    return { deviceType: "Desktop", browser: "Unknown", os: "Unknown", userAgent: "" };
  }

  let deviceType = "Desktop";
  if (/bot|crawl|spider|slurp|lighthouse|headless/i.test(ua)) {
    deviceType = "Bot";
  } else if (/ipad|tablet|playbook|silk|(android(?!.*mobi))/i.test(ua)) {
    deviceType = "Tablet";
  } else if (/mobi|iphone|ipod|android|blackberry|iemobile|opera mini/i.test(ua)) {
    deviceType = "Mobile";
  }

  let browser = "Other";
  if (/edg\//i.test(ua)) browser = "Edge";
  else if (/opr\/|opera/i.test(ua)) browser = "Opera";
  else if (/chrome|crios/i.test(ua) && !/edg/i.test(ua)) browser = "Chrome";
  else if (/firefox|fxios/i.test(ua)) browser = "Firefox";
  else if (/safari/i.test(ua) && !/chrome|crios|android/i.test(ua)) browser = "Safari";

  let os = "Other";
  if (/windows nt/i.test(ua)) os = "Windows";
  else if (/iphone|ipad|ipod/i.test(ua)) os = "iOS";
  else if (/mac os x|macintosh/i.test(ua)) os = "macOS";
  else if (/android/i.test(ua)) os = "Android";
  else if (/linux/i.test(ua)) os = "Linux";

  return {
    deviceType,
    browser,
    os,
    userAgent: ua.slice(0, 500),
  };
}
