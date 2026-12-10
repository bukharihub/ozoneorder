const { app, BrowserWindow, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');

const APP_NAME = 'Ozone ERP';
const DEVELOPER_NAME = 'Syed Shoaib Ali Shah Bukhari (Bukharihub)';
const COPYRIGHT = 'Ac 2026 Syed Shoaib Ali Shah Bukhari (Bukharihub). All Rights Reserved.';
const PRODUCTION_URL = 'https://ozoneorder.vercel.app';
const DEVELOPMENT_URL = 'http://localhost:3000';

function resolveAppUrl() {
  if (app.isPackaged) return PRODUCTION_URL;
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

function offlinePage(detail) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(APP_NAME)}</title><style>
    *{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#020617;color:#e2e8f0;font-family:Segoe UI,Arial,sans-serif}
    main{width:min(620px,90vw);padding:36px;border:1px solid #22d3ee55;border-radius:20px;background:#0f172a;text-align:center;box-shadow:0 24px 80px #0008}
    .mark{width:56px;height:56px;margin:0 auto 18px;display:flex;align-items:center;justify-content:center;border:1px solid #22d3ee66;border-radius:16px;color:#67e8f9;font-size:24px;font-weight:800}
    h1{margin:0 0 10px;color:#a5f3fc;font-size:24px}p{line-height:1.7;color:#cbd5e1;font-size:14px}.detail{margin-top:16px;padding:12px;border-radius:10px;background:#020617;color:#fda4af;font-family:Consolas,monospace;font-size:12px;word-break:break-word}
    button{margin-top:22px;padding:12px 26px;border:0;border-radius:10px;background:#06b6d4;color:#020617;font-weight:800;font-size:13px;cursor:pointer}button:hover{background:#22d3ee}
    .brand{margin-top:22px;padding-top:16px;border-top:1px solid #22d3ee22;color:#94a3b8;font-size:11px}.brand strong{color:#67e8f9}
  </style></head><body><main><div class="mark">OZ</div>
    <h1>Ozone ERP is offline</h1>
    <p>We could not reach the ERP server. Check your internet connection, then retry.</p>
    <p class="detail">${escapeHtml(detail || 'No response from the server.')}</p>
    <button type="button" onclick="window.location.replace(${JSON.stringify(PRODUCTION_URL)})">Retry Connection</button>
    <p class="brand">Engineered &amp; Developed by <strong>${escapeHtml(DEVELOPER_NAME)}</strong><br />${escapeHtml(COPYRIGHT)}</p>
  </main></body></html>`;
}

function loadOfflineScreen(win, detail) {
  if (!win || win.isDestroyed()) return;
  win.setTitle(APP_NAME);
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(offlinePage(detail))}`);
}

function loadApp(win) {
  win.setTitle(APP_NAME);
  win.loadURL(APP_URL).catch(() => {
    // Initial navigation failures are handled by the did-fail-load guard, which
    // only shows the offline screen before the app has ever loaded successfully.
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

  let appLoaded = false;

  win.on('page-title-updated', (event) => {
    event.preventDefault();
    win.setTitle(APP_NAME);
  });

  win.once('ready-to-show', () => {
    win.maximize();
    win.show();
  });

  win.webContents.on('did-finish-load', () => {
    if (isAppUrl(win.webContents.getURL())) appLoaded = true;
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url) || url === 'about:blank') {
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
    if (isAppUrl(url) || url.startsWith('data:') || url === 'about:blank') return;
    if (/^https?:/i.test(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || !validatedURL || validatedURL.startsWith('data:')) return;
    // Never replace a working session with the offline screen. Only block if the
    // very first load failed (no cached shell available). Mid-session offline use
    // continues from the service-worker/Chromium cache.
    if (appLoaded) return;
    loadOfflineScreen(win, `${errorDescription || 'Connection failed'} (error ${errorCode})`);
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
