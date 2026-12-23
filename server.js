'use strict';
/* =====================================================================
   CONFIGURATION - edit this block to match your show file
   ===================================================================== */
const XR18_IP    = process.env.XR18_IP || '';  // the mixer's IP address. On the tablet:  deck 192.168.1.50
const XR18_PORT  = Number(process.env.XR18_PORT) || 10024;
const WEB_PORT   = Number(process.env.PORT) || 3000;

// Channels 1-16, left to right. The mixer's own channel name is shown if it has one.
const DRUMS = '#4da3ff', VOX = '#35d07f', GTR = '#ff8a3d', BASS = '#b98cff', SPARE = '#8a949d';
const CHANNELS = [
  ['Kick', DRUMS], ['Tom 1', DRUMS], ['Tom 2', DRUMS], ['Flr Tom', DRUMS], ['Snare', DRUMS],
  ['Vox 1', VOX], ['Vox 2', VOX], ['Vox 3', VOX], ['Vox 4', VOX],
  ['Lead Gtr', GTR], ['Rhy Gtr', GTR], ['Bass', BASS],
  ['Ch 13', SPARE], ['Ch 14', SPARE], ['Ch 15', SPARE], ['Ch 16', SPARE],
];
const SUB_BUSES      = [6];      // Buses 1-5 are monitors. Never list a monitor bus here.

// Mute group buttons: name and the channels each one mutes.
const MUTE_GROUPS = {
  all:         ['ALL', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]],
  drums:       ['DRUMS', [1, 2, 3, 4, 5]],
  instruments: ['INSTRUMENTS', [10, 11, 12]],
};

// BREAK mutes the channels listed, then fades in the music on the mixer's aux input (17/18).
const BREAK_CHANNELS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
const BREAK_IN_MS = 3000, BREAK_OUT_MS = 2000;
const BREAK_LEVEL = 0.375; // music level until you set one: -20 dB. After that the last break's level is used

// Mix buttons on the deck, in order. Names come from the mixer; these are the fallbacks.
const MIX_BUSES = { 1: 'Vox 1 Mon', 2: 'Vox 2 Mon', 3: 'Vox 3 Mon', 4: 'Vox 4 Mon', 5: 'Drum Mon', 6: 'Sub' };

// MORE ME: each tap turns one channel up in one monitor mix, and holding it puts the level back.
// The house mix is not touched. ch is your channel, bus is your monitor (1-5, never the sub).
const MORE_ME = { ch: 12, bus: 3, stepDb: 2, steps: 3 }; // at most steps x stepDb louder than where you started

// Tap tempo always shows and flashes the BPM. To ALSO set a delay time on the mixer,
// run with LOG_FX=1, move the delay time in Mixing Station, and copy what is printed.
const TAP_DELAY = {
  enabled: false,
  fxSlot: 1,        // FX slot 1-4 holding the delay
  param: 2,         // parameter number of its delay time
  fxType: null,     // type number printed by LOG_FX. Nothing is sent if the slot holds another effect
  minMs: 1,         // delay time when the parameter is 0.0
  maxMs: 3000,      // delay time when the parameter is 1.0
};
const LOG_FX = process.env.LOG_FX === '1';

// Which mute buttons are on is saved here, so a restart or crash does not forget. It is outside
// the app folder so updates keep it too. Older than REMEMBER_HOURS means another gig: ignored.
const STATE_FILE = process.env.DECK_STATE || require('path').join(require('os').homedir(), '.xr18-deck-state.json');
const REMEMBER_HOURS = 12;
/* ===================================================================== */

if (!XR18_IP) {
  console.error('Which mixer? Start with its address, for example:  deck 192.168.1.50  (or set XR18_IP)');
  process.exit(1);
}

const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const osc = require('./osc');

const XREMOTE_MS  = 8000;   // the mixer drops /xremote subscribers after 10 s
const POLL_MS     = 2000;   // heartbeat query, so a dead link shows up quickly
const RESYNC_MS   = 10000;  // full re-read, repairs anything lost over UDP
const QUERY_GAP_MS = 5;
const OFFLINE_MS  = 6000;
const SETTLE_MS   = 200;    // ignore replies that may predate our own write

// ---------- Address map ----------
const pad2 = (n) => String(n).padStart(2, '0');

const STRIPS = {}; // the on-screen faders
CHANNELS.forEach(([label, color], i) => {
  const base = `/ch/${pad2(i + 1)}`;
  STRIPS[`ch${i + 1}`] = {
    label, color, eq: `ch${i + 1}`, name: `${base}/config/name`, fader: [`${base}/mix/fader`], on: [`${base}/mix/on`],
  };
});
STRIPS.sub = {
  label: 'Sub',
  color: '#ff7ab8',
  eq: `bus${SUB_BUSES[0]}`,
  fader: SUB_BUSES.map((b) => `/bus/${b}/mix/fader`),
  on: SUB_BUSES.map((b) => `/bus/${b}/mix/on`),
};
STRIPS.music = {
  label: 'Music', color: '#d4e157', name: '/rtn/aux/config/name', fader: ['/rtn/aux/mix/fader'], on: ['/rtn/aux/mix/on'],
};
STRIPS.lr = { label: 'Main LR', eq: 'lr', fader: ['/lr/mix/fader'], on: ['/lr/mix/on'] };

const MIXES = {}; // send number -> its master and the 16 channel sends feeding it
for (const [bus, label] of Object.entries(MIX_BUSES)) {
  MIXES[bus] = {
    label,
    eq: `bus${bus}`,
    name: `/bus/${bus}/config/name`,
    fader: [`/bus/${bus}/mix/fader`],
    on: [`/bus/${bus}/mix/on`],
    sends: CHANNELS.map((_, i) => `/ch/${pad2(i + 1)}/mix/${pad2(bus)}/level`),
  };
}
// Sends 7-10 feed effects 1-4. Their master is the FX return: how loud the effect is in the house.
for (let n = 1; n <= 4; n++) {
  MIXES[6 + n] = {
    label: `FX ${n}`,
    fx: n,
    fader: [`/rtn/${n}/mix/fader`],
    on: [`/rtn/${n}/mix/on`],
    sends: CHANNELS.map((_, i) => `/ch/${pad2(i + 1)}/mix/${pad2(6 + n)}/level`),
  };
}
// Everything with an EQ screen. source is its number on the mixer's analyser.
const EQS = { lr: { root: '/lr/eq', bands: 6, source: 31, mode: true } };
CHANNELS.forEach((_, i) => { EQS[`ch${i + 1}`] = { root: `/ch/${pad2(i + 1)}/eq`, bands: 4, source: i, hp: `/ch/${pad2(i + 1)}/preamp` }; });
for (let b = 1; b <= 6; b++) EQS[`bus${b}`] = { root: `/bus/${b}/eq`, bands: 6, source: 20 + b, mode: true };
for (const e of Object.values(EQS)) {
  e.on = `${e.root}/on`;
  if (e.mode) e.mode = `${e.root}/mode`; // 0 = parametric, anything else is the graphic EQ
  e.band = Array.from({ length: e.bands }, (_, i) => Object.fromEntries(
    ['type', 'f', 'g', 'q'].map((k) => [k, `${e.root}/${i + 1}/${k}`])));
  // Channels have their own HP filter. Everything else uses its first EQ band for HP, and LP is
  // always the last band, switched to a cut while the filter is on.
  e.hp = e.hp && { on: `${e.hp}/hpon`, f: `${e.hp}/hpf` };
  e.addresses = [e.on, ...(e.mode ? [e.mode] : []), ...(e.hp ? [e.hp.on, e.hp.f] : []), ...e.band.flatMap((b) => Object.values(b))];
}

const LOW_CUT = 0, HIGH_CUT = 5; // EQ band types
// Filters start where they hardly change the sound (40 Hz and 15 kHz), then you drag them in.
const HP_START = Math.log(2) / Math.log(20), HP_BAND_START = Math.log(2) / Math.log(1000);
const LP_BAND_START = Math.log(750) / Math.log(1000);
const bandBefore = new Map(); // band's type address -> its settings before a filter took it over

const FX_ON = [1, 2, 3, 4].map((n) => `/rtn/${n}/mix/on`);
const RTA_SOURCE = '/-stat/rta/source';
const RTA_LR = 31;                 // analyser source number for Main LR
const RTA_METER = '/meters/4';      // 100 analyser bands
const CHANNEL_METER = '/meters/1';  // 40 levels, in the order below. All are before the fader except Main LR
const LEVEL_AT = {
  ch: (n) => [n - 1],                    // channels 1-16
  aux: [16, 17],                         // left, right
  rtn: (n) => [16 + 2 * n, 17 + 2 * n],  // FX returns 1-4, left and right
  bus: (n) => [25 + n],                  // buses 1-6
  lr: [36, 37],
};
const FX_TYPE = `/fx/${TAP_DELAY.fxSlot}/type`;

const watched = new Set([...FX_ON, RTA_SOURCE]);
for (const s of [...Object.values(STRIPS), ...Object.values(MIXES)]) {
  [...s.fader, ...s.on, ...(s.sends || [])].forEach((a) => watched.add(a));
  if (s.name) watched.add(s.name);
}
if (TAP_DELAY.enabled) watched.add(FX_TYPE);

// ---------- State ----------
const values = new Map();       // OSC address -> last known value
const lastWrite = new Map();    // OSC address -> time of our last write
const verifyTimers = new Map();
let online = false;
let lastHeard = 0;
let fxRestore = null;           // FX returns that were live before ALL FX MUTE
let tempo = null;               // { bpm, ms }
const pendingOn = new Map();    // mute address -> { value, left }, until the mixer confirms it
const eqWatched = new Set();    // EQ addresses, followed only while an EQ screen is open
let channelLevels = [];         // dBFS, channels 1-16
let otherLevels = {};           // dBFS for the Music, Sub and Main LR faders, and each mix's master

// ---------- Mixer link ----------
const udp = dgram.createSocket('udp4');
const send = (...args) => udp.send(osc.encode(...args), XR18_PORT, XR18_IP, (err) => {
  if (err && online) console.error('UDP send failed:', err.message);
});
const query = (address) => send(address);
// Meter subscriptions lapse after 10 s, so they are renewed along with /xremote.
const subscribeMeters = () => {
  if (wss.clients.size) [RTA_METER, CHANNEL_METER].forEach((m) => send('/meters', 's', m));
};
// The XR18 drops queries that arrive in a burst, so space them out.
const queryAll = (addresses) => addresses.forEach((a, i) => setTimeout(query, i * QUERY_GAP_MS, a));
const following = () => [...watched, ...eqWatched];
const resync = () => queryAll(following());
const queryMissing = () => queryAll(following().filter((a) => !values.has(a)));

/** Set a mixer value, then read it back: UDP can drop packets, and the XR18 does not echo to us. */
function write(address, type, value) {
  send(address, type, value);
  values.set(address, value);
  lastWrite.set(address, Date.now());
  clearTimeout(verifyTimers.get(address));
  verifyTimers.set(address, setTimeout(() => query(address), SETTLE_MS + 50));
  scheduleBroadcast();
}

// Mutes go out one at a time, because the mixer can drop packets sent in a burst, and each
// one is checked and re-sent if it did not arrive.
// While the mixer is silent (Wi-Fi dropout) the tries are not used up, for up to 30 s.
const PENDING_MS = 30000;
// Meters arrive 20 times a second while a deck is open, so silence shows up quickly.
const hearing = () => Date.now() - lastHeard < (wss.clients.size ? 300 : 3000);
const onQueue = [];
let onTimer = null;
function drainOn() {
  const address = onQueue.shift();
  onTimer = address ? setTimeout(drainOn, QUERY_GAP_MS) : null;
  const p = address && pendingOn.get(address);
  if (!p) return;
  send(address, 'i', p.value);
  lastWrite.set(address, Date.now());
  clearTimeout(verifyTimers.get(address));
  verifyTimers.set(address, setTimeout(checkOn, SETTLE_MS + 50, address));
}
function checkOn(address) {
  const p = pendingOn.get(address);
  if (!p) return;
  if (hearing()) p.left--;
  if (p.left < 0 || Date.now() - p.at > PENDING_MS) { pendingOn.delete(address); return; }
  query(address);
  verifyTimers.set(address, setTimeout(checkOn, SETTLE_MS + 50, address));
}
function setOn(addresses, on) {
  for (const a of addresses) {
    values.set(a, on ? 1 : 0);
    lastWrite.set(a, Date.now());
    pendingOn.set(a, { value: on ? 1 : 0, left: 10, at: Date.now() });
    onQueue.push(a);
    if (on) wentLive(a);
  }
  if (!onTimer) drainOn();
  scheduleBroadcast();
}

// ---------- Mute groups ----------
// held = the channels this group muted, so only those come back. null = group is off.
const GROUPS = Object.fromEntries(Object.entries({
  ...MUTE_GROUPS, break: ['BREAK', BREAK_CHANNELS],
}).map(([id, [label, chs]]) => [id, {
  label, chs, on: chs.map((ch) => STRIPS[`ch${ch}`].on[0]), held: null,
}]));
const heldElsewhere = (g, a) => Object.values(GROUPS).some((o) => o !== g && o.held?.has(a));

/** A channel was unmuted some other way: no group should touch it again. */
function wentLive(address) {
  for (const g of Object.values(GROUPS)) g.held?.delete(address);
  dropEmptyGroups();
}
function dropEmptyGroups() {
  for (const g of Object.values(GROUPS)) {
    if (g.held?.size === 0 && !g.on.some((a) => heldElsewhere(g, a))) g.held = null;
  }
}
function setGroup(g, muted) {
  if (muted === !!g.held) return;
  if (muted) {
    const live = g.on.filter((a) => known(a) === 1);
    if (!live.length && !g.on.some((a) => heldElsewhere(g, a))) return; // nothing to mute
    g.held = new Set(live);
    setOn(live, false);
    scheduleBroadcast();
    return;
  }
  const back = [];
  for (const a of g.held) {
    // Still covered by another group that is on: hand it over instead of unmuting it.
    const other = Object.values(GROUPS).find((o) => o !== g && o.held && o.on.includes(a));
    if (other) other.held.add(a); else back.push(a);
  }
  g.held = null;
  setOn(back, true);
}
/** Every channel is muted but no group is keeping track of them, e.g. they were muted in
    Mixing Station. Only then may a group button unmute channels it did not mute itself. */
const canUnmuteAll = (g) => !g.held && !breakState && g.on.every((a) => values.get(a) === 0)
  && !Object.values(GROUPS).some((o) => o.held && o.on.some((a) => g.on.includes(a)));

// ---------- Break music ----------
const MUSIC = STRIPS.music.fader[0];
const FADE_STEP_MS = 50, NEARLY_OFF = 0.05;
let breakState = null;          // null, 'on', or 'ending' while the music fades before the band returns
let musicLevel = BREAK_LEVEL;
let fade = null;
let fadeCut = false;            // the deck stopped mid-fade: the music fader is not at a level anyone chose
function stopFade() { clearInterval(fade); fade = null; }
function fadeMusic(to, ms, done) {
  stopFade();
  const from = known(MUSIC);
  let gone = 0, last = Date.now(), extra = 0;
  fade = setInterval(() => {
    const now = Date.now();
    const heard = hearing();
    if (heard) gone += now - last; // pauses while the mixer is away
    last = now;
    if (!heard) return;
    write(MUSIC, 'f', from + (to - from) * Math.min(1, gone / ms));
    if (gone < ms) return;
    if (extra++ === 0) done?.();
    else if (extra > 10) stopFade(); // the last value keeps going out for half a second in case some are lost
  }, FADE_STEP_MS);
}
function startBreak() {
  if (breakState === 'on') return;
  if (!breakState) {
    const now = known(MUSIC);
    if (now > NEARLY_OFF) musicLevel = now; // music already up: keep it there
    setGroup(GROUPS.break, true);
    setOn(STRIPS.music.on, true);
  }
  breakState = 'on';
  fadeCut = false;
  fadeMusic(musicLevel, BREAK_IN_MS);
}
/** Once faded out, so a song or phone noise on the aux input cannot reach the house mid-set. */
const muteMusic = () => setOn(STRIPS.music.on, false);
function endBreak() {
  if (breakState !== 'on') return;
  if (fade) { // tapped by mistake: bring the band straight back
    breakState = null;
    setGroup(GROUPS.break, false);
    fadeMusic(0, BREAK_OUT_MS / 4, muteMusic);
    return;
  }
  if (known(MUSIC) > NEARLY_OFF && !fadeCut) musicLevel = known(MUSIC);
  breakState = 'ending';
  fadeMusic(0, BREAK_OUT_MS, () => { breakState = null; muteMusic(); setGroup(GROUPS.break, false); });
}

// ---------- Remembering across a restart ----------
// Restoring only lights the buttons again. It never changes the mixer: the first read of each
// channel goes through wentLive(), so anything unmuted while the deck was down is let go.
let lastSaved = null;
let breakUnchecked = false;     // a restored BREAK, until every channel it covers has been read
const remembered = () => ({
  mixer: XR18_IP,
  held: Object.fromEntries(Object.entries(GROUPS).filter(([, g]) => g.held).map(([id, g]) => [id, [...g.held]])),
  fx: fxRestore,
  break: breakState && { musicLevel, midFade: !!fade || fadeCut },
});
function saveState() {
  const state = remembered();
  const json = JSON.stringify(state);
  if (json === lastSaved) return;
  lastSaved = json;
  try {
    // Written beside it and swapped in, so a crash cannot leave half a file.
    fs.writeFileSync(`${STATE_FILE}.new`, JSON.stringify({ at: Date.now(), ...state }));
    fs.renameSync(`${STATE_FILE}.new`, STATE_FILE);
  } catch (err) {
    console.error('Could not save which mutes are on:', err.message);
  }
}
function restoreState() {
  let s;
  try { s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return; } // first run, or unreadable
  if (s?.mixer !== XR18_IP || !(Date.now() - s.at < REMEMBER_HOURS * 3600000)) return;
  const only = (list, allowed) => list.filter((a) => allowed.includes(a));
  for (const [id, g] of Object.entries(GROUPS)) {
    if (Array.isArray(s.held?.[id])) g.held = new Set(only(s.held[id], g.on));
  }
  dropEmptyGroups();
  if (Array.isArray(s.fx) && only(s.fx, FX_ON).length) fxRestore = only(s.fx, FX_ON);
  if (s.break) {
    // Also if it was already ending: the band is still muted, so one more tap finishes it.
    breakState = 'on';
    breakUnchecked = true;
    fadeCut = !!s.break.midFade;
    if (Number.isFinite(s.break.musicLevel)) musicLevel = Math.min(1, Math.max(0, s.break.musicLevel));
  }
  lastSaved = JSON.stringify(remembered());
}
/** The band was brought back some other way while the deck was down: that BREAK is over. */
function checkRestoredBreak() {
  const { on, held } = GROUPS.break;
  if (!breakUnchecked || !on.every((a) => values.has(a))) return;
  breakUnchecked = false;
  if (breakState === 'on' && !held && on.some((a) => values.get(a) === 1)) breakState = null;
}
restoreState();

// ---------- MORE ME ----------
const MORE_SEND = MIXES[MORE_ME.bus].sends[MORE_ME.ch - 1];
const MORE_MIN = 0.0625;        // -60 dB: below this the channel is not really in that monitor
const MORE_MATCH = 0.004;       // the mixer rounds send levels to 1/160
let moreStart = null;           // level before the first tap
// The mixer's fader law, both ways.
const toDb = (f) => (f >= 0.5 ? f * 40 - 30 : f >= 0.25 ? f * 80 - 50 : f >= 0.0625 ? f * 160 - 70 : f * 480 - 90);
const fromDb = (db) => clamp(db >= -10 ? (db + 30) / 40 : db >= -30 ? (db + 50) / 80 : db >= -60 ? (db + 70) / 160 : (db + 90) / 480);
/** Taps in effect, read from the level itself: a tap lost on the way to the mixer does not count,
    and a level set anywhere else (Mixing Station, the monitor's own faders) becomes the new start. */
function moreMe() {
  const now = values.get(MORE_SEND);
  if (now === undefined) return null;
  const levels = (start) => Array.from({ length: MORE_ME.steps + 1 }, (_, i) => (i ? fromDb(toDb(start) + i * MORE_ME.stepDb) : start));
  let start = moreStart ?? now;
  let taps = levels(start).findIndex((v) => Math.abs(v - now) < MORE_MATCH);
  if (taps < 0) { start = now; taps = 0; }
  const next = levels(start)[taps + 1];
  return { start, taps, next: next > now + MORE_MATCH ? next : null, off: now < MORE_MIN };
}

udp.on('message', (buf, from) => {
  if (from.address !== XR18_IP) return;
  const msg = osc.decode(buf);
  if (!msg) return;
  lastHeard = Date.now();
  if (!online) {
    online = true;
    console.log(`XR18 online at ${XR18_IP}`);
    send('/xremote');
    resync();
    subscribeMeters();
    write(RTA_SOURCE, 'i', RTA_LR); // display only, does not touch the sound
    scheduleBroadcast();
  }
  const { address, args: [value] } = msg;
  if (address === RTA_METER || address === CHANNEL_METER) return onMeters(address, value);
  if (LOG_FX && /^\/fx\/\d\/(type|par\/)/.test(address)) console.log('[FX]', address, value);
  if (!(watched.has(address) || eqWatched.has(address)) || value === undefined) return;
  if (Date.now() - (lastWrite.get(address) || 0) < SETTLE_MS) return;
  const pending = pendingOn.get(address);
  if (pending) {
    if (value !== pending.value && pending.left > 0) { // our mute got lost: send it again
      onQueue.push(address);
      if (!onTimer) drainOn();
      return;
    }
    pendingOn.delete(address);
  }
  if (values.get(address) === value) return;
  values.set(address, value);
  if (value === 1 && address.endsWith('/mix/on')) wentLive(address);
  checkRestoredBreak();

  // Someone else (e.g. Mixing Station) undid the FX mute: forget ours.
  if (fxRestore && value === 1 && FX_ON.includes(address)) fxRestore = null;
  scheduleBroadcast();
});
/** Meter blob: int32 count, then int16 values in 1/256 dB, all little-endian. */
function onMeters(address, blob) {
  if (!Buffer.isBuffer(blob)) return;
  const levels = [];
  for (let i = 4; i + 1 < blob.length; i += 2) levels.push(Math.round(blob.readInt16LE(i) / 256));
  if (address === CHANNEL_METER) {
    const level = (at) => Math.max(...at.map((i) => levels[i] ?? -128)); // the louder side of a stereo pair
    channelLevels = CHANNELS.map((_, i) => level(LEVEL_AT.ch(i + 1)));
    otherLevels = {
      music: level(LEVEL_AT.aux),
      sub: level(SUB_BUSES.flatMap(LEVEL_AT.bus)),
      lr: level(LEVEL_AT.lr),
      mixes: Object.fromEntries(Object.entries(MIXES).map(([bus, m]) => [
        bus, level(m.fx ? LEVEL_AT.rtn(m.fx) : LEVEL_AT.bus(Number(bus)))])),
    };
    return;
  }
  const msg = JSON.stringify({ type: 'meters', rta: levels, ch: channelLevels, ...otherLevels });
  for (const c of wss.clients) {
    // Meters are disposable: skip a frame rather than queue it behind a slow link.
    if (c.readyState === WebSocket.OPEN && c.bufferedAmount < 4096) c.send(msg);
  }
}
udp.on('error', (err) => {
  // Windows reports ECONNRESET when nothing is listening; the offline check covers that.
  if (err.code !== 'ECONNRESET') console.error('UDP error:', err.message);
});
udp.bind(() => {
  send('/xremote');
  resync();
  if (LOG_FX) [1, 2, 3, 4].forEach((n) => query(`/fx/${n}/type`));
});

setInterval(() => { send('/xremote'); subscribeMeters(); }, XREMOTE_MS);
setInterval(resync, RESYNC_MS);
setInterval(() => {
  query('/lr/mix/on');
  if (online) queryMissing();
  if (online && Date.now() - lastHeard > OFFLINE_MS) {
    online = false;
    console.warn('XR18 not responding');
  }
  broadcast(); // doubles as the browser's heartbeat
}, POLL_MS);

// ---------- Actions ----------
class Refused extends Error {}
const known = (address) => {
  const v = values.get(address);
  if (v === undefined) throw new Refused('Still reading the mixer, try again');
  return v;
};

const clamp = (v) => Math.min(1, Math.max(0, v));

/** Follow the EQs that have a screen open, and point the analyser at the latest one. */
function refreshEqs(latest) {
  const open = new Set([...wss.clients].map((c) => c.eq).filter(Boolean));
  const wanted = new Set([...open].flatMap((id) => EQS[id].addresses));
  for (const a of eqWatched) if (!wanted.has(a)) { eqWatched.delete(a); values.delete(a); }
  const added = [...wanted].filter((a) => !eqWatched.has(a));
  added.forEach((a) => eqWatched.add(a));
  queryAll(added);
  const source = latest ? EQS[latest].source : open.size ? EQS[[...open][0]].source : RTA_LR;
  if (online && values.get(RTA_SOURCE) !== source) write(RTA_SOURCE, 'i', source);
}

const actions = {
  fader({ id, value }) {
    if (!Object.hasOwn(STRIPS, id) || !Number.isFinite(value)) return;
    if (id === 'music') {
      if (breakState === 'ending') return; // let it finish, the band is coming back
      stopFade();
      fadeCut = false;
      if (breakState && value > NEARLY_OFF) musicLevel = clamp(value);
    }
    STRIPS[id].fader.forEach((a) => write(a, 'f', clamp(value)));
  },
  /** One channel's level in one monitor, sub or effect mix. ch is 1-16. */
  mixSend({ bus, ch, value }) {
    if (!Object.hasOwn(MIXES, bus) || !Number.isFinite(value)) return;
    const address = Number.isInteger(ch) && MIXES[bus].sends[ch - 1];
    if (address) write(address, 'f', clamp(value));
  },
  mixMaster({ bus, value }) {
    if (!Object.hasOwn(MIXES, bus) || !Number.isFinite(value)) return;
    write(MIXES[bus].fader[0], 'f', clamp(value));
  },
  mute({ id, muted }) {
    if (!Object.hasOwn(STRIPS, id) || typeof muted !== 'boolean') return;
    setOn(STRIPS[id].on, !muted);
  },
  eqOpen({ target }, ws) {
    if (!Object.hasOwn(EQS, target)) return;
    ws.eq = target;
    refreshEqs(target);
    scheduleBroadcast();
  },
  eqClose(_, ws) {
    ws.eq = null;
    refreshEqs();
  },
  /** Any of f (frequency), g (gain), q (width), each 0..1. band is 1-based. */
  eqBand({ target, band, ...set }) {
    const b = Object.hasOwn(EQS, target) && Number.isInteger(band) && EQS[target].band[band - 1];
    if (!b) return;
    if (Number.isInteger(set.bandType) && set.bandType >= LOW_CUT && set.bandType <= HIGH_CUT) write(b.type, 'i', set.bandType);
    for (const k of ['f', 'g', 'q']) if (Number.isFinite(set[k])) write(b[k], 'f', clamp(set[k]));
  },
  /** HP or LP: on/off, and for a channel's own HP its frequency (0..1 = 20-400 Hz). */
  eqFilter({ target, kind, on, f }) {
    if (!Object.hasOwn(EQS, target) || (kind !== 'hp' && kind !== 'lp')) return;
    const e = EQS[target];
    if (kind === 'hp' && e.hp) {
      if (Number.isFinite(f)) write(e.hp.f, 'f', clamp(f));
      if (typeof on !== 'boolean') return;
      if (on && f === undefined && known(e.hp.f) === 0) write(e.hp.f, 'f', HP_START);
      write(e.hp.on, 'i', on ? 1 : 0);
      return;
    }
    if (typeof on !== 'boolean') return;
    const lp = kind === 'lp', b = e.band[lp ? e.bands - 1 : 0], cut = lp ? HIGH_CUT : LOW_CUT;
    const now = { type: known(b.type), f: known(b.f), g: known(b.g) };
    if (on === (now.type === cut)) return;
    let next = { type: cut, f: lp ? LP_BAND_START : HP_BAND_START, g: now.g };
    if (on) bandBefore.set(b.type, now);
    else {
      next = bandBefore.get(b.type) || (lp ? { type: 4, f: 0.9, g: 0.5 } : { type: 1, f: 0.2, g: 0.5 });
      bandBefore.delete(b.type);
    }
    write(b.f, 'f', next.f);
    if (next.g !== now.g) write(b.g, 'f', next.g);
    write(b.type, 'i', next.type);
  },
  eqOn({ target, on }) {
    if (Object.hasOwn(EQS, target) && typeof on === 'boolean') write(EQS[target].on, 'i', on ? 1 : 0);
  },
  rtaMain() { write(RTA_SOURCE, 'i', RTA_LR); },
  break({ on }) {
    if (on === true) startBreak();
    else if (on === false) endBreak();
  },
  groupMute({ group, muted }) {
    if (Object.hasOwn(MUTE_GROUPS, group) && typeof muted === 'boolean') setGroup(GROUPS[group], muted);
  },
  // Separate from groupMute, so a late or repeated "group off" can never unmute everything.
  groupUnmuteAll({ group }) {
    if (Object.hasOwn(MUTE_GROUPS, group) && canUnmuteAll(GROUPS[group])) setOn(GROUPS[group].on, true);
  },
  moreMe() {
    known(MORE_SEND);
    const m = moreMe();
    if (m.off) throw new Refused('Your channel is off in this monitor. Bring it up there first');
    if (m.next === null) return;
    moreStart = m.start;
    write(MORE_SEND, 'f', m.next);
  },
  moreMeReset() {
    known(MORE_SEND);
    const m = moreMe();
    if (m.taps) write(MORE_SEND, 'f', m.start);
  },
  fxMute({ muted }) {
    if (typeof muted !== 'boolean') return;
    if (muted) {
      const live = FX_ON.filter((a) => known(a) === 1);
      if (live.length) fxRestore = live;
      setOn(FX_ON, false);
    } else {
      // Bring back only what we muted, so a return you had parked stays parked.
      const addresses = fxRestore || FX_ON;
      fxRestore = null;
      setOn(addresses, true);
    }
  },
  tempo({ bpm }) {
    if (!Number.isFinite(bpm) || bpm < 30 || bpm > 300) return;
    const ms = 60000 / bpm;
    tempo = { bpm, ms };
    scheduleBroadcast();
    const d = TAP_DELAY;
    if (!d.enabled || !online) return;
    if (d.fxType === null || values.get(FX_TYPE) !== d.fxType) {
      throw new Refused(`FX ${d.fxSlot} is not the configured delay`);
    }
    const f = Math.min(1, Math.max(0, (ms - d.minMs) / (d.maxMs - d.minMs)));
    send(`/fx/${d.fxSlot}/par/${pad2(d.param)}`, 'f', f);
  },
};

// ---------- Browser link ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 4096 });

function view(s) {
  const fader = values.get(s.fader[0]);
  const ons = s.on.map((a) => values.get(a));
  return {
    label: (s.name && values.get(s.name)) || s.label,
    eq: s.eq,
    color: s.color,
    fader: fader ?? null,
    muted: ons.includes(undefined) ? null : ons.every((v) => v === 0),
  };
}

function snapshot() {
  const fx = FX_ON.map((a) => values.get(a));
  return JSON.stringify({
    type: 'state',
    online,
    strips: Object.fromEntries(Object.entries(STRIPS).map(([id, s]) => [id, view(s)])),
    mixes: Object.fromEntries(Object.entries(MIXES).map(([bus, m]) => [bus, {
      ...view(m), fx: m.fx, sends: m.sends.map((a) => values.get(a) ?? null),
    }])),
    break: breakState,
    more: moreView(),
    rtaSource: values.get(RTA_SOURCE) ?? null,
    rtaMain: RTA_LR,
    fxMuted: fx.includes(undefined) ? null : fx.filter((v) => v === 0).length,
    groups: Object.fromEntries(Object.entries(GROUPS).map(([id, g]) => {
      const ons = g.on.map((a) => values.get(a));
      return [id, {
        label: g.label, on: !!g.held, held: g.held?.size ?? 0, canUnmuteAll: canUnmuteAll(g),
        live: ons.includes(undefined) ? null : ons.filter((v) => v === 1).length,
      }];
    })),
    tempo,
  });
}
function moreView() {
  const m = moreMe();
  return {
    mix: view(MIXES[MORE_ME.bus]).label,
    channel: view(STRIPS[`ch${MORE_ME.ch}`]).label,
    db: m && m.taps * MORE_ME.stepDb,
    max: !!m && m.next === null,
    off: !!m && m.off,
  };
}
function eqSnapshot(id) {
  const e = EQS[id];
  return JSON.stringify({
    type: 'eq',
    target: id,
    source: e.source,
    ready: e.addresses.every((a) => values.has(a)),
    on: values.get(e.on) === 1,
    hp: e.hp ? { on: values.get(e.hp.on) === 1, f: values.get(e.hp.f) } : null,
    graphic: !!e.mode && !!values.get(e.mode),
    bands: e.band.map((b) => Object.fromEntries(Object.entries(b).map(([k, a]) => [k, values.get(a)]))),
  });
}
function broadcast() {
  saveState();
  const msg = snapshot();
  for (const c of wss.clients) {
    if (c.readyState !== WebSocket.OPEN) continue;
    c.send(msg);
    if (c.eq) c.send(eqSnapshot(c.eq));
  }
}
let broadcastTimer = null;
function scheduleBroadcast() {
  broadcastTimer ??= setTimeout(() => { broadcastTimer = null; broadcast(); }, 25);
}

wss.on('connection', (ws) => {
  ws.on('error', () => {});
  ws.on('close', () => { if (ws.eq) refreshEqs(); });
  ws.send(snapshot());
  subscribeMeters();
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || !Object.hasOwn(actions, msg.type)) return;
    try {
      if (!online && msg.type !== 'tempo' && msg.type !== 'eqClose') throw new Refused('Mixer is offline');
      actions[msg.type](msg, ws);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      ws.send(JSON.stringify({ type: 'error', message: err.message }));
    }
  });
});

wss.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE'
    ? `Port ${WEB_PORT} is already in use. Is the deck already running?` : err);
  process.exit(1);
});
server.listen(WEB_PORT, () => {
  console.log(`Looking for XR18 at ${XR18_IP}:${XR18_PORT}`);
  console.log('Open the deck at:');
  console.log(`  http://localhost:${WEB_PORT}`);
  let networks = {};
  try { networks = os.networkInterfaces(); } catch { /* Android 11+ blocks this; localhost still works */ }
  for (const list of Object.values(networks)) {
    for (const n of list) if (n.family === 'IPv4' && !n.internal) console.log(`  http://${n.address}:${WEB_PORT}`);
  }
});
