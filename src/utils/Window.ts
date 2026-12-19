import { userAgent } from '../variables';
import { join, resolve } from 'path';
import * as Config from './Config';
import * as RPC from './RPC';
import { log } from './Log';
import { runJs, wait } from '../functions';
import { BrowserWindow, ipcMain, shell, nativeImage, session } from 'electron';
import { setActivity } from './Activity';
import { setPlayerState } from './Tray';

const deezerUrl = 'https://account.deezer.com/login/';
const offlinePagePath = join(__dirname, '..', 'offline.html');
// Chromium reports this when a navigation is replaced by another one, which is not a connection failure.
const ERR_ABORTED = -3;

// Deezer re-renders the player and silently detaches the MutationObservers, so a poll keeps Discord in sync anyway.
const ACTIVITY_POLL_MS = 1500;
const ACTIVITY_DEBOUNCE_MS = 300;
// Discord allows about 5 SET_ACTIVITY calls per 20 seconds.
const RATE_CAPACITY = 4;
const RATE_REFILL_MS = 5000;
const CLEARED_ACTIVITY = 'cleared';

export let win: BrowserWindow;
let isQuitting = false;
// Incremented on every page load so a watch started for an earlier page stops polling.
let playerWatchId = 0;

let activityPoll: ReturnType<typeof setInterval> | undefined;
let pendingUpdate: ReturnType<typeof setTimeout> | undefined;
let pendingTimeChanged = false;
// A read that resolves after a newer one started is stale and must not overwrite Discord.
let updateSeq = 0;
// What Discord is confirmed to show; it only advances on a successful send, so failed updates get retried.
let sentKey = '';
let sendInFlight = false;
let rateTokens = RATE_CAPACITY;
let rateLastRefill = Date.now();

export async function load(app: Electron.App) {
  const width = parseInt(await Config.get(app, 'window_width')) || 1920;
  const height = parseInt(await Config.get(app, 'window_height')) || 1080;
  win = new BrowserWindow({
    width, height,
    minimizable: true,
    maximizable: true,
    closable: true,
    resizable: true,
    center: true,
    title: 'Deezer Discord RPC',
    icon: join(__dirname, '..', 'img', 'app.png'),
    webPreferences: {
      preload: resolve(__dirname, '..', 'preload.js')
    }
  });
  if (width === 1920 && height === 1080) win.maximize();
  win.focus();
  win.show();
  win.setMenuBarVisibility(process.platform === 'darwin');

  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    if (details.url.includes('deezer.com'))
      details.requestHeaders['User-Agent'] = userAgent;
    if (details.url.startsWith('https://www.deezer.com/ajax/gw-light.php?method=deezer.adConfig')) // Remove ads
      return callback({ cancel: true });
    callback({ cancel: false, requestHeaders: details.requestHeaders });
  });

  win.on('resized', () => {
    const [w, h] = win.getSize();
    Config.set(app, 'window_width', w);
    Config.set(app, 'window_height', h);
  });

  win.webContents.setWindowOpenHandler((details) => {
    if (details.url.includes('facebook.com') || details.url.includes('apple.com') || details.url.includes('accounts.google.com')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          center: true,
          maximizable: true,
          minimizable: true,
          closable: true,
          autoHideMenuBar: true,
          fullscreenable: false,
          resizable: true,
          title: 'Deezer Discord RPC',
          icon: join(__dirname, '..', 'img', 'app.ico'),
        }
      };
    } else {
      shell.openExternal(details.url);
      return { action: 'deny' };
    }
  });

  win.webContents.on('did-navigate-in-page', () => refreshNavButtons());

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === ERR_ABORTED || validatedURL.startsWith('file:')) return;
    log('Window', 'Could not load', validatedURL, `(${errorDescription}), showing the offline page`);
    stopActivityPoll();
    showOfflinePage(errorDescription);
  });

  // The player hooks live in the page, so every full load of Deezer (login redirect, reconnect) needs them again.
  win.webContents.on('did-finish-load', () => {
    playerWatchId++;
    stopActivityPoll();
    if (new URL(win.webContents.getURL()).hostname.endsWith('deezer.com')) watchForPlayer(app, playerWatchId);
  });

  // Discord drops the activity when the connection closes, so resend it once the client is back.
  RPC.onReady(() => {
    sentKey = '';
    scheduleActivityUpdate(app);
  });

  // Without this, closing to tray would also veto quits coming from the OS (logout, macOS Cmd+Q).
  app.on('before-quit', () => {
    isQuitting = true;
  });

  // Must stay synchronous: Electron ignores preventDefault() once the handler has yielded.
  win.on('close', (e) => {
    if (isQuitting) return;
    if (Config.get<boolean>(app, 'dont_close_to_tray')) {
      stopActivityPoll();
      RPC.disconnect().catch(console.error);
      return;
    }
    e.preventDefault();
    win.hide();
  });

  ipcMain.on('update_activity', (_, currentTimeChanged) => {
    scheduleActivityUpdate(app, currentTimeChanged === true);
  });
  ipcMain.on('nav_back', () => win.webContents.navigationHistory.goBack());
  ipcMain.on('nav_forward', () => win.webContents.navigationHistory.goForward());
  ipcMain.on('retry_load', () => loadDeezer());

  await loadDeezer();
}

async function loadDeezer() {
  // A failed load also rejects here; the did-fail-load listener already swaps in the offline page.
  await win.loadURL(deezerUrl, {
    // The default user agent does not work with Deezer (the player does not update by itself)
    userAgent,
  }).catch(() => undefined);
}

function showOfflinePage(reason: string) {
  win.loadFile(offlinePagePath, { query: { reason } }).catch(console.error);
}

async function watchForPlayer(app: Electron.App, watchId: number) {
  while (watchId === playerWatchId && !win.isDestroyed()) {
    // Rejects while the page is navigating; the next tick simply tries again.
    // Electron 45+ rejects results that cannot be cloned, such as DOM elements, so only a boolean is returned.
    const hasPlayer = await runJs('!!document.querySelector(\'[data-testid="item_title"]\')').catch(() => false);
    if (hasPlayer) {
      injectPlayerHooks();
      startActivityPoll(app);
      return;
    }
    await wait(50);
  }
}

function startActivityPoll(app: Electron.App) {
  stopActivityPoll();
  refreshPlayerControls();
  refreshNavButtons();
  activityPoll = setInterval(() => {
    if (win.isDestroyed()) return stopActivityPoll();
    scheduleActivityUpdate(app);
    refreshPlayerControls();
    // Deezer may re-render its top bar and drop the buttons, so they are put back here.
    refreshNavButtons();
  }, ACTIVITY_POLL_MS);
}

function stopActivityPoll() {
  clearInterval(activityPoll);
  activityPoll = undefined;
  setPlayerState(null);
}

/** Sends the activity again even if the track is unchanged, e.g. after a setting that affects it. */
export function resendActivity(app: Electron.App) {
  sentKey = '';
  scheduleActivityUpdate(app);
}

export async function refreshPlayerControls() {
  // language=JavaScript
  const code = `(() => {
      if (typeof dzPlayer === 'undefined') return null;
      // Deezer keeps whether these are allowed in its store, which dzPlayer does not expose.
      const isAllowed = (testId) => document.querySelector(\`[data-testid^="\${testId}"]\`)?.disabled === false;
      return JSON.stringify({
        playing: dzPlayer.isPlaying(),
        hasPrevious: !!dzPlayer.getPrevSong(),
        hasNext: !!dzPlayer.getNextSong(),
        shuffle: dzPlayer.isShuffle(),
        canShuffle: isAllowed('shuffle_play_button_'),
        repeat: dzPlayer.getRepeat(),
        canRepeat: isAllowed('repeat_button_'),
      });
    })()`;
  const r = await runJs(code).catch(() => null);
  setPlayerState(r ? JSON.parse(r) : null);
}

function injectPlayerHooks() {
  runJs(`document.querySelector('[data-testid="miniplayer_container"] .slider').addEventListener('click', () => ipcRenderer.send('update_activity', true))
         const trackObserver = new MutationObserver(() => ipcRenderer.send('update_activity', false));
         trackObserver.observe(document.querySelector('.marquee-content > [data-testid="item_title"]'), { childList: true, subtree: true, characterData: true });
         const playObserver = new MutationObserver(() => ipcRenderer.send('update_activity', false));
         playObserver.observe(document.querySelector('.chakra-button__group > button[data-testid^="play_button_"]'), { attributes: true, childList: false, subtree: false });
         document.querySelector('.chakra-button__group > button[data-testid^="play_button_"]').addEventListener('click', () => ipcRenderer.send('update_activity', false));`);
  setThumbarButtons();
}

function refreshNavButtons() {
  if (win.isDestroyed()) return;
  const history = win.webContents.navigationHistory;
  // language=JavaScript
  const code = `(() => {
      const topbar = document.querySelector('.page-topbar');
      if (!topbar) return;
      let nav = document.getElementById('ddrpc-nav');
      if (!nav) {
        nav = document.createElement('div');
        nav.id = 'ddrpc-nav';
        nav.innerHTML = \`<style>
            #ddrpc-nav { display: flex; gap: 8px; margin-right: 16px; flex-shrink: 0; }
            #ddrpc-nav button { width: 32px; height: 32px; border-radius: 50%; display: flex; align-items: center;
              justify-content: center; color: inherit; background: rgba(255, 255, 255, 0.08); cursor: pointer; }
            #ddrpc-nav button:hover:not(:disabled) { background: rgba(255, 255, 255, 0.16); }
            #ddrpc-nav button:disabled { opacity: 0.3; cursor: default; }
            #ddrpc-nav svg { width: 20px; height: 20px; }
          </style>
          <button data-dir="back" aria-label="Back"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
            stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg></button>
          <button data-dir="forward" aria-label="Forward"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
            stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg></button>\`;
        nav.querySelector('[data-dir="back"]').addEventListener('click', () => ipcRenderer.send('nav_back'));
        nav.querySelector('[data-dir="forward"]').addEventListener('click', () => ipcRenderer.send('nav_forward'));
        topbar.prepend(nav);
      }
      nav.querySelector('[data-dir="back"]').disabled = ${!history.canGoBack()};
      nav.querySelector('[data-dir="forward"]').disabled = ${!history.canGoForward()};
    })()`;
  runJs(code).catch(() => undefined);
}

export async function showWindow() {
  win.show();
}

export async function setThumbarButtons() {
  const hasPreviousSong = await runJs('dzPlayer && !!dzPlayer.getPrevSong()');
  const hasNextSong = await runJs('dzPlayer && !!dzPlayer.getNextSong()');
  const isPlaying = await runJs('dzPlayer && dzPlayer.isPlaying()');

  const updated = win.setThumbarButtons([
    {
      icon: nativeImage.createFromPath(join(__dirname, '..', 'img', `previous${hasPreviousSong ? '' : '_inactive'}.png`)),
      click(){ runJs('dzPlayer.control.prevSong()'); }
    }, {
      icon: nativeImage.createFromPath(join(__dirname, '..', 'img', `${isPlaying ? 'pause' : 'play'}.png`)),
      click(){ runJs('dzPlayer.control.togglePause()'); }
    }, {
      icon: nativeImage.createFromPath(join(__dirname, '..', 'img', `next${hasNextSong ? '' : '_inactive'}.png`)),
      click(){ runJs('dzPlayer.control.nextSong()'); }
    }
  ]);
  if (updated) {
    log('Thumbnail Buttons', 'Updated buttons');
  } else {
    log('Thumbnail Buttons', 'Failed to update buttons');
  }
}

const UpdateReason = {
  MUSIC_CHANGED: 'music got changed',
  MUSIC_PAUSED: 'music got paused',
  MUSIC_PLAYED: 'music got played',
  MUSIC_TIME_CHANGED: 'current song time changed',
  MUSIC_NOT_RIGHT_TIME: 'song time wasn\'t the right one'
};

function takeRateToken(): boolean {
  const refills = Math.floor((Date.now() - rateLastRefill) / RATE_REFILL_MS);
  if (refills > 0) {
    rateTokens = Math.min(RATE_CAPACITY, rateTokens + refills);
    rateLastRefill += refills * RATE_REFILL_MS;
  }
  if (rateTokens < 1) return false;
  rateTokens--;
  return true;
}

// Skipping tracks fires a burst of events; only the state after the burst is worth sending.
function scheduleActivityUpdate(app: Electron.App, currentTimeChanged = false) {
  if (currentTimeChanged) pendingTimeChanged = true;
  clearTimeout(pendingUpdate);
  pendingUpdate = setTimeout(() => {
    pendingUpdate = undefined;
    const timeChanged = pendingTimeChanged;
    pendingTimeChanged = false;
    updateActivity(app, timeChanged);
  }, ACTIVITY_DEBOUNCE_MS);
}

async function updateActivity(app: Electron.App, currentTimeChanged: boolean) {
  const seq = ++updateSeq;
  const client = RPC.client;
  // language=JavaScript
  const code = `(() => {
      const currentSong = dzPlayer.getCurrentSong();
      const albumId = currentSong?.ALB_ID;
      const trackId = dzPlayer.getSongId() || dzPlayer.getRadioId();
      const radioType = dzPlayer.getRadioType();
      const playerType = dzPlayer.getPlayerType();
      const mediaType = dzPlayer.getMediaType();
      const isLivestreamRadio = playerType === 'radio' && radioType === 'livestream';
      const playerInfo = document.querySelector('[data-testid="miniplayer_container"] .marquee-content')?.textContent;
      const trackName = dzPlayer.getSongTitle() + (currentSong?.VERSION ? ' ' + currentSong?.VERSION : '') ||
                        currentSong?.LIVESTREAM_TITLE || currentSong?.EPISODE_TITLE || playerInfo;
      const albumName = (!isLivestreamRadio ? dzPlayer.getAlbumTitle() : currentSong.LIVESTREAM_TITLE) ||
                        currentSong?.SHOW_NAME || playerInfo;
      const artists = currentSong?.ARTISTS?.map(art => art.ART_NAME)?.join(', ') || dzPlayer.getArtistName() ||
                      currentSong?.SHOW_NAME || playerInfo?.split(' · ')?.[1];
      const firstArtistId = currentSong?.ART_ID;
      const playing = dzPlayer.isPlaying();
      const songTime = Math.floor(dzPlayer.getDuration() * 1000);
      const timeLeft = Math.floor(dzPlayer.getRemainingTime() * 1000);
      const cover = currentSong?.LIVESTREAM_IMAGE_MD5 || currentSong?.EPISODE_IMAGE_MD5 ||
                    currentSong?.SHOW_ART_MD5 || dzPlayer.getCover();
      let coverType = 'misc';
      if (mediaType === 'song') coverType = 'cover';
      if (mediaType === 'episode') coverType = 'talk';
      const coverUrl = \`https://e-cdns-images.dzcdn.net/images/\${coverType}/\${cover}/256x256-000000-80-0-0.jpg\`;
      return JSON.stringify({
        albumId, trackId, mediaType, playerType, trackName, albumName, artists, playing, songTime, timeLeft, coverUrl,
        isLivestreamRadio, firstArtistId
      });
    })()`;
  const r = await runJs(code).catch(() => null);
  if (!r || seq !== updateSeq) return;
  const result: JSResult = JSON.parse(r);

  // The duration is part of the key because Deezer reports 0 until the track has loaded.
  const desiredKey = result.playing ? `${result.trackId}|${result.trackName}|${result.songTime}` : CLEARED_ACTIVITY;
  if (desiredKey === sentKey && !currentTimeChanged) return;
  if (sendInFlight || !client.isConnected || !takeRateToken()) {
    if (currentTimeChanged) pendingTimeChanged = true;
    return;
  }

  let reason: string;
  if (!result.playing) reason = UpdateReason.MUSIC_PAUSED;
  else if (sentKey === CLEARED_ACTIVITY) reason = UpdateReason.MUSIC_PLAYED;
  else if (currentTimeChanged) reason = UpdateReason.MUSIC_TIME_CHANGED;
  else if (sentKey.startsWith(`${result.trackId}|${result.trackName}|`)) reason = UpdateReason.MUSIC_NOT_RIGHT_TIME;
  else reason = UpdateReason.MUSIC_CHANGED;
  log('Activity', 'Updating because', reason);
  setThumbarButtons();

  sendInFlight = true;
  const sent = await setActivity({
    client,
    albumId: result.albumId,
    firstArtistId: result.firstArtistId,
    timeLeft: result.timeLeft,
    app,
    trackId: result.trackId,
    trackTitle: result.trackName,
    trackArtists: result.playerType === 'mod' && !result.artists ? 'Unknown' : result.artists || result.playerType.replace(result.playerType[0], result.playerType[0].toUpperCase()),
    albumCover: result.coverUrl || '',
    albumTitle: result.albumName || result.trackName,
    playing: result.playing,
    type: result.mediaType,
    songTime: result.songTime,
  }).then(() => true).catch((reason) => {
    log('Activity', 'Update failed, retrying:', reason?.toString() ?? 'Unknown error');
    return false;
  });
  sendInFlight = false;

  if (sent) {
    sentKey = desiredKey;
    log('Activity', 'Updated');
  } else if (currentTimeChanged) {
    pendingTimeChanged = true;
  }
}

interface JSResult {
  songTime: number,
  timeLeft: number,
  trackName: string,
  albumId: number,
  playing: boolean,
  coverUrl?: string,
  playerType: 'track' | 'radio' | 'ad' | 'mod',
  artists: string,
  albumName: string,
  isLivestreamRadio: boolean,
  mediaType: string,
  trackId: string,
  firstArtistId: string;
}
