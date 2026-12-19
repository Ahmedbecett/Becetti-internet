/**
 * Becetti Internet — Electron main process.
 *
 * The desktop app embeds a full FUNP node in the main process (so it can
 * accept inbound peer connections and act as a gateway if the user enables
 * that), and opens the web UI against the node's local API.
 */
import { app, BrowserWindow, Menu, dialog, shell, ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { MeshNode, Gateway, Identity, createLogger, localAddresses, DEFAULT_GATEWAY_POLICY } from '@becetti/funp-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '../../..');
const IS_DEV = !app.isPackaged;

let mainWindow = null;
let node = null;
let apiServer = null;
let gatewayMode = false;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(process.env.BECETTI_DATA_DIR || path.join(app.getPath('userData')), 'node');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return { port: 46656, peers: [], name: '', gateway: false, allowedHosts: [], gatewayPort: 8080 };
  }
}
function writeConfig(cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// ---------------------------------------------------------------------------
// Node lifecycle
// ---------------------------------------------------------------------------
async function startNode(cfg) {
  const identity = Identity.loadOrCreate(path.join(DATA_DIR, 'identity.json'), cfg.name || '');
  const logger = createLogger('becetti-desktop', { level: IS_DEV ? 'debug' : 'info' });

  if (cfg.gateway) {
    const gw = new Gateway({
      identity,
      name: cfg.name || os.hostname(),
      logger,
      policy: {
        allowedHosts: cfg.allowedHosts || [],
        rateLimitPerMinute: cfg.rateLimitPerMinute || DEFAULT_GATEWAY_POLICY.rateLimitPerMinute,
      },
    });
    await gw.start({ host: '0.0.0.0', port: cfg.port ?? 46656 });
    node = gw.node;
    node._gateway = gw;
    gatewayMode = true;
  } else {
    node = new MeshNode({ identity, name: cfg.name || os.hostname(), logger });
    await node.start({ host: '0.0.0.0', port: cfg.port ?? 46656 });
    gatewayMode = false;
  }
  for (const p of cfg.peers || []) node.addPeer(p);
  return node;
}

async function startApi(cfg) {
  if (apiServer) await apiServer.close();
  const { createUiServer } = await import('../../../packages/cli/src/ui-server.mjs');
  apiServer = await createUiServer({ node, host: '127.0.0.1', port: cfg.localPort ?? 0 });
  return apiServer;
}

async function restartNode(cfg) {
  if (apiServer) {
    await apiServer.close();
    apiServer = null;
  }
  if (node) {
    try {
      await node.stop();
    } catch {}
    node = null;
  }
  await startNode(cfg);
  await startApi(cfg);
  return { port: apiServer.port, nodeId: node.nodeId };
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function webEntry() {
  // Prefer the packaged copy (resources/web), else the repo's apps/web
  const packaged = path.join(process.resourcesPath || '', 'web', 'index.html');
  if (!IS_DEV && fs.existsSync(packaged)) return packaged;
  return path.join(APP_ROOT, 'apps', 'web', 'index.html');
}

function createWindow(apiPort) {
  menu();
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 860,
    minHeight: 600,
    backgroundColor: '#070c18',
    title: 'Becetti Internet',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const url = `file://${webEntry()}?api=http%3A%2F%2F127.0.0.1%3A${apiPort}`;
  mainWindow.loadURL(url);
  mainWindow.webContents.setWindowOpenHandler(({ url: u }) => {
    shell.openExternal(u);
    return { action: 'deny' };
  });
  mainWindow.on('closed', () => (mainWindow = null));
}

function menu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'ملف',
      submenu: [
        {
          label: 'الإعدادات…',
          click: () => openSettings(),
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit', label: 'خروج' },
      ],
    },
    {
      label: 'عرض',
      submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'togglefullscreen' }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function openSettings() {
  const cfg = readConfig();
  const { response, checkboxChecked } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'إعدادات Becetti Internet',
    message: `العقدة تعمل على المنفذ ${cfg.port ?? 46656}، والـ API المحلي على ${apiServer?.port}.\nهل تريد تشغيل هذه العقدة كبوابة إنترنت (Gateway) للشبكة؟`,
    detail:
      'البوابة تسمح لعقد أخرى في الشبكة بالوصول إلى الإنترنت من خلال اتصالك. لا تفعّلها إلا إذا كنت مالك الاتصال وتوافق على مشاركته، ويمكنك تحديد قائمة مضيفين مسموحين في config.json.',
    buttons: ['إلغاء', 'إعادة التشغيل الآن'],
    checkboxLabel: 'تشغيل كبوابة (Gateway)',
    checkboxChecked: !!cfg.gateway,
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1) return;
  cfg.gateway = checkboxChecked;
  writeConfig(cfg);
  try {
    dialog.showMessageBox(mainWindow, { message: 'إعادة تشغيل العقدة…', buttons: ['حسنًا'] });
    const res = await restartNode(cfg);
    if (mainWindow) mainWindow.loadURL(`file://${webEntry()}?api=http%3A%2F%2F127.0.0.1%3A${res.port}`);
  } catch (err) {
    dialog.showErrorBox('فشل إعادة التشغيل', String(err.message || err));
  }
}

// ---------------------------------------------------------------------------
// App bootstrap
// ---------------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    const cfg = readConfig();
    try {
      await startNode(cfg);
      await startApi(cfg);
      createWindow(apiServer.port);
    } catch (err) {
      dialog.showErrorBox('تعذّر تشغيل محرك Becetti', `${err.stack || err.message}`);
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && apiServer) createWindow(apiServer.port);
  });

  app.on('before-quit', async (e) => {
    if (!node) return;
    e.preventDefault();
    try {
      if (apiServer) await apiServer.close();
      await node.stop();
    } catch {}
    node = null;
    app.exit(0);
  });
}

// IPC used by the preload (settings menu etc.)
ipcMain.handle('becetti:info', () => {
  const cfg = readConfig();
  return {
    nodeId: node?.nodeId,
    name: node?.name,
    listening: node?.listeningPort,
    apiPort: apiServer?.port,
    gateway: gatewayMode,
    addresses: localAddresses(),
    dataDir: DATA_DIR,
  };
});
ipcMain.handle('becetti:config', () => readConfig());
ipcMain.handle('becetti:save-config', (_e, partial) => {
  const cfg = { ...readConfig(), ...partial };
  writeConfig(cfg);
  return cfg;
});
