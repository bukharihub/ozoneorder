const { app, BrowserWindow, Menu, Notification, net, protocol, session, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const APP_NAME = 'Ozone ERP';
const DEVELOPER_NAME = 'Syed Shoaib Ali Shah Bukhari (Bukharihub)';
const COPYRIGHT = '\u00a9 2026 Syed Shoaib Ali Shah Bukhari (Bukharihub). All Rights Reserved.';
const PRODUCTION_URL = 'https://ozoneorder.vercel.app/';
const PRODUCTION_ORIGIN = 'https://ozoneorder.vercel.app';
const DEVELOPMENT_URL = 'http://localhost:3000/';
const PARTITION = 'persist:ozone-erp';

// Bundled copy of the ERP UI. It is served through a privileged custom scheme
// so the desktop app always has a working shell, even with no network at all.
const APP_SCHEME = 'ozone';
const APP_HOST = 'local';
const LOCAL_APP_URL = `${APP_SCHEME}://${APP_HOST}/index.html`;
const BANNER_ID = 'ozone-desktop-connectivity-banner';

const PING_TIMEOUT_MS = 5000;
const ONLINE_POLL_MS = 20000;
const OFFLINE_POLL_MS = 5000;

// Dev runs against the local Next server unless a static build is requested.
const LIVE_URL = (() => {
  if (app.isPackaged) return PRODUCTION_URL;
  const candidate = process.env.OZONE_DEV_URL || DEVELOPMENT_URL;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname || parsed.hostname.endsWith('vercel.app')) return PRODUCTION_URL;
    return parsed.origin;
  } catch (error) {
    return PRODUCTION_URL;
  }
})();
const LIVE_ORIGIN = new URL(LIVE_URL).origin;
const FORCE_LOCAL_UI = process.env.OZONE_FORCE_LOCAL === '1'
  || (!app.isPackaged && process.env.OZONE_USE_STATIC === '1');

const LOCK_FILE = path.join(__dirname, 'locked-company.json');

// MUST stay before app.whenReady(): privileges are only honoured while the app
// is still starting. `stream` keeps bundled Next.js assets loading correctly.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
};

let mainWindow = null;
let monitorTimer = null;
let monitorBusy = false;
let online = false;
let goingLive = false;
let lastDrainAttempt = 0;
let offlineNoticeShown = false;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function resolveStaticDir() {
  const packaged = path.join(process.resourcesPath, 'web');
  if (app.isPackaged && fs.existsSync(path.join(packaged, 'index.html'))) return packaged;
  const local = path.join(__dirname, '..', 'out');
  if (fs.existsSync(path.join(local, 'index.html'))) return local;
  return null;
}

function readExpiredLicense() {
  try {
    const config = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    const expiry = new Date(`${config.expiryDate}T23:59:59`);
    if (Number.isFinite(expiry.getTime()) && expiry.getTime() < Date.now()) return config;
  } catch (error) {}
  return null;
}

/**
 * Internal destinations must never leave the app. Anything that is the live
 * ERP origin, the bundled ozone:// shell, a local file, localhost or an inline
 * data/blob document stays inside Electron.
 */
function isInternalUrl(target) {
  if (!target) return false;
  const raw = String(target);
  if (raw === 'about:blank' || raw === 'about:srcdoc') return true;
  if (raw.startsWith('data:') || raw.startsWith('blob:')) return true;
  if (raw.startsWith(`${APP_SCHEME}:`)) return true;
  if (raw.startsWith('file:')) return true;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1') return true;
    if (parsed.origin === PRODUCTION_ORIGIN || parsed.origin === LIVE_ORIGIN) return true;
  } catch (error) {
    return false;
  }
  return false;
}

function isLiveUrl(target) {
  try {
    return new URL(target).origin === LIVE_ORIGIN;
  } catch (error) {
    return false;
  }
}

/** Only real external web/mail/tel links may reach the Windows shell. */
function openExternalSafely(target) {
  if (!target || isInternalUrl(target)) return false;
  try {
    const parsed = new URL(target);
    if (!['http:', 'https:', 'mailto:', 'tel:'].includes(parsed.protocol)) return false;
    if (parsed.protocol === `${APP_SCHEME}:`) return false;
    void shell.openExternal(parsed.toString()).catch(() => undefined);
    return true;
  } catch (error) {
    return false;
  }
}

const GO_LIVE_URL = `${APP_SCHEME}://${APP_HOST}/go-live`;

let appSession = null;
let interceptionActive = false;
let interceptedSchemes = [];

/**
 * Serve one file from the bundled static export. Used by both the live-origin
 * interceptor (offline mode) and the ozone:// fallback scheme.
 */
async function serveBundledAsset(request) {
  const root = resolveStaticDir();
  if (!root) return new Response('Bundled interface missing', { status: 503 });
  const resolvedRoot = path.resolve(root);
  const rootPrefix = resolvedRoot + path.sep;

  try {
    const url = new URL(request.url);
    let relative = decodeURIComponent(url.pathname || '/').replace(/^[/\\]+/, '');
    if (!relative) relative = 'index.html';
    else if (relative.endsWith('/')) relative = `${relative}index.html`;

    let filePath = path.resolve(resolvedRoot, relative);
    if (filePath !== resolvedRoot && !filePath.startsWith(rootPrefix)) {
      return new Response('Not found', { status: 404 });
    }

    let isFile = false;
    try {
      isFile = fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch (error) {
      isFile = false;
    }

    if (!isFile) {
      // Single-page export: extension-less paths fall back to the app shell.
      if (!path.extname(relative)) {
        filePath = path.join(resolvedRoot, 'index.html');
        isFile = true;
      } else {
        return new Response('Not found', { status: 404 });
      }
    }
    if (!isFile) return new Response('Not found', { status: 404 });

    const type = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const body = request.method === 'HEAD' ? null : await fs.promises.readFile(filePath);
    const headers = {
      'content-type': type,
      'cache-control': 'no-cache',
    };
    if (body) headers['content-length'] = String(body.length);
    return new Response(body, { status: 200, headers });
  } catch (error) {
    console.error('[ozone] bundled asset error', request.url, error);
    return new Response('Not found', { status: 404 });
  }
}

/**
 * Intercepts the live origin while offline so the bundled UI runs under the
 * SAME https://ozoneorder.vercel.app origin as the web app. That keeps the
 * existing login session, localStorage and IndexedDB queue/caches available on
 * a cold offline start instead of opening an empty custom-scheme origin.
 * Every other host (Supabase, storage, etc.) passes straight through.
 */
async function handleInterceptedRequest(request) {
  let url;
  try {
    url = new URL(request.url);
  } catch (error) {
    return new Response('Bad request', { status: 400 });
  }

  if (url.origin !== LIVE_ORIGIN) {
    try {
      return await net.fetch(request, { bypassCustomProtocolHandlers: true });
    } catch (error) {
      return new Response('', { status: 503 });
    }
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    return serveBundledAsset(request);
  }

  // Never fake a successful POST/PUT to the live server while offline.
  return new Response(JSON.stringify({
    offline: true,
    message: 'Working in Local Offline Mode. This request will retry when internet returns.',
  }), {
    status: 503,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function liveOriginScheme() {
  try {
    const protocolName = new URL(LIVE_ORIGIN).protocol.replace(':', '');
    return protocolName === 'http' ? 'http' : 'https';
  } catch (error) {
    return 'https';
  }
}

/** Enable same-origin offline serving (before navigating to the live URL). */
function ensureLocalInterception() {
  if (interceptionActive) return true;
  const target = appSession && appSession.protocol ? appSession.protocol : protocol;
  const scheme = liveOriginScheme();
  try {
    target.handle(scheme, handleInterceptedRequest);
    interceptedSchemes = [scheme];
    interceptionActive = true;
    console.log('[ozone] bundled UI interception enabled for', LIVE_ORIGIN);
    return true;
  } catch (error) {
    console.warn('[ozone] live-origin interception unavailable, using ozone:// fallback', error);
    disableLocalInterception();
    return false;
  }
}

/** Restore real HTTPS/HTTP networking for the live app. */
function disableLocalInterception() {
  if (!interceptionActive && interceptedSchemes.length === 0) return;
  const target = appSession && appSession.protocol ? appSession.protocol : protocol;
  for (const scheme of interceptedSchemes) {
    try {
      target.unhandle(scheme);
    } catch (error) {
      console.warn('[ozone] could not release', scheme, 'interception', error);
    }
  }
  interceptedSchemes = [];
  interceptionActive = false;
  console.log('[ozone] live-origin interception disabled; using live network');
}

/**
 * Registers the ozone:// fallback. Must run strictly after app.whenReady() and
 * before the first BrowserWindow, and on the window's own session/partition
 * (ses.protocol), otherwise a custom partition would not see the handler.
 */
function registerLocalProtocol(ses) {
  const target = ses && ses.protocol ? ses.protocol : protocol;
  if (target.isProtocolHandled(APP_SCHEME)) return true;
  if (!resolveStaticDir()) {
    console.warn('[ozone] bundled offline UI not found; offline fallback unavailable');
    return false;
  }
  try {
    target.handle(APP_SCHEME, (request) => serveBundledAsset(request));
    return true;
  } catch (error) {
    console.warn('[ozone] ozone:// fallback registration failed', error);
    return false;
  }
}

/** All defaultSession-style setup happens inside whenReady, before any window. */
function configureSession() {
  const ses = session.fromPartition(PARTITION);
  appSession = ses;
  try {
    ses.setPermissionRequestHandler((webContents, permission, callback) => {
      const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
      callback(allowed.has(permission));
    });
    ses.setPermissionCheckHandler((webContents, permission) => (
      permission === 'clipboard-read' || permission === 'clipboard-sanitized-write' || permission === 'fullscreen'
    ));
  } catch (error) {
    console.warn('[ozone] session permission setup failed', error);
  }
  return ses;
}

function registerProtocolClient() {
  // Only the installed app should own ozone:// links. A dev run must never
  // rewrite the user's protocol handler to electron.exe.
  if (!app.isPackaged) return;
  try {
    app.setAsDefaultProtocolClient(APP_SCHEME);
  } catch (error) {
    console.warn('[ozone] could not register ozone:// handler', error);
  }
}

/**
 * Reachability of the live ERP host (used for the online/offline switch).
 * Uses Electron's Chromium network stack (net.fetch) so system proxies and
 * certificate validation behave exactly like the BrowserWindow itself.
 * Runs only after app.whenReady().
 */
async function pingLiveServer() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  const request = net.fetch(`${LIVE_ORIGIN}/?ozoneDesktopPing=${Date.now()}`, {
    method: 'GET',
    cache: 'no-store',
    redirect: 'follow',
    signal: controller.signal,
    bypassCustomProtocolHandlers: true,
  });
  try {
    const response = await Promise.race([
      request,
      delay(PING_TIMEOUT_MS + 1000).then(() => null),
    ]);
    if (!response || !response.ok) return false;
    if (response.body && typeof response.body.cancel === 'function') {
      try { await response.body.cancel(); } catch (error) {}
    }
    return true;
  } catch (error) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function bannerScript(state, pendingCount) {
  const pending = Number.isFinite(pendingCount) ? Math.max(0, Math.trunc(pendingCount)) : 0;
  const payload = JSON.stringify({ state, pending, target: PRODUCTION_URL, goLive: GO_LIVE_URL, id: BANNER_ID });

  return `(() => {
    const config = ${payload};
    const doc = document;
    let bar = doc.getElementById(config.id);
    if (!bar) {
      bar = doc.createElement('div');
      bar.id = config.id;
      bar.setAttribute('role', 'status');
      bar.setAttribute('aria-live', 'polite');
      const parent = doc.body || doc.documentElement;
      if (parent) parent.insertBefore(bar, parent.firstChild || null);
    }

    const themes = {
      offline: { bg: 'linear-gradient(90deg,#7f1d1d 0%,#b45309 55%,#92400e 100%)', line: '#fbbf24', dot: '#fca5a5' },
      'offline-live': { bg: 'linear-gradient(90deg,#7f1d1d 0%,#b45309 55%,#92400e 100%)', line: '#fbbf24', dot: '#fca5a5' },
      syncing: { bg: 'linear-gradient(90deg,#0e7490 0%,#0369a1 55%,#1d4ed8 100%)', line: '#67e8f9', dot: '#a5f3fc' },
      pending: { bg: 'linear-gradient(90deg,#78350f 0%,#b45309 100%)', line: '#fcd34d', dot: '#fde68a' },
      online: { bg: 'linear-gradient(90deg,#064e3b 0%,#047857 100%)', line: '#6ee7b7', dot: '#a7f3d0' },
    };
    const theme = themes[config.state] || themes.offline;

    const title = config.state === 'syncing'
      ? 'Internet Restored \u2014 Syncing to ' + config.target
      : config.state === 'pending'
        ? 'Internet Restored \u2014 ' + config.pending + ' Queued Change' + (config.pending === 1 ? '' : 's') + ' Waiting to Sync'
        : config.state === 'online'
          ? 'Internet Restored \u2014 Synced with ' + config.target
          : 'Internet Disconnected \u2014 Working in Local Offline Mode';

    const lines = [];
    if (config.state === 'offline') {
      lines.push('Your entries are saved locally and will auto-sync to ' + config.target + ' as soon as internet reconnects.');
      lines.push('Bundled ERP UI is running from this PC' + (config.pending > 0 ? ' \u00b7 ' + config.pending + ' queued change' + (config.pending === 1 ? '' : 's') + ' saved locally' : '') + '.');
    } else if (config.state === 'offline-live') {
      lines.push('Your entries are saved locally and will auto-sync to ' + config.target + ' as soon as internet reconnects.');
      lines.push('This window keeps running from the local cache. Reloading while offline opens the bundled ERP UI.');
    } else if (config.state === 'syncing') {
      lines.push('Uploading ' + config.pending + ' queued change' + (config.pending === 1 ? '' : 's') + ' in chronological (FIFO) order. Please keep the app open.');
    } else if (config.state === 'pending') {
      lines.push('Sign in to Ozone ERP so queued offline entries can auto-sync to ' + config.target + '. The live app opens automatically once syncing finishes.');
    } else {
      lines.push('All queued changes are synced. The live web app will open automatically in a few seconds.');
      lines.push('Click "Stay in local mode" if you have unsaved work in the current form.');
    }

    bar.style.cssText = [
      'position:sticky', 'top:0', 'left:0', 'right:0', 'z-index:2147483000',
      'display:flex', 'flex-wrap:wrap', 'align-items:center', 'justify-content:center',
      'gap:6px 16px', 'margin:0', 'padding:10px 18px',
      'background:' + theme.bg,
      'border-bottom:2px solid ' + theme.line,
      'box-shadow:0 10px 30px rgba(0,0,0,0.45)',
      'color:#fff7ed', 'font:600 12.5px/1.5 \\'Segoe UI\\',system-ui,-apple-system,Arial,sans-serif',
      'text-align:left', 'letter-spacing:0.01em', 'pointer-events:auto',
    ].join(';');

    const dot = doc.createElement('span');
    dot.setAttribute('aria-hidden', 'true');
    dot.style.cssText = 'flex:0 0 auto;width:10px;height:10px;border-radius:9999px;background:' + theme.dot + ';box-shadow:0 0 0 4px rgba(255,255,255,0.12)';

    const body = doc.createElement('div');
    body.style.cssText = 'flex:1 1 520px;min-width:260px;max-width:1180px';

    const heading = doc.createElement('div');
    heading.textContent = title;
    heading.style.cssText = 'font-size:13.5px;font-weight:800;color:#ffffff;margin:0 0 1px';
    body.appendChild(heading);

    for (const text of lines) {
      const line = doc.createElement('div');
      line.textContent = text;
      line.style.cssText = 'font-weight:500;opacity:0.94;margin:0';
      body.appendChild(line);
    }

    const actions = doc.createElement('div');
    actions.style.cssText = 'flex:0 0 auto;display:flex;align-items:center;gap:8px';

    const makeButton = (label, onClick) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.style.cssText = 'cursor:pointer;border:1px solid rgba(255,255,255,0.55);background:rgba(255,255,255,0.16);color:#fff;border-radius:8px;padding:6px 14px;font:700 12px \\'Segoe UI\\',system-ui,sans-serif';
      button.onclick = onClick;
      return button;
    };

    if (config.state === 'offline' || config.state === 'offline-live' || config.state === 'pending') {
      actions.appendChild(makeButton('Retry now', () => {
        try { window.location.reload(); } catch (error) {}
      }));
    }

    if (config.state === 'online') {
      actions.appendChild(makeButton('Open live app', () => {
        try { window.location.assign(config.goLive); } catch (error) {}
      }));
      actions.appendChild(makeButton('Stay in local mode', () => {
        try { window.__ozoneStayLocal = true; } catch (error) {}
        try {
          if (doc.documentElement) doc.documentElement.setAttribute('data-ozone-stay-local', '1');
          bar.remove();
        } catch (error) {}
      }));
    }

    bar.replaceChildren(dot, body, actions);
    if (doc.documentElement) doc.documentElement.setAttribute('data-ozone-desktop-banner', config.state);
    return config.state;
  })()`;
}

async function injectBanner(win, state, pending = 0) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  try {
    await win.webContents.executeJavaScript(bannerScript(state, pending), true);
    win.__ozoneBannerState = state;
    win.__ozoneBannerPending = Number.isFinite(pending) ? pending : 0;
  } catch (error) {
    console.warn('[ozone] banner injection failed', error && error.message);
  }
}

async function removeBanner(win) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  try {
    await win.webContents.executeJavaScript(
      `(() => { const el = document.getElementById(${JSON.stringify(BANNER_ID)}); if (el) el.remove(); if (document.documentElement) document.documentElement.removeAttribute('data-ozone-desktop-banner'); return true; })()`,
      true,
    );
    win.__ozoneBannerState = null;
    win.__ozoneBannerPending = 0;
  } catch (error) {
    console.warn('[ozone] banner removal failed', error && error.message);
  }
}

/** Reads the FIFO offline queue written by lib/offline.ts (same origin). */
async function readPendingCount(win) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return null;
  try {
    const value = await win.webContents.executeJavaScript(`(async () => {
      try {
        if (!('indexedDB' in window)) return 0;
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('ozone-erp-offline');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
          request.onblocked = () => resolve(null);
        });
        if (!db) return 0;
        if (!db.objectStoreNames.contains('queue')) { db.close(); return 0; }
        const items = await new Promise((resolve, reject) => {
          const tx = db.transaction('queue', 'readonly');
          const req = tx.objectStore('queue').getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
        });
        db.close();
        return items.filter((item) => item && ['pending', 'syncing', 'failed'].includes(item.status)).length;
      } catch (error) {
        return null;
      }
    })()`, true);
    return typeof value === 'number' ? value : null;
  } catch (error) {
    return null;
  }
}

async function updateOfflineBanner(win) {
  if (!win || win.isDestroyed()) return;
  if (win.__ozoneView !== 'local') {
    if (win.__ozoneBannerState !== 'offline') await injectBanner(win, 'offline', 0);
    return;
  }
  const pending = await readPendingCount(win);
  const count = typeof pending === 'number' ? pending : 0;
  if (win.__ozoneBannerState !== 'offline' || win.__ozoneBannerPending !== count) {
    await injectBanner(win, 'offline', count);
  }
}

function showOfflineNotificationOnce() {
  if (offlineNoticeShown) return;
  offlineNoticeShown = true;
  try {
    if (!Notification.isSupported()) return;
    new Notification({
      title: 'Ozone ERP \u2014 Internet Disconnected',
      body: `Working in Local Offline Mode. Entries are saved locally and will auto-sync to ${PRODUCTION_URL} once internet reconnects.`,
      silent: false,
    }).show();
  } catch (error) {
    console.warn('[ozone] offline notification unavailable', error && error.message);
  }
}

function fatalOfflinePage(detail) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(APP_NAME)}</title><style>
    *{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#020617;color:#e2e8f0;font-family:Segoe UI,Arial,sans-serif}
    main{width:min(640px,92vw);padding:36px;border:1px solid #f43f5e55;border-radius:20px;background:#0f172a;text-align:center;box-shadow:0 24px 80px #0008}
    h1{margin:0 0 12px;color:#fda4af;font-size:22px}p{line-height:1.7;color:#cbd5e1;font-size:14px}
    .detail{margin-top:16px;padding:12px;border-radius:10px;background:#020617;color:#94a3b8;font-family:Consolas,monospace;font-size:12px;word-break:break-word}
    button{margin-top:22px;padding:12px 26px;border:0;border-radius:10px;background:#06b6d4;color:#020617;font-weight:800;font-size:13px;cursor:pointer}
  </style></head><body><main><h1>Ozone ERP could not start its bundled interface</h1>
    <p>Reconnect to the internet and retry, or reinstall the application so the offline UI is restored.</p>
    <p class="detail">${escapeHtml(detail || 'Bundled interface missing.')}</p>
    <button type="button" onclick="window.location.replace('${PRODUCTION_URL}')">Retry Connection</button>
  </main></body></html>`;
}

function loadLocalUi(win, reason) {
  if (!win || win.isDestroyed()) return;
  win.__ozoneView = 'local';
  win.__ozoneStayLocal = false;
  win.__ozoneLocalServed = true;
  if (reason) console.warn('[ozone] switching to bundled UI:', reason);

  // Preferred: serve the bundled export under the real production origin so the
  // existing login session, localStorage and the IndexedDB FIFO queue are all
  // shared with the web app. Falls back to the ozone:// scheme if the https
  // interceptor cannot be registered.
  if (ensureLocalInterception()) {
    win.loadURL(LIVE_URL).catch((error) => {
      console.error('[ozone] intercepted bundled UI failed to load', error);
      if (win.isDestroyed()) return;
      if (win.__ozoneLocalServed) loadLocalUiFromScheme(win, error && error.message);
    });
    return;
  }
  loadLocalUiFromScheme(win, null);
}

function loadLocalUiFromScheme(win, detail) {
  if (!win || win.isDestroyed()) return;
  win.__ozoneView = 'local';
  win.__ozoneLocalServed = true;
  disableLocalInterception();
  win.loadURL(LOCAL_APP_URL).catch((error) => {
    console.error('[ozone] bundled UI failed to load', error);
    if (!win.isDestroyed()) {
      win.__ozoneView = 'error';
      win.__ozoneLocalServed = false;
      const message = error && error.message ? error.message : (detail || 'Unknown protocol error');
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fatalOfflinePage(message))}`).catch(() => undefined);
    }
  });
}

function loadLiveUi(win, reason) {
  if (!win || win.isDestroyed()) return;
  win.__ozoneView = 'live';
  win.__ozoneLocalServed = false;
  disableLocalInterception();
  if (reason) console.log('[ozone] loading live ERP:', reason);
  win.loadURL(LIVE_URL).catch((error) => {
    console.error('[ozone] live ERP failed to load', error);
    if (win.isDestroyed() || win.__ozoneView !== 'live') return;
    loadLocalUi(win, 'live ERP unreachable');
  });
}

/** User explicitly asked to open the real web app from the reconnect banner. */
async function openLiveAppNow(win) {
  if (!win || win.isDestroyed()) return;
  if (!online) online = await pingLiveServer();
  if (!online) {
    await updateOfflineBanner(win);
    return;
  }
  const pending = await readPendingCount(win);
  if (pending && pending > 0) {
    // Never abandon unsynced work: keep local mode until the queue is empty.
    await injectBanner(win, 'pending', pending);
    return;
  }
  win.__ozoneStayLocal = false;
  loadLiveUi(win, 'user opened the live app from the banner');
}

async function getStayLocalFlag(win) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return false;
  try {
    const value = await win.webContents.executeJavaScript(
      `(() => { try { return window.__ozoneStayLocal === true || (document.documentElement && document.documentElement.getAttribute('data-ozone-stay-local') === '1'); } catch (error) { return false; } })()`,
      true,
    );
    return value === true;
  } catch (error) {
    return false;
  }
}

/**
 * Reconnect flow: wait for the renderer's FIFO queue to drain (lib/sync.ts runs
 * its own heartbeat), then hand the session over to the live web app after a
 * short cancellable countdown. "Stay in local mode" keeps unsaved form input.
 */
async function syncQueuedChangesThenGoLive(win, force = false) {
  if (!win || win.isDestroyed() || goingLive) return;
  if (win.__ozoneStayLocal) return;
  const now = Date.now();
  if (!force && now - lastDrainAttempt < 20000) return;
  lastDrainAttempt = now;
  goingLive = true;

  try {
    if (!online) online = await pingLiveServer();
    if (!online) {
      await updateOfflineBanner(win);
      return;
    }
    if (win.__ozoneView !== 'local') return;

    let pending = await readPendingCount(win);
    if (pending === null) pending = 0;
    console.log(`[ozone] reconnect sync: ${pending} queued change(s) pending`);

    if (pending > 0) {
      await injectBanner(win, 'syncing', pending);
      const deadline = Date.now() + 90000;
      while (!win.isDestroyed() && Date.now() < deadline) {
        await delay(2000);
        if (!online) {
          await injectBanner(win, 'offline', pending);
          return;
        }
        const next = await readPendingCount(win);
        if (next === null) break;
        pending = next;
        await injectBanner(win, 'syncing', pending);
        if (pending === 0) break;
      }
    }

    if (pending > 0) {
      // Still waiting (typically signed out). Keep local data safe.
      await injectBanner(win, 'pending', pending);
      return;
    }

    if (win.isDestroyed() || win.__ozoneView !== 'local' || !online) return;

    await injectBanner(win, 'online', 0);
    console.log('[ozone] queue drained; offering return to live app');
    // Cancellable countdown: never reload away from unsaved work silently.
    for (let tick = 0; tick < 12; tick += 1) {
      await delay(1000);
      if (win.isDestroyed() || win.__ozoneView !== 'local' || !online) return;
      if (await getStayLocalFlag(win)) {
        console.log('[ozone] staying in local mode by user request');
        win.__ozoneStayLocal = true;
        await removeBanner(win);
        return;
      }
    }

    if (!win.isDestroyed() && win.__ozoneView === 'local' && online && !(await getStayLocalFlag(win))) {
      loadLiveUi(win, 'connection restored and queue drained');
    }
  } finally {
    goingLive = false;
  }
}

async function handleDisconnected() {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  console.log('[ozone] connection lost; offline mode active');
  if (win.__ozoneView === 'live') {
    // Mid-session drop: the loaded ERP keeps running from Chromium's cache and
    // IndexedDB. Show the desktop banner without reloading and destroying input.
    if (win.__ozoneBannerState !== 'offline-live') await injectBanner(win, 'offline-live', 0);
  } else {
    await updateOfflineBanner(win);
  }
  showOfflineNotificationOnce();
}

async function handleReconnected() {
  offlineNoticeShown = false;
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  console.log('[ozone] connection restored; waiting for FIFO queue to drain');
  if (win.__ozoneView === 'live') {
    await removeBanner(win);
    return;
  }
  await syncQueuedChangesThenGoLive(win, true);
}

async function monitorTick() {
  if (monitorBusy) return;
  monitorBusy = true;
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const reachable = await pingLiveServer();
    const wasOnline = online;
    online = reachable;

    if (reachable && !wasOnline) {
      await handleReconnected();
    } else if (!reachable && wasOnline) {
      await handleDisconnected();
    } else if (!reachable) {
      await updateOfflineBanner(mainWindow);
    } else if (mainWindow.__ozoneView === 'local' && !goingLive) {
      // Reconnected earlier but the queue was not empty yet.
      await syncQueuedChangesThenGoLive(mainWindow);
    }
  } catch (error) {
    console.warn('[ozone] connectivity monitor error', error && error.message);
  } finally {
    monitorBusy = false;
    scheduleMonitor(online ? ONLINE_POLL_MS : OFFLINE_POLL_MS);
  }
}

function scheduleMonitor(ms) {
  if (monitorTimer) clearTimeout(monitorTimer);
  monitorTimer = setTimeout(() => { void monitorTick(); }, ms);
  if (monitorTimer && typeof monitorTimer.unref === 'function') monitorTimer.unref();
}

function stopMonitor() {
  if (monitorTimer) clearTimeout(monitorTimer);
  monitorTimer = null;
}

function attachNavigationGuards(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isInternalUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: APP_NAME,
          backgroundColor: '#020617',
          autoHideMenuBar: true,
          icon: path.join(__dirname, 'icon.ico'),
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            partition: PARTITION,
          },
        },
      };
    }
    // External web links open in the default browser. Internal schemes (ozone,
    // file, localhost, live ERP origin) are filtered out by openExternalSafely,
    // so Windows never shows the "You'll need a new app to open this ozone link"
    // dialog.
    openExternalSafely(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (url === GO_LIVE_URL) {
      event.preventDefault();
      void openLiveAppNow(win);
      return;
    }
    if (isInternalUrl(url)) return;
    event.preventDefault();
    openExternalSafely(url);
  });

  win.webContents.on('will-redirect', (event, url) => {
    if (isInternalUrl(url)) return;
    event.preventDefault();
    openExternalSafely(url);
  });
}

function attachLoadRecovery(win) {
  win.webContents.on('did-finish-load', () => {
    const current = win.webContents.getURL();
    if (current.startsWith(`${APP_SCHEME}://`)) {
      win.__ozoneView = 'local';
      win.__ozoneLocalServed = true;
      if (online) void syncQueuedChangesThenGoLive(win, true);
      else void updateOfflineBanner(win);
      return;
    }
    if (isLiveUrl(current)) {
      if (win.__ozoneLocalServed) {
        // Bundled UI served under the production origin (offline mode).
        win.__ozoneView = 'local';
        if (online) void syncQueuedChangesThenGoLive(win, true);
        else void updateOfflineBanner(win);
        return;
      }
      win.__ozoneView = 'live';
      if (!online) void injectBanner(win, 'offline-live', 0);
      else void removeBanner(win);
    }
  });

  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (!validatedURL || validatedURL.startsWith('data:')) return;
    if (validatedURL === GO_LIVE_URL) return;

    if (validatedURL.startsWith(`${APP_SCHEME}:`)) {
      win.__ozoneView = 'error';
      win.__ozoneLocalServed = false;
      const detail = `${errorDescription || 'Load failed'} (error ${errorCode})`;
      console.error('[ozone] bundled UI failed', detail);
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fatalOfflinePage(detail))}`).catch(() => undefined);
      return;
    }

    // The live URL failed (startup, reload, or a link while offline): never
    // leave a dead white/404 page behind, switch to the bundled ERP shell.
    if (win.__ozoneView === 'live' || isLiveUrl(validatedURL)) {
      console.warn(`[ozone] live load failed: ${errorDescription || errorCode} (${validatedURL})`);
      if (win.__ozoneLocalServed) loadLocalUiFromScheme(win, null);
      else loadLocalUi(win, `${errorDescription || 'Network error'} (${errorCode})`);
    }
  });
}

function attachCommonWindowOptions() {
  return {
    backgroundColor: '#020617',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      partition: PARTITION,
    },
  };
}

function createLockWindow(config) {
  const win = new BrowserWindow({
    title: APP_NAME,
    width: 900,
    height: 640,
    show: false,
    ...attachCommonWindowOptions(),
  });
  win.removeMenu();
  win.__ozoneView = 'expired';

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(APP_NAME)}</title><style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#020617;color:#e2e8f0;font-family:Segoe UI,Arial,sans-serif;text-align:center}
    .box{max-width:620px;padding:32px;border:1px solid #f43f5e55;border-radius:18px;background:#f43f5e0d}
    h1{color:#fda4af;font-size:28px;line-height:1.25}p{line-height:1.7}.d{color:#67e8f9;font-weight:700}
  </style></head><body><div class="box"><h1>System Access Locked - Company License Expired</h1>
    <p>Your software license has expired and system access has been disabled. Please contact the software administrator to renew your license.</p>
    <p class="d">${escapeHtml(config.companyName || config.companyCode)} | ${escapeHtml(config.companyCode)} | Expired ${escapeHtml(config.expiryDate)}</p>
    <p>OZONE Enterprise Support - Contact vendor for license renewal</p>
    <p class="d">Engineered &amp; Developed by ${escapeHtml(DEVELOPER_NAME)}</p>
    <p>${escapeHtml(COPYRIGHT)}</p></div></body></html>`;
  win.once('ready-to-show', () => win.show());
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  return win;
}

function createMainWindow() {
  const win = new BrowserWindow({
    title: APP_NAME,
    width: 1440,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    show: false,
    ...attachCommonWindowOptions(),
  });
  win.removeMenu();

  win.on('page-title-updated', (event) => {
    event.preventDefault();
    win.setTitle(APP_NAME);
  });

  win.once('ready-to-show', () => {
    win.maximize();
    win.show();
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.shift || input.alt) return;
    if (input.key.toLowerCase() !== 'p') return;
    event.preventDefault();
    win.webContents.print({ printBackground: true });
  });

  attachNavigationGuards(win);
  attachLoadRecovery(win);
  return win;
}

function openMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    return mainWindow;
  }
  mainWindow = createMainWindow();
  if (FORCE_LOCAL_UI) loadLocalUi(mainWindow, 'local mode forced by environment');
  else if (online) loadLiveUi(mainWindow, 'internet available');
  else loadLocalUi(mainWindow, 'no internet at startup');
  return mainWindow;
}

async function startDesktopApp() {
  app.setAppUserModelId('com.ozone.enterprise');
  Menu.setApplicationMenu(null);

  registerProtocolClient();
  configureSession();
  registerLocalProtocol(appSession);

  const expired = readExpiredLicense();
  if (expired) {
    mainWindow = createLockWindow(expired);
    return;
  }

  if (!FORCE_LOCAL_UI) online = await pingLiveServer();
  mainWindow = openMainWindow();
  scheduleMonitor(online ? ONLINE_POLL_MS : OFFLINE_POLL_MS);
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      return;
    }
    if (app.isReady() && !readExpiredLicense()) openMainWindow();
  });

  app.whenReady()
    .then(startDesktopApp)
    .catch((error) => {
      console.error('[ozone] startup failed', error);
    });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length > 0) return;
    const expired = readExpiredLicense();
    if (expired) mainWindow = createLockWindow(expired);
    else mainWindow = openMainWindow();
  });

  app.on('before-quit', () => {
    stopMonitor();
  });

  app.on('window-all-closed', () => {
    stopMonitor();
    mainWindow = null;
    if (process.platform !== 'darwin') app.quit();
  });
}
