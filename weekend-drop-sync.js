import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  limit,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js';

const ADMIN_EMAIL = 'dovmjacobson@gmail.com';
const CONFIG_DOC_ID = 'weekend_drop';

const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
});

const DEFAULT_CONFIG = {
  enabled: true,
  scheduleDay: 'Thursday',
  scheduleTime: '18:00',
  count: 3,
  autoPublish: true,
  preferences:
    'Curate standout NYC weekend pop-ups, seasonal markets, art/culture workshops, Saturday night & Sunday activities, and kosher-friendly dining or nearby experiences across Manhattan and Brooklyn.',
  lastRunWeekendKey: '',
  lastRunAt: '',
};

const WEEKDAY_INDEX = {
  Sunday: 0,
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
};

let auth = null;
let db = null;
let googleProvider = null;

let currentUser = null;
let isAdminUser = false;
let syncedDrops = [];
let automationConfig = { ...DEFAULT_CONFIG };
let configDocExists = false;
let dropsUnsubscribe = null;
let configUnsubscribe = null;
let isAutoRunning = false;
let activeTab = 'schedule';

// ==========================================
// Security & Sanitizers (Matches firebase-blueprint.json)
// ==========================================
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeHttpUrl(url) {
  if (typeof url === 'string' && /^https?:\/\/.{3,}/i.test(url.trim())) {
    return url.trim().slice(0, 500);
  }
  return 'https://www.google.com/maps';
}

function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid ?? null,
      email: auth?.currentUser?.email ?? null,
      emailVerified: auth?.currentUser?.emailVerified ?? null,
      isAnonymous: auth?.currentUser?.isAnonymous ?? null,
      tenantId: auth?.currentUser?.tenantId ?? null,
      providerInfo:
        auth?.currentUser?.providerData?.map((p) => ({
          providerId: p.providerId,
          email: p.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      showToast('Unable to reach cloud sync database. Check your connection.', 'error');
    }
  }
}

// ==========================================
// NYC Timezone & Schedule Helpers
// ==========================================
function getNewYorkNowParts() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return {
    weekday: map.weekday,
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
  };
}

function getUpcomingWeekendKey() {
  const ny = getNewYorkNowParts();
  const todayUtc = new Date(Date.UTC(ny.year, ny.month - 1, ny.day, 15, 0, 0));
  const dow = todayUtc.getUTCDay();
  const deltaDays = dow === 0 ? -1 : 6 - dow;
  const sat = new Date(todayUtc.getTime() + deltaDays * 86400000);
  return sat.toISOString().slice(0, 10);
}

function isScheduledWindowDue(cfg) {
  if (!cfg || !cfg.enabled) return false;
  const targetWeekend = getUpcomingWeekendKey();
  if (cfg.lastRunWeekendKey === targetWeekend) return false;

  const ny = getNewYorkNowParts();
  const todayIdx = WEEKDAY_INDEX[ny.weekday] ?? 0;
  const targetIdx = WEEKDAY_INDEX[cfg.scheduleDay] ?? 4; // Thursday default
  const [schedHour, schedMin] = String(cfg.scheduleTime || '18:00')
    .split(':')
    .map(Number);

  // Convert week to Mon(0)..Sun(6) so Sunday belongs to the weekend at end of week
  const weekPos = (d) => (d === 0 ? 6 : d - 1);
  const currentPos = weekPos(todayIdx);
  const targetPos = weekPos(targetIdx);

  if (currentPos > targetPos) return true;
  if (currentPos === targetPos) {
    return ny.hour > schedHour || (ny.hour === schedHour && ny.minute >= schedMin);
  }
  return false;
}

function generateDocId(prefix) {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

// ==========================================
// Client-Side Payload Builder (Blueprint-Synced)
// ==========================================
function buildWeekendDropDoc(item, source, visibility, uid) {
  const validCategories = [
    'Museums & History',
    'Art & Crafts',
    'Nightlife & Music',
    'Active & Games',
    'Sightseeing',
    'Restaurants',
  ];
  const validTicket = ['walk-in', 'recommended', 'required'];

  const lat = Number(item.lat);
  const lng = Number(item.lng);
  const safeLat = Number.isFinite(lat) && lat >= 40.4 && lat <= 41.1 ? lat : 40.7484;
  const safeLng = Number.isFinite(lng) && lng >= -74.35 && lng <= -73.65 ? lng : -73.9857;

  const weekendKey =
    typeof item.weekendKey === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(item.weekendKey)
      ? item.weekendKey
      : getUpcomingWeekendKey();

  const sourceUrl =
    typeof item.sourceUrl === 'string' && /^https?:\/\/.+/.test(item.sourceUrl.trim())
      ? item.sourceUrl.trim().slice(0, 500)
      : '';

  return {
    name: String(item.name || 'NYC Weekend Spot').trim().slice(0, 140),
    category: validCategories.includes(item.category) ? item.category : 'Sightseeing',
    address: String(item.address || 'New York, NY').trim().slice(0, 220),
    lat: safeLat,
    lng: safeLng,
    hours: String(item.hours || 'Weekend Hours').trim().slice(0, 180),
    price: String(item.price || 'See website').trim().slice(0, 120),
    ticketStatus: validTicket.includes(item.ticketStatus) ? item.ticketStatus : 'walk-in',
    ticketLabel: String(item.ticketLabel || 'Walk-In').trim().slice(0, 80),
    bookingUrl: safeHttpUrl(item.bookingUrl),
    notes: String(item.notes || 'Curated NYC weekend suggestion.').trim().slice(0, 600),
    isWeekendDrop: true,
    visibility: visibility === 'draft' ? 'draft' : 'public',
    source: ['gemini-auto', 'personal-gemini', 'manual'].includes(source) ? source : 'gemini-auto',
    weekendKey,
    scheduledFor: String(item.scheduledFor || new Date().toISOString()).slice(0, 40),
    expiresAt: String(item.expiresAt || `${weekendKey}T23:59:00.000Z`).slice(0, 40),
    sourceUrl,
    ownerId: uid,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

// ==========================================
// Live Firestore Subscriptions
// ==========================================
function subscribeToWeekendDrops() {
  if (dropsUnsubscribe) {
    dropsUnsubscribe();
    dropsUnsubscribe = null;
  }

  const colRef = collection(db, 'weekend_drops');
  const q = isAdminUser
    ? query(colRef, limit(60))
    : query(colRef, where('visibility', '==', 'public'), limit(40));

  dropsUnsubscribe = onSnapshot(
    q,
    (snapshot) => {
      syncedDrops = snapshot.docs.map((docSnap) => ({
        docId: docSnap.id,
        ...docSnap.data(),
      }));
      // Sort newest weekend first, then by name
      syncedDrops.sort((a, b) => {
        const wk = String(b.weekendKey || '').localeCompare(String(a.weekendKey || ''));
        if (wk !== 0) return wk;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });
      pushSyncedDropsToMap();
      renderQueueTab();
      updateHeaderSyncState();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'weekend_drops');
      } catch (e) {
        console.warn('Weekend drops listener error:', e.message);
      }
    }
  );
}

function subscribeToAutomationConfig() {
  if (configUnsubscribe) {
    configUnsubscribe();
    configUnsubscribe = null;
  }
  if (!isAdminUser) {
    automationConfig = { ...DEFAULT_CONFIG };
    configDocExists = false;
    renderScheduleTab();
    renderPersonalGeminiPrompt();
    return;
  }

  const cfgRef = doc(db, 'automation_configs', CONFIG_DOC_ID);
  configUnsubscribe = onSnapshot(
    cfgRef,
    (docSnap) => {
      if (docSnap.exists()) {
        configDocExists = true;
        automationConfig = { ...DEFAULT_CONFIG, ...docSnap.data() };
      } else {
        configDocExists = false;
        automationConfig = { ...DEFAULT_CONFIG };
      }
      renderScheduleTab();
      renderPersonalGeminiPrompt();
      maybeRunScheduledAutoDrop();
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, `automation_configs/${CONFIG_DOC_ID}`);
      } catch (e) {
        console.warn('Config listener error:', e.message);
      }
    }
  );
}

function pushSyncedDropsToMap() {
  const now = new Date();
  const visibleForMap = syncedDrops
    .filter((d) => {
      if (d.visibility !== 'public') return false;
      if (d.scheduledFor && new Date(d.scheduledFor) > now) return false;
      return true;
    })
    .map((d, idx) => ({
      id: `drop-${d.docId}`,
      badge: `W${idx + 1}`,
      docId: d.docId,
      name: d.name,
      category: d.category,
      address: d.address,
      coords: [Number(d.lat), Number(d.lng)],
      hours: d.hours,
      price: d.price,
      ticketStatus: d.ticketStatus,
      ticketLabel: d.ticketLabel,
      bookingUrl: safeHttpUrl(d.bookingUrl),
      notes: d.notes,
      isWeekendDrop: true,
      isSyncedDrop: true,
      source: d.source,
      sourceUrl: d.sourceUrl ? safeHttpUrl(d.sourceUrl) : '',
      weekendKey: d.weekendKey,
      scheduledFor: d.scheduledFor,
      expiresAt: d.expiresAt,
    }));

  if (typeof window.__setSyncedWeekendDrops === 'function') {
    window.__setSyncedWeekendDrops(visibleForMap);
  }
}

// ==========================================
// Automation Actions (Save Config, Auto-Generate, Import, Queue Ops)
// ==========================================
async function saveAutomationConfig(partialUpdates = null) {
  if (!isAdminUser || !currentUser) {
    showToast('Sign in as the map owner to save schedule settings.', 'error');
    return false;
  }

  const next = partialUpdates
    ? { ...automationConfig, ...partialUpdates }
    : {
        ...automationConfig,
        enabled: Boolean(document.getElementById('auto-enabled-toggle')?.checked),
        scheduleDay: document.getElementById('auto-schedule-day')?.value || 'Thursday',
        scheduleTime: document.getElementById('auto-schedule-time')?.value || '18:00',
        count: Math.min(6, Math.max(1, Number(document.getElementById('auto-drop-count')?.value) || 3)),
        autoPublish: Boolean(document.getElementById('auto-publish-toggle')?.checked),
        preferences: String(document.getElementById('auto-preferences-input')?.value || '')
          .trim()
          .slice(0, 800),
      };

  const cfgRef = doc(db, 'automation_configs', CONFIG_DOC_ID);
  const path = `automation_configs/${CONFIG_DOC_ID}`;

  try {
    if (!configDocExists) {
      await setDoc(cfgRef, {
        enabled: Boolean(next.enabled),
        scheduleDay: next.scheduleDay,
        scheduleTime: /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(next.scheduleTime)
          ? next.scheduleTime
          : '18:00',
        count: Math.min(6, Math.max(1, Number(next.count) || 3)),
        autoPublish: Boolean(next.autoPublish),
        preferences: String(next.preferences || '').slice(0, 800),
        lastRunWeekendKey: String(next.lastRunWeekendKey || '').slice(0, 20),
        lastRunAt: String(next.lastRunAt || '').slice(0, 40),
        ownerId: currentUser.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      configDocExists = true;
    } else if (partialUpdates && ('lastRunWeekendKey' in partialUpdates || 'lastRunAt' in partialUpdates)) {
      await updateDoc(cfgRef, {
        lastRunWeekendKey: String(next.lastRunWeekendKey || '').slice(0, 20),
        lastRunAt: String(next.lastRunAt || '').slice(0, 40),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(cfgRef, {
        enabled: Boolean(next.enabled),
        scheduleDay: next.scheduleDay,
        scheduleTime: /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(next.scheduleTime)
          ? next.scheduleTime
          : '18:00',
        count: Math.min(6, Math.max(1, Number(next.count) || 3)),
        autoPublish: Boolean(next.autoPublish),
        preferences: String(next.preferences || '').slice(0, 800),
        updatedAt: serverTimestamp(),
      });
    }

    if (!partialUpdates) {
      showToast('Weekly Weekend Drop schedule saved & synced.', 'success');
    }
    return true;
  } catch (error) {
    try {
      handleFirestoreError(error, configDocExists ? OperationType.UPDATE : OperationType.CREATE, path);
    } catch {
      showToast('Could not save schedule settings. Check permissions.', 'error');
    }
    return false;
  }
}

async function runGeminiDropGeneration({ isAutomatic = false } = {}) {
  if (!isAdminUser || !currentUser || isAutoRunning) return;
  isAutoRunning = true;
  setGenerateLoading(true, isAutomatic ? 'Auto-syncing this weekend’s Gemini drop...' : 'Gemini is searching live NYC events...');

  try {
    const idToken = await currentUser.getIdToken();
    const existingNames =
      typeof window.__getAllActivityNames === 'function' ? window.__getAllActivityNames() : [];

    const prefsInput = document.getElementById('auto-preferences-input');
    const countInput = document.getElementById('auto-drop-count');
    const autoPubInput = document.getElementById('auto-publish-toggle');

    const preferences = isAutomatic
      ? automationConfig.preferences
      : String(prefsInput?.value || automationConfig.preferences || '').trim();
    const count = isAutomatic
      ? automationConfig.count
      : Math.min(6, Math.max(1, Number(countInput?.value) || automationConfig.count || 3));
    const autoPublish = isAutomatic
      ? automationConfig.autoPublish
      : Boolean(autoPubInput ? autoPubInput.checked : automationConfig.autoPublish);

    const res = await fetch('/api/weekend-drops/generate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        preferences,
        count,
        existingNames,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Gemini generation failed.');
    }

    const visibility = autoPublish ? 'public' : 'draft';
    let savedCount = 0;

    for (const item of data.items || []) {
      const docId = generateDocId('gdrop');
      const payload = buildWeekendDropDoc(item, 'gemini-auto', visibility, currentUser.uid);
      try {
        await setDoc(doc(db, 'weekend_drops', docId), payload);
        savedCount++;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `weekend_drops/${docId}`);
      }
    }

    await saveAutomationConfig({
      lastRunWeekendKey: data.weekendKey || getUpcomingWeekendKey(),
      lastRunAt: new Date().toISOString(),
    });

    showToast(
      visibility === 'public'
        ? `Synced ${savedCount} new Weekend Drop spot${savedCount === 1 ? '' : 's'} live to the map!`
        : `Generated ${savedCount} draft spot${savedCount === 1 ? '' : 's'} — review in Queue tab.`,
      'success'
    );
  } catch (err) {
    console.error('Weekend Drop generation error:', err);
    showToast(err.message || 'Could not generate Weekend Drop.', 'error');
  } finally {
    isAutoRunning = false;
    setGenerateLoading(false);
  }
}

async function maybeRunScheduledAutoDrop() {
  if (!isAdminUser || !currentUser || isAutoRunning) return;
  if (!configDocExists) return; // Wait until owner saves/enables their schedule explicitly
  if (isScheduledWindowDue(automationConfig)) {
    await runGeminiDropGeneration({ isAutomatic: true });
  }
}

async function importFromPersonalGemini() {
  if (!isAdminUser || !currentUser) {
    showToast('Sign in as admin to sync suggestions from Personal Gemini.', 'error');
    return;
  }

  const rawText = String(document.getElementById('personal-gemini-input')?.value || '').trim();
  if (!rawText) {
    showToast('Paste suggestions or JSON from your personal Gemini first.', 'error');
    return;
  }

  const scheduleWhen = document.getElementById('import-schedule-datetime')?.value || '';
  const visibility = document.getElementById('import-visibility-select')?.value || 'public';
  const btn = document.getElementById('import-sync-btn');
  const origLabel = btn ? btn.innerHTML : '';

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span class="inline-block w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin"></span><span>Parsing & Syncing...</span>`;
  }

  try {
    const idToken = await currentUser.getIdToken();
    const scheduledFor = scheduleWhen ? new Date(scheduleWhen).toISOString() : new Date().toISOString();

    const res = await fetch('/api/weekend-drops/import', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        rawText,
        scheduledFor,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Failed to parse suggestions.');
    }

    let count = 0;
    for (const item of data.items || []) {
      const docId = generateDocId('pgdrop');
      const payload = buildWeekendDropDoc(
        { ...item, scheduledFor },
        'personal-gemini',
        visibility,
        currentUser.uid
      );
      try {
        await setDoc(doc(db, 'weekend_drops', docId), payload);
        count++;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `weekend_drops/${docId}`);
      }
    }

    const inputEl = document.getElementById('personal-gemini-input');
    if (inputEl) inputEl.value = '';
    showToast(
      `Synced ${count} Personal Gemini suggestion${count === 1 ? '' : 's'} to Firestore!`,
      'success'
    );
    switchAutomationTab('queue');
  } catch (err) {
    console.error('Personal Gemini import error:', err);
    showToast(err.message || 'Could not import Personal Gemini output.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origLabel;
    }
  }
}

async function toggleDropVisibility(docId, currentVisibility) {
  if (!isAdminUser) return;
  const nextVis = currentVisibility === 'public' ? 'draft' : 'public';
  const path = `weekend_drops/${docId}`;
  try {
    await updateDoc(doc(db, 'weekend_drops', docId), {
      visibility: nextVis,
      updatedAt: serverTimestamp(),
    });
    showToast(nextVis === 'public' ? 'Drop published live to map!' : 'Moved drop to drafts.', 'success');
  } catch (err) {
    try {
      handleFirestoreError(err, OperationType.UPDATE, path);
    } catch {
      showToast('Failed to update drop visibility.', 'error');
    }
  }
}

async function removeSyncedDrop(docId) {
  if (!isAdminUser) return;
  const path = `weekend_drops/${docId}`;
  try {
    await deleteDoc(doc(db, 'weekend_drops', docId));
    showToast('Removed drop from synced map.', 'success');
  } catch (err) {
    try {
      handleFirestoreError(err, OperationType.DELETE, path);
    } catch {
      showToast('Failed to delete drop.', 'error');
    }
  }
}

// ==========================================
// UI Rendering & Controls
// ==========================================
function showToast(message, type = 'info') {
  const host = document.getElementById('sync-toast-host');
  if (!host) return;
  const el = document.createElement('div');
  const tone =
    type === 'error'
      ? 'bg-rose-600 text-white'
      : type === 'success'
        ? 'bg-[#1c1c1e] text-white'
        : 'bg-white text-[#1c1c1e] border border-black/10';
  el.className = `px-4 py-2.5 rounded-2xl text-xs font-semibold shadow-lg transition-all duration-300 ${tone}`;
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    setTimeout(() => el.remove(), 300);
  }, 3600);
}

function setGenerateLoading(loading, statusText = '') {
  const btn = document.getElementById('run-gemini-now-btn');
  const statusEl = document.getElementById('auto-run-status');
  if (btn) {
    btn.disabled = loading;
    btn.innerHTML = loading
      ? `<span class="inline-block w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin"></span><span>Searching NYC Events...</span>`
      : `<span>✨ Generate Weekend Drop Now</span>`;
  }
  if (statusEl) {
    if (statusText) {
      statusEl.textContent = statusText;
      statusEl.classList.remove('hidden');
    } else {
      statusEl.classList.add('hidden');
    }
  }
}

function updateHeaderSyncState() {
  const dot = document.getElementById('automate-live-dot');
  const now = new Date();
  const activeSynced = syncedDrops.filter(
    (d) =>
      d.visibility === 'public' &&
      (!d.scheduledFor || new Date(d.scheduledFor) <= now) &&
      (!d.expiresAt || new Date(d.expiresAt) > now)
  ).length;

  if (dot) {
    dot.className =
      activeSynced > 0
        ? 'w-2 h-2 rounded-full bg-emerald-500 animate-pulse'
        : 'w-2 h-2 rounded-full bg-amber-500';
  }
}

function renderAuthBanner() {
  const container = document.getElementById('automation-auth-bar');
  if (!container) return;

  if (currentUser && isAdminUser) {
    container.innerHTML = `
      <div class="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-2xl bg-emerald-50/90 border border-emerald-200/80">
        <div class="min-w-0">
          <p class="text-[12px] font-semibold text-emerald-950 truncate">Signed in as ${escapeHtml(currentUser.email)}</p>
          <p class="text-[11px] text-emerald-700">Live cloud sync &amp; Gemini automation unlocked</p>
        </div>
        <button id="fb-signout-btn" class="px-3 py-1.5 rounded-full text-[11px] font-semibold bg-white text-[#1c1c1e] border border-black/10 hover:bg-gray-50 cursor-pointer shrink-0">
          Sign Out
        </button>
      </div>
    `;
    document.getElementById('fb-signout-btn')?.addEventListener('click', () => signOut(auth));
  } else if (currentUser && !isAdminUser) {
    container.innerHTML = `
      <div class="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-2xl bg-amber-50/90 border border-amber-200">
        <div class="min-w-0">
          <p class="text-[12px] font-semibold text-amber-950 truncate">${escapeHtml(currentUser.email)} (Viewer)</p>
          <p class="text-[11px] text-amber-800">Sign in with the map owner account to manage scheduled drops.</p>
        </div>
        <button id="fb-signout-btn" class="px-3 py-1.5 rounded-full text-[11px] font-semibold bg-white text-[#1c1c1e] border border-black/10 hover:bg-gray-50 cursor-pointer shrink-0">
          Switch Account
        </button>
      </div>
    `;
    document.getElementById('fb-signout-btn')?.addEventListener('click', () => signOut(auth));
  } else {
    container.innerHTML = `
      <div class="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-2xl bg-[#007AFF]/[0.08] border border-[#007AFF]/20">
        <div class="min-w-0">
          <p class="text-[12px] font-semibold text-[#1c1c1e]">Owner Sign-In Required</p>
          <p class="text-[11px] text-[#636366]">Sign in with Google to configure Gemini automation &amp; sync drops.</p>
        </div>
        <button id="fb-signin-btn" class="px-3.5 py-1.5 rounded-full text-[11px] font-semibold bg-[#007AFF] hover:bg-[#0062cc] text-white shadow-xs cursor-pointer shrink-0">
          Sign in with Google
        </button>
      </div>
    `;
    document.getElementById('fb-signin-btn')?.addEventListener('click', async () => {
      try {
        await signInWithPopup(auth, googleProvider);
      } catch (err) {
        if (err?.code !== 'auth/popup-closed-by-user') {
          showToast(err?.message || 'Google sign-in failed.', 'error');
        }
      }
    });
  }

  // Toggle admin-only controls availability
  document.querySelectorAll('[data-admin-control]').forEach((el) => {
    el.disabled = !isAdminUser;
    el.classList.toggle('opacity-50', !isAdminUser);
    el.classList.toggle('pointer-events-none', !isAdminUser);
  });
}

function renderScheduleTab() {
  const enabledEl = document.getElementById('auto-enabled-toggle');
  const dayEl = document.getElementById('auto-schedule-day');
  const timeEl = document.getElementById('auto-schedule-time');
  const countEl = document.getElementById('auto-drop-count');
  const pubEl = document.getElementById('auto-publish-toggle');
  const prefEl = document.getElementById('auto-preferences-input');
  const metaEl = document.getElementById('auto-schedule-meta');

  if (enabledEl) enabledEl.checked = Boolean(automationConfig.enabled);
  if (dayEl) dayEl.value = automationConfig.scheduleDay || 'Thursday';
  if (timeEl) timeEl.value = automationConfig.scheduleTime || '18:00';
  if (countEl) countEl.value = String(automationConfig.count || 3);
  if (pubEl) pubEl.checked = Boolean(automationConfig.autoPublish);
  if (prefEl) prefEl.value = automationConfig.preferences || DEFAULT_CONFIG.preferences;

  if (metaEl) {
    const nextWeekend = getUpcomingWeekendKey();
    const lastRunText = automationConfig.lastRunAt
      ? new Date(automationConfig.lastRunAt).toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : 'Not run yet';
    metaEl.textContent = `Upcoming weekend target: ${nextWeekend} · Last synced: ${lastRunText}`;
  }
}

function renderPersonalGeminiPrompt() {
  const el = document.getElementById('personal-gemini-prompt-box');
  if (!el) return;
  const prefs = automationConfig.preferences || DEFAULT_CONFIG.preferences;
  const count = automationConfig.count || 3;
  el.value = `Every Thursday evening, find ${count} timely NYC weekend events or limited-time spots for this upcoming Saturday & Sunday. Preferences: ${prefs}\n\nReturn ONLY a JSON array where each object has: name, category ("Museums & History" | "Art & Crafts" | "Nightlife & Music" | "Active & Games" | "Sightseeing" | "Restaurants"), address, lat, lng, hours, price, ticketStatus ("walk-in" | "recommended" | "required"), ticketLabel, bookingUrl (official https:// link), notes.`;
}

function renderQueueTab() {
  const listEl = document.getElementById('automation-queue-list');
  if (!listEl) return;

  if (syncedDrops.length === 0) {
    listEl.innerHTML = `
      <div class="text-center py-8 px-4 rounded-2xl bg-black/[0.03] border border-dashed border-black/10">
        <p class="text-xs font-semibold text-[#1c1c1e] mb-1">No cloud-synced Weekend Drops yet</p>
        <p class="text-[11px] text-[#8e8e93]">Run Gemini Auto-Drop or paste suggestions from your personal Gemini to populate your live map.</p>
      </div>
    `;
    return;
  }

  const now = new Date();
  listEl.innerHTML = syncedDrops
    .map((d) => {
      const isExpiredDrop = d.expiresAt && now > new Date(d.expiresAt);
      const isUpcoming = d.scheduledFor && now < new Date(d.scheduledFor);
      let statusBadge = `<span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold">Live</span>`;
      if (d.visibility === 'draft') {
        statusBadge = `<span class="px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 text-[10px] font-bold">Draft</span>`;
      } else if (isExpiredDrop) {
        statusBadge = `<span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 text-[10px] font-bold">Expired</span>`;
      } else if (isUpcoming) {
        statusBadge = `<span class="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-bold">Scheduled</span>`;
      }

      const sourceLabel =
        d.source === 'personal-gemini'
          ? 'Personal Gemini'
          : d.source === 'gemini-auto'
            ? 'Gemini Auto'
            : 'Manual';

      const sourceLinkHtml = d.sourceUrl
        ? `<a href="${escapeHtml(safeHttpUrl(d.sourceUrl))}" target="_blank" rel="noopener noreferrer" class="text-[10px] font-semibold text-[#007AFF] hover:underline">Source ↗</a>`
        : '';

      const adminButtons = isAdminUser
        ? `
          <div class="flex items-center gap-1.5 mt-2 pt-2 border-t border-black/[0.05]">
            <button data-toggle-vis="${escapeHtml(d.docId)}" data-cur-vis="${escapeHtml(d.visibility)}" class="px-2.5 py-1 rounded-full text-[10px] font-semibold bg-black/[0.06] hover:bg-black/[0.12] text-[#1c1c1e] cursor-pointer">
              ${d.visibility === 'public' ? 'Move to Draft' : 'Publish Live'}
            </button>
            <button data-focus-drop="drop-${escapeHtml(d.docId)}" class="px-2.5 py-1 rounded-full text-[10px] font-semibold bg-[#007AFF]/10 hover:bg-[#007AFF]/18 text-[#007AFF] cursor-pointer">
              Locate Pin
            </button>
            <button data-delete-drop="${escapeHtml(d.docId)}" class="ml-auto px-2.5 py-1 rounded-full text-[10px] font-semibold bg-rose-50 hover:bg-rose-100 text-rose-700 cursor-pointer">
              Delete
            </button>
          </div>
        `
        : '';

      return `
        <div class="p-3 rounded-2xl bg-white border border-black/[0.06] shadow-xs">
          <div class="flex items-center justify-between gap-2 mb-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              ${statusBadge}
              <span class="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 text-[10px] font-semibold">${escapeHtml(sourceLabel)}</span>
              <span class="text-[10px] text-[#8e8e93] font-medium">Wknd ${escapeHtml(d.weekendKey)}</span>
            </div>
            ${sourceLinkHtml}
          </div>
          <h4 class="text-[13px] font-bold text-[#1c1c1e] leading-snug">${escapeHtml(d.name)}</h4>
          <p class="text-[11px] text-[#636366] mt-0.5">${escapeHtml(d.address)} · ${escapeHtml(d.hours)}</p>
          <p class="text-[11px] text-[#8e8e93] mt-1 line-clamp-2">${escapeHtml(d.notes)}</p>
          ${adminButtons}
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-toggle-vis]').forEach((btn) => {
    btn.addEventListener('click', () =>
      toggleDropVisibility(btn.getAttribute('data-toggle-vis'), btn.getAttribute('data-cur-vis'))
    );
  });
  listEl.querySelectorAll('[data-delete-drop]').forEach((btn) => {
    btn.addEventListener('click', () => removeSyncedDrop(btn.getAttribute('data-delete-drop')));
  });
  listEl.querySelectorAll('[data-focus-drop]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeAutomationModal();
      if (typeof window.focusActivity === 'function') {
        window.focusActivity(btn.getAttribute('data-focus-drop'));
      }
    });
  });
}

function switchAutomationTab(tabKey) {
  activeTab = tabKey;
  ['schedule', 'personal', 'queue'].forEach((k) => {
    const btn = document.getElementById(`auto-tab-${k}`);
    const pane = document.getElementById(`auto-pane-${k}`);
    if (btn) {
      btn.className =
        k === tabKey
          ? 'flex-1 py-1.5 px-2.5 rounded-xl text-xs font-semibold bg-white text-[#1c1c1e] shadow-xs transition-all cursor-pointer'
          : 'flex-1 py-1.5 px-2.5 rounded-xl text-xs font-semibold text-[#636366] hover:text-[#1c1c1e] transition-all cursor-pointer';
    }
    if (pane) {
      pane.classList.toggle('hidden', k !== tabKey);
    }
  });
  if (tabKey === 'personal') renderPersonalGeminiPrompt();
  if (tabKey === 'queue') renderQueueTab();
}

function openAutomationModal() {
  const modal = document.getElementById('automation-modal');
  if (modal) {
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    renderAuthBanner();
    renderScheduleTab();
    renderPersonalGeminiPrompt();
    renderQueueTab();
  }
}

function closeAutomationModal() {
  const modal = document.getElementById('automation-modal');
  if (modal) {
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  }
}

// ==========================================
// Bootstrap Firebase & Wire Events
// ==========================================
async function initWeekendDropSync() {
  // Expose modal controls globally for index.html triggers
  window.openAutomationModal = openAutomationModal;
  window.closeAutomationModal = closeAutomationModal;
  window.switchAutomationTab = switchAutomationTab;
  window.__escapeHtml = escapeHtml;
  window.__safeHttpUrl = safeHttpUrl;

  // Bind UI buttons
  document.getElementById('save-schedule-btn')?.addEventListener('click', () => saveAutomationConfig());
  document
    .getElementById('run-gemini-now-btn')
    ?.addEventListener('click', () => runGeminiDropGeneration({ isAutomatic: false }));
  document.getElementById('import-sync-btn')?.addEventListener('click', importFromPersonalGemini);
  document.getElementById('copy-gemini-prompt-btn')?.addEventListener('click', async () => {
    const box = document.getElementById('personal-gemini-prompt-box');
    if (!box) return;
    try {
      await navigator.clipboard.writeText(box.value);
      showToast('Copied Scheduled Action prompt for Personal Gemini!', 'success');
    } catch {
      box.select();
      document.execCommand('copy');
      showToast('Prompt selected and copied!', 'success');
    }
  });
  document.getElementById('automation-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'automation-modal') closeAutomationModal();
  });

  // Load Firebase web config
  try {
    const cfgRes = await fetch('/firebase-applet-config.json', { cache: 'no-store' });
    if (!cfgRes.ok) throw new Error('Could not load firebase-applet-config.json');
    const cfg = await cfgRes.json();

    const app = initializeApp(cfg);
    auth = getAuth(app);
    // CRITICAL: Always pass cfg.firestoreDatabaseId explicitly
    db = getFirestore(app, cfg.firestoreDatabaseId);
    googleProvider = new GoogleAuthProvider();

    // Startup connection validation
    testConnection();

    // Auth readiness listener
    onAuthStateChanged(auth, (user) => {
      currentUser = user;
      isAdminUser = Boolean(
        user && user.emailVerified && String(user.email || '').toLowerCase() === ADMIN_EMAIL
      );
      renderAuthBanner();
      subscribeToWeekendDrops();
      subscribeToAutomationConfig();
    });

    // Periodically refresh visibility of scheduled drops & check auto-schedule (every 60s, no extra Firestore reads)
    setInterval(() => {
      pushSyncedDropsToMap();
      maybeRunScheduledAutoDrop();
    }, 60000);
  } catch (err) {
    console.error('Firebase initialization failed:', err);
    showToast('Cloud sync could not initialize. Static map data remains active.', 'error');
  }
}

initWeekendDropSync();
