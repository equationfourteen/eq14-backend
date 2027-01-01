/**
 * Generates personalized outreach subject + message body drafts for structured
 * Excel / CSV contact rows. Uses Gemini or OpenAI when API keys are configured
 * on the backend, and falls back deterministically to EQ14's context-aware
 * personalization engine so drafting works reliably offline too.
 */

function cleanStr(val, maxLen = 220) {
  return String(val ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function summarizeRowContext(contact) {
  const parts = [];
  if (contact.role) parts.push(cleanStr(contact.role, 80));
  if (contact.company) parts.push(cleanStr(contact.company, 90));
  if (contact.industry) parts.push(cleanStr(contact.industry, 70));
  if (contact.city) parts.push(cleanStr(contact.city, 60));
  if (contact.notes) parts.push(cleanStr(contact.notes, 140));
  if (parts.length === 0 && contact.extraFields && typeof contact.extraFields === "object") {
    for (const [k, v] of Object.entries(contact.extraFields)) {
      const cv = cleanStr(v, 80);
      if (cv) parts.push(`${cleanStr(k, 32)}: ${cv}`);
      if (parts.length >= 3) break;
    }
  }
  return parts.join(" · ").slice(0, 260);
}

function firstNameFromFullName(fullName, email) {
  const clean = cleanStr(fullName, 80);
  if (clean) {
    const cleaned = clean.replace(/^(mr|mrs|ms|dr|shri|smt|prof)\.?\s+/i, "");
    const first = cleaned.split(/\s+/)[0];
    if (first) return first;
  }
  const local = String(email || "").split("@")[0] || "";
  const token = local.split(/[._-]+/).find((t) => /^[a-z]{2,18}$/i.test(t));
  if (token) return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
  return "";
}

function draftFallbackForContact(contact, campaignGoal, tone) {
  const firstName = firstNameFromFullName(contact.name, contact.email);
  const greeting = firstName ? `Dear ${firstName},` : "Hello,";
  const company = cleanStr(contact.company, 100);
  const role = cleanStr(contact.role, 80);
  const industry = cleanStr(contact.industry, 80);
  const city = cleanStr(contact.city, 60);
  const notes = cleanStr(contact.notes, 240);
  const goal = cleanStr(
    campaignGoal ||
      "EQ14 customised corporate training, leadership workshops, and curated corporate retreats",
    300
  );

  let subject = company
    ? `Collaboration for ${company} — EQ14`
    : "Connecting from EQ14 — Corporate Capability & Leadership";

  if (/canvas|retreat|event|offsite/i.test(goal + " " + notes)) {
    subject = company
      ? `Curated Leadership Offsite & Corporate Canvas for ${company}`
      : "Curated Executive Offsites & Corporate Events — EQ14 Canvas";
  } else if (/ai|digital|tech|skill|training|leadership|workshop/i.test(goal + " " + notes)) {
    subject = company
      ? `Capability & Leadership Programs for ${company} — EQ14`
      : "Customised Corporate L&D & Leadership Programs — EQ14";
  }

  const orgMention = company
    ? `${company}${city ? ` (${city})` : ""}`
    : city
      ? `your team in ${city}`
      : "your organisation";

  const roleClause = role
    ? `Given your role as ${role}${company ? ` at ${company}` : ""}, `
    : industry
      ? `Working in the ${industry} space, `
      : "";

  const noteParagraph = notes
    ? `We noted your focus around "${notes}" and tailored this outreach around how we can add immediate practical value.`
    : `We partner with organisations like ${orgMention} on ${goal}.`;

  let body;
  if (tone === "concise") {
    body = `${greeting}

${roleClause}we would love to explore how EQ14 can support ${orgMention} with ${goal}.

${notes ? `Context noted: ${notes}\n\n` : ""}Would you be open to a quick 15-minute call this week?

Warm regards,
Team EQ14
connect@equation14.com | www.equation14.com`;
  } else if (tone === "warm") {
    body = `${greeting}

Hope you and your team${company ? ` at ${company}` : ""} are having a productive week.

${noteParagraph} At EQ14, we design practical, outcome-driven corporate workshops, leadership interventions, and curated Corporate Canvas experiences for modern teams.

Happy to share a brief capability deck or schedule a 15-minute introductory conversation whenever convenient for you.

Warm regards,
Team EQ14
connect@equation14.com | www.equation14.com`;
  } else {
    body = `${greeting}

${roleClause}${noteParagraph}

At EQ14, our team designs industry-aligned corporate training, leadership development, and Corporate Canvas programs tailored to ${orgMention}.

If this aligns with your upcoming priorities, please reply to this email and we would be glad to share a customised outline or set up a brief discussion.

Best regards,
Team EQ14
connect@equation14.com | www.equation14.com`;
  }

  return {
    subject: subject.slice(0, 200),
    body,
    contextSummary: summarizeRowContext(contact),
    aiEngine: "eq14-context-ai",
  };
}

async function tryGeminiBatch(contacts, campaignGoal, tone) {
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) return null;

  const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash").trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payloadRows = contacts.map((c, idx) => ({
    index: idx,
    email: c.email,
    name: c.name || "",
    company: c.company || "",
    role: c.role || "",
    industry: c.industry || "",
    city: c.city || "",
    notes: c.notes || "",
    extra: c.extraFields || {},
  }));

  const prompt = [
    "You are an executive outreach writer for EQ14 (corporate training, leadership workshops, and Corporate Canvas events in India).",
    `Campaign goal: ${campaignGoal || "Introduce EQ14 corporate training & leadership solutions"}`,
    `Tone: ${tone || "professional"}`,
    "For each contact JSON below, generate a personalized email subject (<=160 chars) and clean plain-text email body tailored to their name, company, role, location, and notes. End with Team EQ14 signature.",
    "Return strictly a JSON array of objects: [{\"index\": number, \"subject\": string, \"body\": string}].",
    JSON.stringify(payloadRows),
  ].join("\n\n");

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.5 },
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) return null;

  const parsed = JSON.parse(rawText);
  if (!Array.isArray(parsed)) return null;
  const byIdx = new Map();
  for (const item of parsed) {
    if (typeof item?.index === "number" && item.subject && item.body) {
      byIdx.set(item.index, {
        subject: String(item.subject).trim().slice(0, 200),
        body: String(item.body).trim(),
      });
    }
  }
  return byIdx;
}

async function tryOpenAiBatch(contacts, campaignGoal, tone) {
  const apiKey = (process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return null;

  const model = (process.env.OPENAI_MODEL || "gpt-4o-mini").trim();
  const payloadRows = contacts.map((c, idx) => ({
    index: idx,
    email: c.email,
    name: c.name || "",
    company: c.company || "",
    role: c.role || "",
    industry: c.industry || "",
    city: c.city || "",
    notes: c.notes || "",
    extra: c.extraFields || {},
  }));

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      temperature: 0.5,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "You write concise, personalized B2B outreach emails for EQ14 (corporate training & Corporate Canvas events). Reply ONLY with JSON object { drafts: [{ index, subject, body }] }.",
        },
        {
          role: "user",
          content: `Campaign Goal: ${
            campaignGoal || "Corporate training & leadership workshops"
          }\nTone: ${tone || "professional"}\nContacts:\n${JSON.stringify(payloadRows)}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  const content = json?.choices?.[0]?.message?.content;
  if (!content) return null;
  const parsed = JSON.parse(content);
  const list = Array.isArray(parsed?.drafts) ? parsed.drafts : [];
  const byIdx = new Map();
  for (const item of list) {
    if (typeof item?.index === "number" && item.subject && item.body) {
      byIdx.set(item.index, {
        subject: String(item.subject).trim().slice(0, 200),
        body: String(item.body).trim(),
      });
    }
  }
  return byIdx;
}

export async function generatePersonalizedDrafts(
  contacts,
  { campaignGoal = "", tone = "professional" } = {}
) {
  const results = [];
  const batchSize = 15;
  const hasGemini = Boolean((process.env.GEMINI_API_KEY || "").trim());
  const hasOpenAi = Boolean((process.env.OPENAI_API_KEY || "").trim());

  for (let i = 0; i < contacts.length; i += batchSize) {
    const chunk = contacts.slice(i, i + batchSize);
    let llmMap = null;
    let usedEngine = "eq14-context-ai";

    if (hasGemini) {
      try {
        llmMap = await tryGeminiBatch(chunk, campaignGoal, tone);
        if (llmMap && llmMap.size > 0) usedEngine = "gemini";
      } catch {
        llmMap = null;
      }
    } else if (hasOpenAi) {
      try {
        llmMap = await tryOpenAiBatch(chunk, campaignGoal, tone);
        if (llmMap && llmMap.size > 0) usedEngine = "openai";
      } catch {
        llmMap = null;
      }
    }

    chunk.forEach((contact, localIdx) => {
      const fallback = draftFallbackForContact(contact, campaignGoal, tone);
      const aiItem = llmMap?.get(localIdx);
      results.push({
        recipientEmail: contact.email,
        recipientName: cleanStr(contact.name, 100),
        company: cleanStr(contact.company, 120),
        contextSummary: fallback.contextSummary,
        subject: aiItem?.subject || fallback.subject,
        body: aiItem?.body || fallback.body,
        aiEngine: aiItem ? usedEngine : fallback.aiEngine,
      });
    });
  }

  return results;
}
