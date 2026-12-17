export const DEFAULT_SETTINGS = {
  contactEmail: "connect@equation14.com",
  webhookEndpoint: "",
  enableHoneypot: true,
  rateLimitSeconds: 10,
  maintenanceBanner: false,
  maintenanceMessage: "",
};

export const DEFAULT_SITE_CONTENT = {
  hero: {
    headlineLines: ["Developing People", "Enabling Growth"],
    supportingCopy:
      "With a vision to serve organisations across India and globally, we deliver comprehensive corporate training, skill development, and curated corporate event solutions.",
    primaryCtaLabel: "Explore Corporate Training",
    secondaryCtaLabel: "Explore Corporate Canvas",
  },
  about: {
    eyebrow: "Who We Are",
    title: "Building Capabilities Creating Possibilities",
    statementParagraphs: [
      "We are a corporate learning and development company focused on transforming professional capabilities and strengthening organisational performance.",
      "We work with organisations to bridge skill gaps, develop talent and build effective leadership through customised, industry-driven training solutions. By combining practical learning with evolving business needs, we help create competent workforces and high-performing organisations",
    ],
    visionTitle: "Where learning, strategy, and execution operate as one",
    visionBody:
      "To stand as a trusted partner for organizations seeking measurable workforce growth, structured strategic clarity, and disciplined execution of bold business ideas.",
    missionTitle: "Empower Evolve Execute",
    missionBody:
      "To equip leaders, professionals, and organizations with practical capability programs and structured strategy canvases that turn concepts into sustained operational impact.",
  },
  contact: {
    email: "connect@equation14.com",
    phone: "+91 89598 17421",
    address: "EQ 14, Scheme No. 140, Indore",
  },
};

function makeKeywordEntry(keyword) {
  return {
    keyword,
    status: "active",
    source: "manual",
    impressions: 0,
    clicks: 0,
    position: null,
    ctr: 0,
    updatedAt: "2026-12-16T00:00:00.000Z",
  };
}

export const DEFAULT_LLMS_TXT = `# EQ14

> EMPOWER. EVOLVE. EXECUTE. — EQ14 is a corporate learning and development organisation focused on transforming professional capabilities and strengthening organisational performance through customised corporate training, curated corporate event experiences, and structured business strategy canvases.

We work with organisations across India and international markets to bridge skill gaps, develop talent, build effective leadership, and conceptualise high-impact corporate gatherings and execution roadmaps.

- Website: https://equation14.com/
- Descriptor: Corporate Growth | Learning | Innovation | Execution
- Secondary Tagline: FROM IDEAS TO IMPACT.
- Office: EQ 14, Scheme No. 140, Indore, India
- Contact Email: connect@equation14.com
- Phone: +91 89598 17421

## Live Pages & Divisions

- [Home](https://equation14.com/): Overview of EQ14, About section (\`/#about\` — vision and mission), Corporate Training & Corporate Canvas divisions (\`/#divisions\`), FAQ (\`/#faq\`), and engagement pathways.
- [Corporate Training](https://equation14.com/corporate-training/): 12 specialized corporate training programs — Leadership Development, Management Development, Communication Skills, Soft Skills, Technical Training, Sales Excellence, Team Collaboration, Workplace Productivity, Employee Development, AI and Digital Skills, Corporate Behavioral Training, and Industry Readiness Programs; two specialized practice tracks (\`#practice-tracks\`: CXO ETHOS with 9 executive focus areas and Corporate & Workforce Development with 12 workforce focus areas); and the 6-stage \`EQ14 Idea to Execute\` pipeline (\`#idea-to-execute\`: Ideate, Validate, Design, Develop, Execute, and Measure).
- [Corporate Canvas](https://equation14.com/corporate-canvas/): Curated corporate events and experiences (\`#events-portfolio\`) across 5 verticals — Corporate Conferences & Business Gatherings, Corporate Planning & Leadership Retreats, Destination Retreats & Experiences, Employee Engagement & Team Experiences, and Brand & Business Experiences; a 9-phase End-to-End Event Management lifecycle (from Event Conceptualisation & Creative Planning through On-Ground Event Execution and Post-Event Closure); 12 structured business strategy canvases (\`#canvas-explorer\`: Business Model Canvas, Value Proposition Canvas, Startup Canvas, Innovation Canvas, Product Strategy Canvas, Marketing Canvas, Customer Experience Canvas, Leadership Canvas, Employee Development Canvas, AI Transformation Canvas, Project Execution Canvas, and Event Planning Canvas) with a cross-link to \`/corporate-training/#idea-to-execute\`; and the 5-stage \`Assess, Design, Deliver, Evaluate, and Improve\` engagement methodology (\`#delivery-methodology\`).
- [Contact & Inquiries](https://equation14.com/contact/): Corporate training inquiry desk (\`?intent=industry\` or \`?division=training\`), Corporate Canvas event and strategy inquiries (\`?intent=event&division=events\` or \`?division=canvas\`), resource person / expert network applications (\`?intent=resource\`), and direct contact messages.

## Governance & Machine-Readable Endpoints

- [Privacy Policy](https://equation14.com/privacy/): Privacy governance, operational telemetry disclosure, and DPDP Act compliance policy for EQ14 digital properties.
- [Cookie & Tracking Notice](https://equation14.com/cookies/): Browser storage, session identifier, and diagnostic telemetry disclosure.
- [Sitemap](https://equation14.com/sitemap.xml): XML index of all active public routes.
- [Robots](https://equation14.com/robots.txt): Crawler directives including AI search crawlers (\`OAI-SearchBot\`, \`GPTBot\`, \`ChatGPT-User\`, \`PerplexityBot\`, \`ClaudeBot\`, \`Claude-SearchBot\`, \`Claude-User\`, \`Claude-Web\`, \`anthropic-ai\`, \`Google-Extended\`, \`Applebot-Extended\`, \`cohere-ai\`).`;

export const DEFAULT_SEO_CONFIG = {
  pages: [
    {
      path: "/",
      label: "Home",
      title: "EQ14 | Empower. Evolve. Execute.",
      description:
        "We are a corporate learning and development company focused on transforming professional capabilities and strengthening organisational performance. We work with organisations to bridge skill gaps, develop talent and build effective leadership through customised, industry-driven training solutions. By combining practical learning with evolving business needs, we help create competent workforces and high-performing organisations.",
      ogTitle: "EQ14 | Empower. Evolve. Execute.",
      ogDescription:
        "Corporate learning and development, leadership cohorts, AI skills, curated corporate events, and strategic business canvases across India and globally.",
      ogImage: "/images/canvas-events-hero.jpg",
      indexable: true,
      follow: true,
      priority: 1.0,
      changeFrequency: "weekly",
      keywords: [
        makeKeywordEntry("Corporate Training Company"),
        makeKeywordEntry("Business Consulting Services"),
        makeKeywordEntry("Corporate Leadership Development"),
        makeKeywordEntry("Business Innovation Programs"),
        makeKeywordEntry("Corporate Canvas"),
        makeKeywordEntry("AI Transformation Consulting"),
        makeKeywordEntry("Organizational Development"),
        makeKeywordEntry("EQ14"),
      ],
    },
    {
      path: "/corporate-training/",
      label: "Corporate Training",
      title: "EQ14 Corporate Training",
      description:
        "Develop People. Build Potential. Drive Performance. Transform workplace capabilities through EQ14 Corporate Training—12 specialized programs, CXO ETHOS and Workforce Development tracks, and the Idea to Execute pipeline.",
      ogTitle: "EQ14 Corporate Training | EQ14",
      ogDescription:
        "12 specialized corporate training programs, CXO ETHOS executive track, Workforce Development track, and Idea to Execute pipeline.",
      ogImage: "/images/training-workshop.webp",
      indexable: true,
      follow: true,
      priority: 1.0,
      changeFrequency: "monthly",
      keywords: [
        makeKeywordEntry("EQ14 Corporate Training"),
        makeKeywordEntry("Corporate Leadership Development"),
        makeKeywordEntry("CXO ETHOS"),
        makeKeywordEntry("Corporate & Workforce Development"),
        makeKeywordEntry("AI and Digital Skills Training"),
        makeKeywordEntry("Idea to Execute"),
      ],
    },
    {
      path: "/corporate-canvas/",
      label: "Corporate Canvas",
      title: "EQ14 Corporate Canvas",
      description:
        "Conceptualising Experiences. Creating Connections. Delivering Impact. Corporate conferences, leadership and destination retreats, brand experiences, 9-phase event management, and 12 structured business strategy canvases.",
      ogTitle: "EQ14 Corporate Canvas | EQ14",
      ogDescription:
        "Corporate conferences, leadership & destination retreats, 9-phase event management, and 12 strategic business canvases.",
      ogImage: "/images/canvas-events-hero.jpg",
      indexable: true,
      follow: true,
      priority: 1.0,
      changeFrequency: "monthly",
      keywords: [
        makeKeywordEntry("EQ14 Corporate Canvas"),
        makeKeywordEntry("Corporate Conferences and Summits"),
        makeKeywordEntry("Leadership Retreats"),
        makeKeywordEntry("Destination Retreats"),
        makeKeywordEntry("Business Model Canvas"),
        makeKeywordEntry("AI Transformation Canvas"),
      ],
    },
    {
      path: "/contact/",
      label: "Contact & Inquiries",
      title: "Contact EQ14",
      description:
        "Connect with EQ14 Corporate Training or EQ14 Corporate Canvas for workforce programs, corporate events, leadership retreats, strategic workshops, or resource person applications.",
      ogTitle: "Contact EQ14 | EQ14",
      ogDescription:
        "Submit corporate training inquiries, Corporate Canvas event briefs, or facilitator applications to EQ14.",
      ogImage: "/images/canvas-events-hero.jpg",
      indexable: true,
      follow: true,
      priority: 0.8,
      changeFrequency: "monthly",
      keywords: [
        makeKeywordEntry("Contact EQ14"),
        makeKeywordEntry("Corporate Training Inquiry"),
        makeKeywordEntry("Corporate Event Planning Inquiry"),
        makeKeywordEntry("Resource Person Network India"),
      ],
    },
    {
      path: "/privacy/",
      label: "Privacy Policy",
      title: "Privacy Policy",
      description:
        "EQ14 Privacy Policy governing operational logs, inquiry records, database security, and Digital Personal Data Protection (DPDP) Act compliance.",
      ogTitle: "Privacy Policy | EQ14",
      ogDescription:
        "Privacy governance, operational telemetry disclosure, and DPDP Act compliance policy for EQ14 digital properties.",
      ogImage: "/images/canvas-events-hero.jpg",
      indexable: true,
      follow: true,
      priority: 0.3,
      changeFrequency: "monthly",
      keywords: [
        makeKeywordEntry("EQ14 Privacy Policy"),
        makeKeywordEntry("DPDP Act Compliance"),
      ],
    },
    {
      path: "/cookies/",
      label: "Cookie & Tracking Notice",
      title: "Cookie & Tracking Notice",
      description:
        "How EQ14 uses browser storage, session identifiers, and diagnostic telemetry across equation14.com.",
      ogTitle: "Cookie & Tracking Notice | EQ14",
      ogDescription:
        "Browser storage, session identifier, and diagnostic telemetry disclosure for equation14.com.",
      ogImage: "/images/canvas-events-hero.jpg",
      indexable: true,
      follow: true,
      priority: 0.3,
      changeFrequency: "monthly",
      keywords: [
        makeKeywordEntry("EQ14 Cookie Notice"),
        makeKeywordEntry("Session Telemetry Policy"),
      ],
    },
  ],
  aeo: {
    organization: {
      name: "EQ14",
      legalName: "EQ14",
      slogan: "EMPOWER. EVOLVE. EXECUTE.",
      description:
        "We are a corporate learning and development company focused on transforming professional capabilities and strengthening organisational performance.",
      email: "connect@equation14.com",
      phone: "+91 89598 17421",
      streetAddress: "EQ 14, Scheme No. 140",
      addressLocality: "Indore",
      addressCountry: "IN",
      areaServed: "India & International",
    },
    faqs: {
      home: {
        eyebrow: "Frequently asked questions",
        heading: "Clarity on how EQ14 works",
        subheading:
          "Concise answers on EQ14's structure, service divisions, geographic reach, and engagement pathways.",
        path: "/",
        items: [
          {
            question: "What does EQ14 do and what are its two divisions?",
            answer:
              "EQ14 is a corporate learning and development organisation focused on strengthening professional capabilities and organisational performance through two divisions: EQ14 Corporate Training for workforce learning, leadership cohorts, communication, and AI skills; and EQ14 Corporate Canvas for corporate conferences, leadership and destination retreats, brand experiences, and structured business canvases.",
          },
          {
            question: "Where is EQ14 located and which markets does it serve?",
            answer:
              "EQ14 is based at EQ 14, Scheme No. 140, Indore, India, and operates with a mandate to serve organisations across India and international markets. Both Corporate Training engagements and Corporate Canvas conferences, retreats, and experiences are structured for domestic and global delivery.",
          },
          {
            question: "How can organisations or experts connect with EQ14?",
            answer:
              "Organisations can share training or event requirements through the EQ14 contact desk at /contact/, while domain specialists can apply to join the expert network as a Resource Person. Direct inquiries are also handled via connect@equation14.com and +91 89598 17421.",
          },
        ],
      },
      training: {
        eyebrow: "Training questions",
        heading: "Questions about EQ14 Corporate Training",
        subheading:
          "Key details on our twelve training domains, specialized practice tracks, and Idea to Execute pipeline.",
        path: "/corporate-training/",
        items: [
          {
            question: "Which capability domains does EQ14 Corporate Training cover?",
            answer:
              "EQ14 Corporate Training covers twelve specialized corporate training programs: Leadership Development, Management Development, Communication Skills, Soft Skills, Technical Training, Sales Excellence, Team Collaboration, Workplace Productivity, Employee Development, AI and Digital Skills, Corporate Behavioral Training, and Industry Readiness Programs.",
          },
          {
            question: "What are the two practice tracks in EQ14 Corporate Training?",
            answer:
              "The division is organized into two specialized practice tracks: CXO ETHOS for executive and C-suite development across nine focus areas including strategic leadership, coaching, governance, and AI transformation; and Corporate & Workforce Development for employee teams across twelve focus areas spanning communication, soft skills, sales, productivity, and digital literacy.",
          },
          {
            question: "How does the EQ14 Idea to Execute pipeline work?",
            answer:
              "EQ14 Idea to Execute is a six-stage framework moving concepts from Ideate and Validate through Design, Develop, Execute, and Measure. Each stage pairs structured activities with canvas tools such as the Innovation Canvas, Value Proposition Canvas, Business Model Canvas, Customer Experience Canvas, AI Transformation Canvas, and Project Execution Canvas.",
          },
          {
            question: "How can an organisation request a customised training cohort?",
            answer:
              "Organisations can share team objectives, context, and timelines through the Corporate Training inquiry desk (/contact/?division=training) or scope an inquiry directly to CXO ETHOS or Corporate & Workforce Development. EQ14 reviews the requirements and proposes a tailored program design with timeline and pricing.",
          },
        ],
      },
      canvas: {
        eyebrow: "Corporate Canvas questions",
        heading: "Questions about EQ14 Corporate Canvas",
        subheading:
          "How EQ14 plans end-to-end corporate events, destination retreats, strategic canvases, and delivery stages.",
        path: "/corporate-canvas/",
        items: [
          {
            question: "What types of corporate events does EQ14 Corporate Canvas deliver?",
            answer:
              "EQ14 Corporate Canvas delivers five event and experience verticals across India and international markets: Corporate Conferences & Business Gatherings, Corporate Planning & Leadership Retreats, Destination Retreats & Experiences, Employee Engagement & Team Experiences, and Brand & Business Experiences including product launches and activations.",
          },
          {
            question: "What is included in EQ14's End-to-End Event Management?",
            answer:
              "The nine-phase event lifecycle covers event conceptualisation and creative planning, destination and venue selection, design, production and branding, travel, logistics and hospitality management, accommodation and guest management, speaker and facilitator coordination, technical and audio-visual management, on-ground execution, and post-event closure.",
          },
          {
            question: "What are the twelve frameworks in the Strategic Corporate Canvas Explorer?",
            answer:
              "The explorer organizes twelve structured canvases across four categories: Foundation (Business Model, Value Proposition, Startup), Growth & Market (Innovation, Product Strategy, Marketing, Customer Experience), Organization & AI (Leadership, Employee Development, AI Transformation), and Execution (Project Execution, Event Planning).",
          },
          {
            question: "What methodology guides EQ14 Corporate Canvas engagements?",
            answer:
              "Corporate Canvas engagements follow a five-stage delivery cycle—Assess, Design, Deliver, Evaluate, and Improve—moving from stakeholder interviews and skill-gap or context diagnostics to custom program blueprinting, facilitated delivery, cohort or engagement evaluation, and continuous improvement.",
          },
        ],
      },
    },
  },
  geo: {
    llmsTxt: DEFAULT_LLMS_TXT,
    aiCrawlers: [
      { userAgent: "OAI-SearchBot", allow: true },
      { userAgent: "GPTBot", allow: true },
      { userAgent: "ChatGPT-User", allow: true },
      { userAgent: "PerplexityBot", allow: true },
      { userAgent: "ClaudeBot", allow: true },
      { userAgent: "Claude-SearchBot", allow: true },
      { userAgent: "Claude-User", allow: true },
      { userAgent: "Claude-Web", allow: true },
      { userAgent: "anthropic-ai", allow: true },
      { userAgent: "Google-Extended", allow: true },
      { userAgent: "Applebot-Extended", allow: true },
      { userAgent: "cohere-ai", allow: true },
    ],
    rebuildWebhookUrl: "",
  },
  gscConfig: {
    connected: false,
    siteUrl: "https://equation14.com/",
    lastSyncedAt: "",
  },
};
