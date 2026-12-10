const { app, BrowserWindow, Menu, shell, protocol, net } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const APP_NAME = 'Ozone ERP';
const DEVELOPER_NAME = 'Syed Shoaib Ali Shah Bukhari (Bukharihub)';
const COPYRIGHT = 'Ac 2026 Syed Shoaib Ali Shah Bukhari (Bukharihub). All Rights Reserved.';
const PRODUCTION_URL = 'https://ozoneorder.vercel.app';
const DEVELOPMENT_URL = 'http://localhost:3000';

// The packaged desktop app serves the pre-rendered Next.js export that is
// bundled inside the installer. This makes startup completely independent of
// the network: the UI always opens, and Supabase calls simply fail/timeout
// while offline until connectivity returns.
const APP_SCHEME = 'ozone';
const APP_HOST = 'local';
const LOCAL_APP_URL = `${APP_SCHEME}://${APP_HOST}/index.html`;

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

protocol.handle(APP_SCHEME, (request) => {
  console.log('[ozone] protocol handle request', request.url);
  try {
    const url = new URL(request.url);
    let relative = decodeURIComponent(url.pathname).replace(/^[/\\]+/, '');
    if (!relative) relative = 'index.html';

    const root = resolveStaticDir();
    if (!root) return new Response('Not found', { status: 404 });

    const rootPrefix = path.resolve(root) + path.sep;
    let filePath = path.resolve(root, relative);
    if (filePath !== path.resolve(root) && !filePath.startsWith(rootPrefix)) {
      return new Response('Not found', { status: 404 });
    }

    let exists = false;
    try {
      exists = fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch (error) {
      exists = false;
    }

    if (!exists) {
      if (!path.extname(relative)) {
        filePath = path.join(root, 'index.html');
      } else {
        return new Response('Not found', { status: 404 });
      }
    }

    return net.fetch(pathToFileURL(filePath).toString());
  } catch (error) {
    console.error('[ozone] protocol error', request.url, error);
    return new Response('Not found', { status: 404 });
  }
});

function resolveStaticDir() {
  const packaged = path.join(process.resourcesPath, 'web');
  if (app.isPackaged && fs.existsSync(path.join(packaged, 'index.html'))) return packaged;
  const local = path.join(__dirname, '..', 'out');
  if (fs.existsSync(path.join(local, 'index.html'))) return local;
  return null;
}

function resolveAppUrl() {
  if (app.isPackaged) return LOCAL_APP_URL;
  if (resolveStaticDir() && process.env.OZONE_USE_STATIC === '1') return LOCAL_APP_URL;
  const candidate = process.env.OZONE_DEV_URL || DEVELOPMENT_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.hostname === 'vercel.app' || !parsed.hostname) return PRODUCTION_URL;
    return parsed.origin;
  } catch (error) {
    return PRODUCTION_URL;
  }
}

const APP_URL = resolveAppUrl();
const APP_ORIGIN = new URL(APP_URL).origin;
const LOCK_FILE = path.join(__dirname, 'locked-company.json');

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

function readExpiredLicense() {
  try {
    const config = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    const expiry = new Date(`${config.expiryDate}T23:59:59`);
    if (Number.isFinite(expiry.getTime()) && expiry.getTime() < Date.now()) return config;
  } catch (error) {}
  return null;
}

function isAppUrl(target) {
  try {
    return new URL(target).origin === APP_ORIGIN;
  } catch (error) {
    return false;
  }
}

function registerLocalProtocol() {
  const root = resolveStaticDir();
  if (!root) return false;
  console.log('[ozone] registering local protocol root', root);

  const rootPrefix = path.resolve(root) + path.sep;

  protocol.handle(APP_SCHEME, (request) => {
    console.log('[ozone] local protocol request', request.url);
    try {

      const url = new URL(request.url);
      let relative = decodeURIComponent(url.pathname).replace(/^[/\\]+/, '');
      if (!relative) relative = 'index.html';

      let filePath = path.resolve(root, relative);
      if (filePath !== path.resolve(root) && !filePath.startsWith(rootPrefix)) {
        return new Response('Not found', { status: 404 });
      }

      let exists = false;
      try {
        exists = fs.existsSync(filePath) && fs.statSync(filePath).isFile();
      } catch (error) {
        exists = false;
      }

      if (!exists) {
        // Single-page export: unknown extension-less paths fall back to the
        // app shell so client-side state navigation keeps working.
        if (!path.extname(relative)) {
          filePath = path.join(root, 'index.html');
        } else {
          return new Response('Not found', { status: 404 });
        }
      }

      return net.fetch(pathToFileURL(filePath).toString());
    } catch (error) {
      console.error('[ozone] local protocol error', request.url, error);
      return new Response('Not found', { status: 404 });
    }
  });

  console.log('[ozone] protocol handled?', protocol.isProtocolHandled(APP_SCHEME));
  return true;
}

function loadApp(win) {
  win.setTitle(APP_NAME);
  win.loadURL(APP_URL).catch(() => {
    // Never surface a blocking offline screen. The bundled app shell is local,
    // so a failure here means the build is missing; retry once with the
    // bundled index when available instead of falling back to a network page.
    console.error('[ozone] app:// load failed', APP_URL);
    const root = resolveStaticDir();
    if (!win.isDestroyed() && root) {
      win.loadFile(path.join(root, 'index.html')).catch(() => {});
    }
  });
}

function createLockWindow(config) {
  const win = new BrowserWindow({
    title: APP_NAME,
    width: 900,
    height: 640,
    show: false,
    backgroundColor: '#020617',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      partition: 'persist:ozone-erp',
    },
  });
  win.removeMenu();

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

function createWindow() {
  const win = new BrowserWindow({
    title: APP_NAME,
    width: 1440,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    show: false,
    backgroundColor: '#020617',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      partition: 'persist:ozone-erp',
      spellcheck: false,
    },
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

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url) || url === 'about:blank' || url.startsWith(`${APP_SCHEME}://`)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: APP_NAME,
          backgroundColor: '#020617',
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            partition: 'persist:ozone-erp',
          },
        },
      };
    }
    if (/^https?:/i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url) || url.startsWith('data:') || url === 'about:blank' || url.startsWith(`${APP_SCHEME}://`)) return;
    if (/^https?:/i.test(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || !validatedURL || validatedURL.startsWith('data:')) return;
    // The UI is bundled locally, so network failures must never replace the
    // running ERP. Any transient failure is left to the app's own offline
    // sync badge instead of a blocking "Ozone ERP is offline" page.
    console.warn(`[ozone] did-fail-load ignored: ${errorDescription || errorCode} (${validatedURL})`);
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.shift || input.alt) return;
    if (input.key.toLowerCase() !== 'p') return;
    event.preventDefault();
    win.webContents.print({ printBackground: true });
  });

  loadApp(win);
  return win;
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.ozone.enterprise');
    Menu.setApplicationMenu(null);

    registerLocalProtocol();

    const expired = readExpiredLicense();
    if (expired) {
      createLockWindow(expired);
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createLockWindow(expired);
      });
    } else {
      createWindow();
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
      });
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
