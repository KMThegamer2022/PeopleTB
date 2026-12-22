const { spawn, execFile } = require('child_process');
const { app, BrowserWindow, Tray, Menu, screen, ipcMain, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const updater = require('./updater');
const taskbar = require('./taskbar-core');

// On an older/weaker GPU (common on Windows 7 boxes), Chromium's GPU process can crash and retry in a
// loop before falling back to software rendering, which can leave a transparent window blank for minutes
// even though the rest of the app (tray icon, IPC) is already running fine. Skip straight to software
// rendering - the window here is tiny, so the extra CPU cost is negligible.
app.disableHardwareAcceleration();

// Pet geometry in "base" pixels at 100% size (must match renderer.js)
const BASE_W = 330;
const ABOVE = 190; // height of the part of the pet above the taskbar (base px, also in taskbar-core.js)

const defaults = { pets: [{ id: 'p1', character: 'jack', skin: 'default', scale: 1.5, handScale: 1, position: 0.5 }], startup: false, visible: true, autoHide: true, onboarded: false };
let fullscreen = false, psProc = null, hideTimer = null;
let settings = { ...defaults };
let pet, settingsWin, onboardWin, tray;
let quitting = false;
function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// Overheat easter egg: configured in overheat.config.json (edit before building). Shake a character fast
// enough and, after a warning, a fake BSOD fills the screen for a few seconds then disappears on its own.
// Hidden extra: pressing Space 3 times during the fake BSOD arms a REAL shutdown of this PC once its
// (fake) progress reaches 100% - confirmed by flashing the Scroll Lock light 3 times when armed. Requires
// a deliberate 3 presses, so it can't happen by accident; everything else about the BSOD stays fake.
let overheat = { enabled: true, hotSpeed: 1100, secondsToWarn: 5, secondsAfterWarnToBsod: 4, cooldownSeconds: 30,
  message: "Please stop! I'm getting too hot!!", afterMessage: 'Just Kidding, lol!' };
try { overheat = { ...overheat, ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'overheat.config.json'), 'utf8')) }; } catch {}
let lastBsod = 0, bsodWin = null, bsodRaise = null, shutdownArmed = false;

// Toggles the Scroll Lock key 6 times (3 full on/off flashes, ending back where it started) using the
// same hidden-PowerShell approach already used for the fullscreen watcher below - no window is shown.
function flashScrollLock() {
  if (process.platform !== 'win32') return;
  const script = "Add-Type -AssemblyName System.Windows.Forms; for ($i=0; $i -lt 6; $i++) { [System.Windows.Forms.SendKeys]::SendWait('{SCROLLLOCK}'); Start-Sleep -Milliseconds 180 }";
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true }).on('error', () => {});
}

// shutdown.exe shuts down the local machine the user is already logged into; "Shut down the system" is
// granted to the Users group by default on client Windows, so this needs no elevation. A few seconds'
// grace (rather than /t 0) gives other apps the same moment to react that a normal shutdown would.
function doRealShutdown() {
  if (process.platform !== 'win32') return;
  spawn('shutdown.exe', ['/s', '/t', '5'], { windowsHide: true }).on('error', () => {});
}
function showBsod() {
  if (bsodWin && !bsodWin.isDestroyed()) return;
  shutdownArmed = false;
  const d = screen.getPrimaryDisplay();
  bsodWin = new BrowserWindow({
    ...d.bounds, frame: false, resizable: false, movable: false, skipTaskbar: true,
    alwaysOnTop: true, backgroundColor: '#0078d7', show: false,
    webPreferences: { preload: path.join(__dirname, 'bsod-preload.js'), contextIsolation: true, spellcheck: false }
  });
  bsodWin.setAlwaysOnTop(true, 'screen-saver');
  bsodWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  bsodWin.loadFile(path.join(__dirname, 'bsod.html'));
  bsodWin.once('ready-to-show', () => { bsodWin.setBounds(d.bounds); bsodWin.show(); bsodWin.focus(); });
  // The real Windows taskbar is itself an always-on-top window and can raise itself above ours (the
  // same issue the taskbar character had) - OS-level fullscreen isn't reliable on every machine, so
  // re-raise this window constantly instead, the same fix that worked for the character.
  clearInterval(bsodRaise);
  bsodRaise = setInterval(() => {
    if (!bsodWin || bsodWin.isDestroyed()) { clearInterval(bsodRaise); bsodRaise = null; return; }
    bsodWin.setAlwaysOnTop(false);
    bsodWin.setAlwaysOnTop(true, 'screen-saver');
    bsodWin.moveTop();
  }, 150);
}

const charsFile = path.join(__dirname, '..', 'assets', 'characters', 'characters.json');
let manifest = { default: 'jack', characters: [] };
try { manifest = JSON.parse(fs.readFileSync(charsFile, 'utf8')); } catch {}
function addPet(character, skin) {
  settings.pets.push({ id: genId(), character, skin, scale: 1.5, handScale: 1, position: 0.5 });
  save(); place(); broadcast();
}
function removePet(id) {
  settings.pets = settings.pets.filter((p) => p.id !== id);
  save(); place(); broadcast();
}

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function load() {
  // carry settings over from the old "Taskbar Jack" install
  if (!fs.existsSync(settingsFile())) {
    try {
      const old = path.join(app.getPath('appData'), 'Taskbar Jack', 'settings.json');
      if (fs.existsSync(old)) { fs.mkdirSync(app.getPath('userData'), { recursive: true }); fs.copyFileSync(old, settingsFile()); }
    } catch {}
  }
  let onDisk = {};
  try { onDisk = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch {}
  // a settings file already existing (even an old one, pre-dating this flag) means this is an
  // upgrade, not a fresh install - the first-run guide is only for genuinely new installs.
  if (Object.keys(onDisk).length && onDisk.onboarded === undefined) onDisk.onboarded = true;
  settings = { ...defaults, ...onDisk };
  // migrate from the old single-character settings shape into a one-entry pets array - check the
  // raw on-disk object (not the defaults-merged one, which already has a non-empty `pets`)
  if (!Array.isArray(onDisk.pets) || !onDisk.pets.length) {
    const d = defaults.pets[0];
    settings.pets = [{
      id: genId(),
      character: onDisk.character || d.character, skin: onDisk.skin || d.skin,
      scale: onDisk.scale || d.scale, handScale: onDisk.handScale || d.handScale,
      position: typeof onDisk.position === 'number' ? onDisk.position : d.position
    }];
  }
  delete settings.character; delete settings.skin; delete settings.scale; delete settings.handScale; delete settings.position;
}
// Writes are batched: dragging a slider in Settings sends a change on every tick, and writing the
// file synchronously each time blocked the main process (and so every window) on disk I/O.
let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch {}
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}

function applyStartup() {
  if (!app.isPackaged && process.platform !== 'win32') return;
  app.setLoginItemSettings({ openAtLogin: !!settings.startup, path: process.execPath });
}

// An auto-hiding taskbar doesn't take any space off the work area, so its edge can't be seen from there.
// Keep the edge it was last seen on, and ask the registry (at most every 30 s, only while auto-hiding).
let hiddenEdge = null, lastEdgeCheck = -Infinity;
function checkHiddenEdge() {
  if (process.platform !== 'win32' || Date.now() - lastEdgeCheck < 30000) return;
  lastEdgeCheck = Date.now();
  const query = (key, next) => execFile('reg.exe',
    ['query', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\${key}`, '/v', 'Settings'],
    { windowsHide: true }, (err, out) => {
      const edge = err ? null : taskbar.parseStuckRects(out);
      if (!edge) { if (next) next(); return; }
      if (edge !== hiddenEdge) { hiddenEdge = edge; place(); }
    });
  query('StuckRects3', () => query('StuckRects2'));      // Windows 8+, then Windows 7
}

function place() {
  if (!pet || pet.isDestroyed()) return;
  const d = screen.getPrimaryDisplay();
  const found = taskbar.detectEdge(d);
  if (found) hiddenEdge = found.edge; else checkHiddenEdge();
  // the window runs the full length of the taskbar (so smoke can trail along it, click-through) and
  // must stick out far enough for the biggest character on screen
  const maxScale = settings.pets.length ? Math.max(...settings.pets.map((p) => p.scale || 1)) : 1;
  const { bounds: b, layout } = taskbar.layoutFor(d, maxScale, hiddenEdge);
  // This runs every few seconds as a safety net; only touch the window when something changed, so the
  // renderer isn't made to re-layout and resize its canvases for nothing.
  const cur = pet.getBounds();
  if (cur.x !== b.x || cur.y !== b.y || cur.width !== b.width || cur.height !== b.height) pet.setBounds(b);
  const key = JSON.stringify(layout);
  if (key !== lastSentLayout) { lastSentLayout = key; pet.webContents.send('layout', layout); }
}
let lastSentLayout = null;

function createPet() {
  pet = new BrowserWindow({
    width: BASE_W, height: ABOVE + 48,
    frame: false, transparent: true, resizable: false, movable: false,
    focusable: false, skipTaskbar: true, hasShadow: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, spellcheck: false }
  });
  pet.setAlwaysOnTop(true, 'screen-saver');
  pet.setIgnoreMouseEvents(true, { forward: true });
  // 'dom-ready' (not 'did-finish-load') so the window appears as soon as the page itself is parsed,
  // without waiting on the character art to finish loading - the in-page spinner covers that gap.
  pet.webContents.once('dom-ready', () => {
    lastSentLayout = null;            // anything sent before the page was listening got lost
    place();
    if (settings.visible) pet.showInactive();
  });
  pet.loadFile(path.join(__dirname, 'pet.html'));
}

// Windows: ask the shell whether a fullscreen app / game / presentation is running. This spawns
// powershell.exe and has it compile a few lines of C# (Add-Type), which is known to stall for a long
// time on some Windows 7 machines (a busy .NET background optimizer, or antivirus inspecting the new
// process). It is only needed for the "hide in fullscreen apps" feature, so: only start it when that
// setting is actually on, start/stop it live when the setting is toggled, and never start it until a
// few seconds after the character is already on screen, so it can never be what delays that.
let watcherStarted = false;
function maybeStartWatcher() {
  if (process.platform !== 'win32' || watcherStarted || !settings.autoHide) return;
  watcherStarted = true;
  const script = "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class N { [DllImport(\"shell32.dll\")] public static extern int SHQueryUserNotificationState(out int s); }';" +
    "while($true){ $s=0; [void][N]::SHQueryUserNotificationState([ref]$s); [Console]::Out.WriteLine($s); [Console]::Out.Flush(); Start-Sleep -Milliseconds 700 }";
  psProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true });
  let buf = '';
  psProc.stdout.on('data', (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/); buf = lines.pop();
    for (const l of lines) {
      const n = parseInt(l.trim(), 10);
      if (!isNaN(n)) setFullscreen(n === 2 || n === 3 || n === 4);
    }
  });
  psProc.on('error', () => {});
}
function stopWatcher() {
  try { psProc && psProc.kill(); } catch {}
  psProc = null; watcherStarted = false;
  if (fullscreen && pet && !pet.isDestroyed()) {
    fullscreen = false; place(); if (settings.visible) pet.showInactive(); pet.webContents.send('fullscreen', false);
  } else { fullscreen = false; }
}
function setFullscreen(fs) {
  if (fs === fullscreen) return;
  fullscreen = fs;
  if (!pet || pet.isDestroyed() || !settings.visible || !settings.autoHide) return;
  clearTimeout(hideTimer);
  if (fs) {
    pet.webContents.send('fullscreen', true);           // hands drop, the character slides down
    hideTimer = setTimeout(() => { if (fullscreen) pet.hide(); }, 1100);
  } else {
    place(); pet.showInactive();
    pet.webContents.send('fullscreen', false);          // the character slides up, hands pop up
  }
}

function setVisible(v) {
  settings.visible = v; save();
  if (v) { pet.showInactive(); place(); } else pet.hide();
  buildTray();
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) { settingsWin.show(); settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({
    width: 380, height: 520, resizable: false, maximizable: false, minimizable: false,
    title: `${app.getName()} Settings`, autoHideMenuBar: true, backgroundColor: '#12151c',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, spellcheck: false }
  });
  settingsWin.setMenu(null);
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
}

// First-run guide: not closable except by finishing it, so it can't be skipped past.
function showOnboarding() {
  if (onboardWin && !onboardWin.isDestroyed()) return;
  onboardWin = new BrowserWindow({
    width: 420, height: 300, resizable: false, maximizable: false, minimizable: false, closable: false,
    title: `Welcome to ${app.getName()}`, autoHideMenuBar: true, backgroundColor: '#12151c',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, spellcheck: false }
  });
  onboardWin.setMenu(null);
  onboardWin.loadFile(path.join(__dirname, 'onboarding.html'));
}

function petLabel(p) {
  const c = manifest.characters.find((x) => x.id === p.character); if (!c) return p.character;
  const sk = c.skins.find((x) => x.id === p.skin);
  return sk && c.skins.length > 1 ? `${c.name} – ${sk.name}` : c.name;
}
function characterMenu() {
  const add = manifest.characters.map((c) => {
    if (c.skins.length === 1) return { label: c.name, click: () => addPet(c.id, c.skins[0].id) };
    return { label: c.name, submenu: c.skins.map((k) => ({ label: k.name, click: () => addPet(c.id, k.id) })) };
  });
  const items = [{ label: 'Add…', submenu: add }];
  if (settings.pets.length) {
    items.push({ type: 'separator' }, { label: 'Remove', submenu: settings.pets.map((p, i) => (
      { label: `${i + 1}. ${petLabel(p)}`, click: () => removePet(p.id) }
    )) });
  }
  return items;
}

function menuTemplate() {
  return [
    { label: 'Characters', submenu: characterMenu() },
    { type: 'separator' },
    { label: 'Settings…', click: openSettings },
    { label: 'Show on taskbar', type: 'checkbox', checked: settings.visible, click: (i) => setVisible(i.checked) },
    { label: 'Start with Windows', type: 'checkbox', checked: settings.startup,
      click: (i) => { settings.startup = i.checked; save(); applyStartup(); broadcast(); } },
    { label: 'Hide in fullscreen apps', type: 'checkbox', checked: settings.autoHide,
      click: (i) => { settings.autoHide = i.checked; save(); if (i.checked) maybeStartWatcher(); else stopWatcher(); broadcast(); } },
    { label: 'Check for updates…', click: () => updater.check({ manual: true, onQuit: quit, onBusy: busy }) },
    { type: 'separator' },
    { label: 'Quit', click: quit }
  ];
}
// Only rebuild the native tray menu when something it shows has changed (not on every size/position
// tweak), since a slider drag would otherwise rebuild it dozens of times a second.
let trayKey = '';
function buildTray(force) {
  const key = JSON.stringify([settings.visible, settings.startup, settings.autoHide,
    settings.pets.map((p) => [p.id, p.character, p.skin])]);
  if (!force && key === trayKey) return;
  trayKey = key;
  tray.setContextMenu(Menu.buildFromTemplate(menuTemplate()));
}
function busy(b) { if (pet && !pet.isDestroyed()) pet.webContents.send('busy', b); }
function quit() { quitting = true; if (saveTimer) saveNow(); try { psProc && psProc.kill(); } catch {} app.quit(); }
function broadcast() {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('settings', settings);
  if (pet && !pet.isDestroyed()) pet.webContents.send('settings', settings);
  if (tray) buildTray();
}

if (!app.requestSingleInstanceLock()) { app.quit(); }
else {
  app.on('second-instance', openSettings);
  app.whenReady().then(() => {
    load();
    applyStartup();

    // Register every ipcMain handler BEFORE creating the window: the pet window's page calls these
    // over IPC the instant it starts loading, and if the handler isn't registered yet that call fails
    // outright (it does not wait/retry) instead of just being a little slow.
    ipcMain.handle('get-settings', () => settings);
    ipcMain.handle('get-characters', () => manifest);
    ipcMain.handle('get-overheat', () => overheat);
    ipcMain.on('overheat-fire', () => {
      if (!overheat.enabled) return;
      if (Date.now() - lastBsod < (overheat.cooldownSeconds || 60) * 1000) return;
      lastBsod = Date.now();
      showBsod();
    });
    ipcMain.on('bsod-done', () => {
      clearInterval(bsodRaise); bsodRaise = null;
      if (bsodWin && !bsodWin.isDestroyed()) bsodWin.close();
      bsodWin = null;
      setTimeout(() => { if (pet && !pet.isDestroyed()) pet.webContents.send('say', overheat.afterMessage); }, 350);
    });
    ipcMain.on('bsod-arm-shutdown', () => { shutdownArmed = true; flashScrollLock(); });
    ipcMain.on('bsod-shutdown', () => { if (shutdownArmed) doRealShutdown(); });
    ipcMain.on('set-settings', (_e, patch) => {
      const prev = settings.startup, prevVis = settings.visible, prevAutoHide = settings.autoHide;
      settings = { ...settings, ...patch };
      if (Array.isArray(settings.pets)) {
        settings.pets = settings.pets.map((p) => ({
          id: p.id || genId(),
          character: p.character || 'jack', skin: p.skin || 'default',
          scale: Math.min(2.5, Math.max(0.4, Number(p.scale) || 1)),
          handScale: Math.min(2.5, Math.max(0.3, Number(p.handScale) || 1)),
          position: Math.min(1, Math.max(0, Number(p.position) || 0))
        }));
      }
      save(); place();
      if (prev !== settings.startup) applyStartup();
      if (prevAutoHide !== settings.autoHide) { settings.autoHide ? maybeStartWatcher() : stopWatcher(); }
      if (prevVis !== settings.visible && !(fullscreen && settings.autoHide)) { settings.visible ? pet.showInactive() : pet.hide(); }
      broadcast();
    });
    ipcMain.on('quit', quit);
    ipcMain.on('open-settings', openSettings);
    ipcMain.on('pet-ignore', (_e, ignore) => {
      if (pet && !pet.isDestroyed()) pet.setIgnoreMouseEvents(ignore, { forward: true });
    });
    ipcMain.on('pet-menu', () => Menu.buildFromTemplate(menuTemplate()).popup({ window: pet }));
    ipcMain.on('onboarding-done', () => {
      settings.onboarded = true; save();
      if (onboardWin && !onboardWin.isDestroyed()) onboardWin.destroy();
    });

    // Handlers are live - now create the window and the rest of the chrome.
    createPet();
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'tray.png')));
    tray.setToolTip(app.getName());
    tray.on('click', openSettings);
    buildTray();
    if (!settings.onboarded) showOnboarding();
    // Deferred: give the character a few seconds to be on screen before this can ever run.
    setTimeout(maybeStartWatcher, 8000);
    updater.start({ onQuit: quit, onBusy: busy });

    screen.on('display-metrics-changed', place);
    screen.on('display-added', place);
    screen.on('display-removed', place);
    // Keep the pet above the taskbar. The taskbar is itself a topmost window and Windows raises it
    // whenever it is clicked, so re-raise very often, and now and then fully re-assert topmost
    // (Electron ignores setAlwaysOnTop(true) when it already thinks the window is topmost).
    const canRaise = () => pet && !pet.isDestroyed() && settings.visible && !(fullscreen && settings.autoHide);
    setInterval(() => { if (canRaise()) pet.moveTop(); }, 120);
    setInterval(() => {
      if (!canRaise()) return;
      pet.setAlwaysOnTop(false);
      pet.setAlwaysOnTop(true, 'screen-saver');
      pet.moveTop();
    }, 1500);
    setInterval(() => { if (canRaise()) place(); }, 3000);
  });
  app.on('before-quit', () => { if (saveTimer) saveNow(); });
  app.on('window-all-closed', (e) => { if (!quitting) e.preventDefault(); });
}
