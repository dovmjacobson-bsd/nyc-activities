const express = require('express');
const fs = require('fs');
const path = require('path');
const { GoogleGenAI } = require('@google/genai');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT_DIR = __dirname;
const ADMIN_EMAIL = 'dovmjacobson@gmail.com';

const VALID_CATEGORIES = new Set([
  'Museums & History',
  'Art & Crafts',
  'Nightlife & Music',
  'Active & Games',
  'Sightseeing',
  'Restaurants',
]);

const VALID_TICKET_STATUS = new Set(['walk-in', 'recommended', 'required']);

// Load Firebase public config for server-side ID token verification via Identity Toolkit
let firebaseApiKey = '';
try {
  const fbCfg = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'firebase-applet-config.json'), 'utf8')
  );
  firebaseApiKey = fbCfg.apiKey || '';
} catch (err) {
  console.warn('Could not read firebase-applet-config.json:', err.message);
}

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured on the server.');
    err.statusCode = 500;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

// ==========================================
// Helper: Compute upcoming NYC weekend dates
// ==========================================
function getUpcomingWeekendWindow(overrideSaturdayIso) {
  let satDate;
  if (overrideSaturdayIso && /^\d{4}-\d{2}-\d{2}$/.test(overrideSaturdayIso)) {
    const [y, m, d] = overrideSaturdayIso.split('-').map(Number);
    satDate = new Date(Date.UTC(y, m - 1, d, 15, 0, 0));
  } else {
    // Current date in America/New_York
    const nyNowStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const [y, m, d] = nyNowStr.split('-').map(Number);
    const todayUtc = new Date(Date.UTC(y, m - 1, d, 15, 0, 0));
    const dow = todayUtc.getUTCDay(); // 0=Sun..6=Sat
    // On Sunday, target today's weekend (yesterday's Saturday); Mon-Sat target upcoming/current Saturday
    const deltaDays = dow === 0 ? -1 : 6 - dow;
    satDate = new Date(todayUtc.getTime() + deltaDays * 86400000);
  }

  const sunDate = new Date(satDate.getTime() + 86400000);
  const monDate = new Date(satDate.getTime() + 2 * 86400000);

  const fmtIsoDate = (dt) => dt.toISOString().slice(0, 10);
  const fmtReadable = (dt) =>
    dt.toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    });

  const weekendKey = fmtIsoDate(satDate);
  const expiresAt = `${fmtIsoDate(monDate)}T04:59:00.000Z`; // Sunday 11:59 PM EST

  return {
    weekendKey,
    saturdayLabel: fmtReadable(satDate),
    sundayLabel: fmtReadable(sunDate),
    expiresAt,
  };
}

// ==========================================
// Helper: Extract citations & parse JSON
// ==========================================
function extractCitations(interaction) {
  const seen = new Set();
  const sources = [];
  for (const step of interaction?.steps ?? []) {
    if (step.type === 'model_output') {
      for (const block of step.content ?? []) {
        if (block.type === 'text') {
          for (const ann of block.annotations ?? []) {
            if (ann.type === 'url_citation' && ann.url && !seen.has(ann.url)) {
              seen.add(ann.url);
              sources.push({ url: ann.url, title: ann.title || ann.url });
            }
          }
        }
      }
    }
  }
  return sources;
}

function parseJsonArrayFromText(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) cleaned = fenced[1].trim();

  // Direct parse attempt
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.items)) return parsed.items;
    if (parsed && Array.isArray(parsed.drops)) return parsed.drops;
    if (parsed && Array.isArray(parsed.suggestions)) return parsed.suggestions;
  } catch {
    // Try extracting the outermost JSON array substring
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start !== -1 && end > start) {
      try {
        const sliced = JSON.parse(cleaned.slice(start, end + 1));
        if (Array.isArray(sliced)) return sliced;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function sanitizeHttpUrl(url, fallbackQuery) {
  if (typeof url === 'string') {
    const trimmed = url.trim();
    if (/^https?:\/\/.{3,}/i.test(trimmed)) {
      return trimmed.slice(0, 500);
    }
  }
  const encoded = encodeURIComponent(fallbackQuery || 'NYC weekend event');
  return `https://www.google.com/search?q=${encoded}`.slice(0, 500);
}

function clampString(val, fallback, maxLen) {
  const s = typeof val === 'string' && val.trim().length > 0 ? val.trim() : fallback;
  return s.slice(0, maxLen);
}

function sanitizeDropItem(raw, defaults) {
  const name = clampString(raw?.name, '', 140);
  const address = clampString(raw?.address, '', 220);
  if (!name || !address) return null;

  const latNum = Number(
    Array.isArray(raw?.coords) ? raw.coords[0] : raw?.lat
  );
  const lngNum = Number(
    Array.isArray(raw?.coords) ? raw.coords[1] : raw?.lng
  );
  // Enforce Greater NYC coordinate bounds matching firebase-blueprint.json
  const lat = Number.isFinite(latNum) && latNum >= 40.4 && latNum <= 41.1 ? Number(latNum.toFixed(5)) : 40.7484;
  const lng = Number.isFinite(lngNum) && lngNum >= -74.35 && lngNum <= -73.65 ? Number(lngNum.toFixed(5)) : -73.9857;

  const category = VALID_CATEGORIES.has(raw?.category) ? raw.category : 'Sightseeing';
  const ticketStatus = VALID_TICKET_STATUS.has(raw?.ticketStatus) ? raw.ticketStatus : 'walk-in';
  const defaultTicketLabel =
    ticketStatus === 'required'
      ? 'Advance Ticket Required'
      : ticketStatus === 'recommended'
        ? 'Advance Ticket Recommended'
        : 'Walk-In / Open Admission';

  const bookingUrl = sanitizeHttpUrl(raw?.bookingUrl || raw?.url, `${name} ${address}`);
  let sourceUrl = '';
  if (typeof raw?.sourceUrl === 'string' && /^https?:\/\/.{3,}/i.test(raw.sourceUrl.trim())) {
    sourceUrl = raw.sourceUrl.trim().slice(0, 500);
  } else if (defaults.fallbackSourceUrl && /^https?:\/\/.{3,}/i.test(defaults.fallbackSourceUrl)) {
    sourceUrl = defaults.fallbackSourceUrl.slice(0, 500);
  }

  return {
    name,
    category,
    address,
    lat,
    lng,
    hours: clampString(raw?.hours, `${defaults.saturdayLabel} – ${defaults.sundayLabel}`, 180),
    price: clampString(raw?.price, 'See website for pricing', 120),
    ticketStatus,
    ticketLabel: clampString(raw?.ticketLabel, defaultTicketLabel, 80),
    bookingUrl,
    notes: clampString(raw?.notes, 'Curated NYC weekend suggestion.', 600),
    isWeekendDrop: true,
    weekendKey: defaults.weekendKey,
    scheduledFor: clampString(raw?.scheduledFor, defaults.scheduledFor, 40),
    expiresAt: clampString(raw?.expiresAt, defaults.expiresAt, 40),
    sourceUrl,
  };
}

// ==========================================
// Auth Middleware: Verify Firebase Admin Token
// ==========================================
async function requireAdminAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentication required. Sign in as admin first.' });
    }
    const idToken = authHeader.slice('Bearer '.length).trim();
    if (!idToken || idToken.length > 4096) {
      return res.status(401).json({ error: 'Invalid authentication token.' });
    }
    if (!firebaseApiKey) {
      return res.status(500).json({ error: 'Firebase configuration missing on server.' });
    }

    const verifyRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );

    if (!verifyRes.ok) {
      return res.status(401).json({ error: 'Invalid or expired Firebase session. Please sign in again.' });
    }

    const verifyJson = await verifyRes.json();
    const user = verifyJson?.users?.[0];
    if (!user || !user.emailVerified || String(user.email || '').toLowerCase() !== ADMIN_EMAIL) {
      return res.status(403).json({ error: 'Admin access required for Weekend Drop automation.' });
    }

    req.adminUser = {
      uid: user.localId,
      email: user.email,
    };
    next();
  } catch (err) {
    console.error('Admin auth verification error:', err);
    return res.status(500).json({ error: 'Failed to verify authentication.' });
  }
}

app.use(express.json({ limit: '256kb' }));

// ==========================================
// API Routes
// ==========================================
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.post('/api/weekend-drops/generate', requireAdminAuth, async (req, res) => {
  try {
    const ai = getGeminiClient();
    const rawCount = Number(req.body?.count);
    const count = Number.isFinite(rawCount) ? Math.min(6, Math.max(1, Math.round(rawCount))) : 3;
    const preferences =
      typeof req.body?.preferences === 'string' && req.body.preferences.trim()
        ? req.body.preferences.trim().slice(0, 800)
        : 'Unique NYC pop-ups, seasonal markets, art/culture workshops, Saturday night & Sunday activities, and kosher-friendly dining or nearby experiences across Manhattan and Brooklyn.';
    const existingNames = Array.isArray(req.body?.existingNames)
      ? req.body.existingNames
          .filter((n) => typeof n === 'string')
          .slice(0, 80)
          .map((n) => n.slice(0, 120))
      : [];

    const windowInfo = getUpcomingWeekendWindow(req.body?.weekendDate);
    const scheduledFor =
      typeof req.body?.scheduledFor === 'string' && req.body.scheduledFor.length >= 10
        ? req.body.scheduledFor.slice(0, 40)
        : new Date().toISOString();

    const prompt = [
      `Find ${count} real, timely, standout NYC weekend events, pop-ups, limited-time exhibitions, markets, or special experiences happening for the weekend of ${windowInfo.saturdayLabel} to ${windowInfo.sundayLabel}.`,
      `User curation preferences: ${preferences}`,
      existingNames.length > 0
        ? `Do NOT repeat any of these existing places already on the map: ${existingNames.join('; ')}.`
        : '',
      `Use Google Search to verify that each event/spot is genuinely open or happening this specific weekend (${windowInfo.saturdayLabel} – ${windowInfo.sundayLabel}), with real street addresses, accurate Greater NYC latitude/longitude coordinates, real hours, pricing, ticket policies, and official https:// URLs.`,
      `Return ONLY a valid JSON array of ${count} objects (no markdown prose outside the JSON array) where each object has EXACTLY these keys:`,
      `- "name": string (max 140 chars)`,
      `- "category": one of "Museums & History", "Art & Crafts", "Nightlife & Music", "Active & Games", "Sightseeing", "Restaurants"`,
      `- "address": full NYC street address string (max 220 chars)`,
      `- "lat": number (between 40.4 and 41.1)`,
      `- "lng": number (between -74.35 and -73.65)`,
      `- "hours": string with weekend dates & hours (max 180 chars)`,
      `- "price": string (max 120 chars)`,
      `- "ticketStatus": one of "walk-in", "recommended", "required"`,
      `- "ticketLabel": short badge label like "Walk-In / Free Admission" or "Advance Ticket Recommended" (max 80 chars)`,
      `- "bookingUrl": official https:// URL (max 500 chars)`,
      `- "notes": concise 1-2 sentence insider tip (max 500 chars)`,
    ]
      .filter(Boolean)
      .join('\n');

    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      system_instruction:
        'You are a hyper-local NYC Weekend Drop curator. Always verify live events via Google Search and output strictly valid JSON arrays with accurate NYC coordinates and official links.',
      input: prompt,
      tools: [{ type: 'google_search' }],
      store: false,
    });

    const citations = extractCitations(interaction);
    const parsed = parseJsonArrayFromText(interaction.output_text || '');
    if (!parsed || parsed.length === 0) {
      return res.status(502).json({
        error: 'Gemini returned an unexpected format. Please try generating again.',
      });
    }

    const items = parsed
      .slice(0, count)
      .map((item, idx) =>
        sanitizeDropItem(item, {
          weekendKey: windowInfo.weekendKey,
          saturdayLabel: windowInfo.saturdayLabel,
          sundayLabel: windowInfo.sundayLabel,
          scheduledFor,
          expiresAt: windowInfo.expiresAt,
          fallbackSourceUrl: citations[idx]?.url || citations[0]?.url || '',
        })
      )
      .filter(Boolean);

    if (items.length === 0) {
      return res.status(502).json({
        error: 'Could not extract valid NYC locations from Gemini response. Please retry.',
      });
    }

    return res.json({
      weekendKey: windowInfo.weekendKey,
      weekendLabel: `${windowInfo.saturdayLabel} – ${windowInfo.sundayLabel}`,
      items,
      citations,
    });
  } catch (err) {
    console.error('Gemini generate weekend drops error:', err);
    const status = err.statusCode || err.status || 500;
    const message =
      status === 429
        ? 'Gemini API rate limit reached. Please wait a moment and try again.'
        : err.message || 'Failed to generate Weekend Drop suggestions.';
    return res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
  }
});

app.post('/api/weekend-drops/import', requireAdminAuth, async (req, res) => {
  try {
    const rawText = typeof req.body?.rawText === 'string' ? req.body.rawText.trim() : '';
    if (!rawText) {
      return res.status(400).json({ error: 'Please paste suggestions or JSON from your personal Gemini.' });
    }
    if (rawText.length > 25000) {
      return res.status(400).json({ error: 'Input is too long (max 25,000 characters).' });
    }

    const windowInfo = getUpcomingWeekendWindow(req.body?.weekendDate);
    const scheduledFor =
      typeof req.body?.scheduledFor === 'string' && req.body.scheduledFor.length >= 10
        ? req.body.scheduledFor.slice(0, 40)
        : new Date().toISOString();
    const expiresAt =
      typeof req.body?.expiresAt === 'string' && req.body.expiresAt.length >= 10
        ? req.body.expiresAt.slice(0, 40)
        : windowInfo.expiresAt;

    // Fast path: if the user already pasted valid structured JSON with coordinates
    const directParsed = parseJsonArrayFromText(rawText);
    if (
      directParsed &&
      directParsed.length > 0 &&
      directParsed.every(
        (item) =>
          item &&
          typeof item.name === 'string' &&
          typeof item.address === 'string' &&
          (Number.isFinite(Number(item.lat)) ||
            (Array.isArray(item.coords) && item.coords.length === 2))
      )
    ) {
      const items = directParsed
        .slice(0, 10)
        .map((item) =>
          sanitizeDropItem(item, {
            weekendKey: windowInfo.weekendKey,
            saturdayLabel: windowInfo.saturdayLabel,
            sundayLabel: windowInfo.sundayLabel,
            scheduledFor,
            expiresAt,
            fallbackSourceUrl: '',
          })
        )
        .filter(Boolean);

      if (items.length > 0) {
        return res.json({
          weekendKey: windowInfo.weekendKey,
          weekendLabel: `${windowInfo.saturdayLabel} – ${windowInfo.sundayLabel}`,
          items,
          citations: [],
          mode: 'direct-json',
        });
      }
    }

    // Smart path: convert natural-language / markdown output from personal Gemini into map-ready Weekend Drops
    const ai = getGeminiClient();
    const prompt = [
      `Convert the following personal Gemini weekend suggestions into a structured JSON array for our NYC Guide map (target weekend: ${windowInfo.saturdayLabel} to ${windowInfo.sundayLabel}).`,
      `Use Google Search to fill in any missing NYC street addresses, accurate lat/lng coordinates (40.4..41.1, -74.35..-73.65), hours, pricing, ticket policy, and official https:// booking URLs.`,
      `Return ONLY a valid JSON array (max 8 items) with EXACTLY these keys per object:`,
      `name, category (one of "Museums & History", "Art & Crafts", "Nightlife & Music", "Active & Games", "Sightseeing", "Restaurants"), address, lat, lng, hours, price, ticketStatus ("walk-in" | "recommended" | "required"), ticketLabel, bookingUrl, notes.`,
      `---`,
      rawText,
    ].join('\n');

    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      system_instruction:
        'You convert user-pasted NYC activity recommendations into strict, geocoded JSON arrays for a map application. Output ONLY valid JSON.',
      input: prompt,
      tools: [{ type: 'google_search' }],
      store: false,
    });

    const citations = extractCitations(interaction);
    const parsed = parseJsonArrayFromText(interaction.output_text || '');
    if (!parsed || parsed.length === 0) {
      return res.status(422).json({
        error: 'Could not extract NYC places from the pasted text. Try including place names or addresses.',
      });
    }

    const items = parsed
      .slice(0, 8)
      .map((item, idx) =>
        sanitizeDropItem(item, {
          weekendKey: windowInfo.weekendKey,
          saturdayLabel: windowInfo.saturdayLabel,
          sundayLabel: windowInfo.sundayLabel,
          scheduledFor,
          expiresAt,
          fallbackSourceUrl: citations[idx]?.url || citations[0]?.url || '',
        })
      )
      .filter(Boolean);

    return res.json({
      weekendKey: windowInfo.weekendKey,
      weekendLabel: `${windowInfo.saturdayLabel} – ${windowInfo.sundayLabel}`,
      items,
      citations,
      mode: 'gemini-enriched',
    });
  } catch (err) {
    console.error('Import weekend drops error:', err);
    const status = err.statusCode || err.status || 500;
    return res
      .status(status >= 400 && status < 600 ? status : 500)
      .json({ error: err.message || 'Failed to parse and import suggestions.' });
  }
});

// ==========================================
// Static File Serving (Hardened Blocklist)
// ==========================================
const BLOCKED_FILES = new Set([
  '/server.js',
  '/package.json',
  '/package-lock.json',
  '/bun.lock',
  '/firebase-blueprint.json',
  '/firestore.rules',
  '/firestore.rules.test.ts',
  '/security_spec.md',
  '/eslint.config.mjs',
  '/metadata.json',
  '/.env',
  '/.env.example',
]);

app.use((req, res, next) => {
  if (
    BLOCKED_FILES.has(req.path) ||
    req.path.startsWith('/node_modules') ||
    req.path.startsWith('/.gmp_cache')
  ) {
    return res.status(404).end();
  }
  next();
});

app.use(express.static(ROOT_DIR, { dotfiles: 'ignore' }));

app.get('*', (req, res) => {
  if (/\.(csv|json|js|css|map|png|jpg|jpeg|svg|ico)$/i.test(req.path)) {
    return res.status(404).end();
  }
  res.sendFile(path.join(ROOT_DIR, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`NYC Guide server running at http://${HOST}:${PORT}`);
});
