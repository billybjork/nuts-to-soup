// nts tui: a full-screen player. It shows what the side panel shows, from the
// same view module, and updates from the extension's state changes as they
// arrive. The only timer redraws the position while something plays. In a
// terminal with kitty graphics it shows covers, a small turntable and a
// timeline (views.js); elsewhere, the same views in text.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { render, Box, Text, useInput, useApp, useWindowSize } from 'ink';
import htm from 'htm';
import { connect } from './client.js';
import { socketPath } from './paths.js';
import { buildProfile } from '../lib/rank.js';
import { NTS } from '../lib/nts.js';
import { ago, fmtDate, isPlaying, nowView, queueCards, queuedCount, hostsView } from '../lib/view.js';
import { detect, Gfx, GfxProvider, useGfx } from './graphics.js';
import { onKey, BUTTONS, MENU } from './keys.js';
import { hookMouse, useWheel, Hit } from './mouse.js';
import {
  Act,
  Tabs,
  Now,
  List,
  queueItems,
  trackItems,
  QueuePreview,
  TrackPreview,
  HostGrid,
  hostGrid,
  previewWidth,
  HEADER_ROWS,
} from './views.js';

const ui = htm.bind(React.createElement);
// Ink's instances by stdout, to start its frames afresh after a resize. Not
// part of its API: without it, redrawOnResize() only holds the screen.
const inks = await import(new URL('./node_modules/ink/build/instances.js', import.meta.url))
  .then((m) => m.default)
  .catch(() => null);
const BSU = '\x1b[?2026h';
const ESU = '\x1b[?2026l';

// Hosts without graphics: the list the TUI always had.
function hostLines(s, focus, active, act) {
  const { shows, genres } = hostsView(s, buildProfile(s));
  const head = (text) => ({ key: text, el: ui`<${Text} key=${text} bold> ${text}<//>` });
  return [
    head(`Following (${shows.length})`),
    ...shows.map((h, i) => ({
      key: h.alias,
      focusable: true,
      el: ui`<${Hit} key=${h.alias} on=${(e) => act({ type: 'host', i }, e)}>
        <${Text} wrap="truncate-end" inverse=${active && i === focus}>
          ${active && i === focus ? '›' : ' '} ${h.name}<${Text} dimColor>${'  '}${fmtDate(h.last)}<//>
        <//>
      <//>`,
    })),
    head('Your sound'),
    {
      key: 'genres',
      el: ui`<${Text} key="genres" wrap="truncate-end" dimColor>
        ${' '}${genres.join(' · ') || 'Builds up as you save, finish and queue episodes.'}
      <//>`,
    },
    {
      key: 'synced',
      el: ui`<${Text} key="synced" dimColor>
        ${' '}Synced from My NTS ${ago(s.follows.syncedAt)}${s.syncError ? ` · ${s.syncError}` : ''}
      <//>`,
    },
  ];
}

// Opens a page in the browser. The harness passes its own, so a scripted click
// never opens a real tab.
const openUrl = (url, done) => execFile('open', [url], done);

export function App({ initial, opener = openUrl }) {
  const { exit } = useApp();
  const gfx = useGfx();
  const { columns, rows } = useWindowSize();
  const [client, setClient] = useState(initial);
  const [s, setS] = useState(initial.state);
  const [online, setOnline] = useState(true);
  const [view, setView] = useState('queue');
  const [focus, setFocus] = useState(0);
  // The header's buttons have focus when the TUI opens, on play/pause.
  const [zone, setZone] = useState('transport');
  const [button, setButton] = useState(0);
  const [menu, setMenu] = useState(null); // the open queue menu's choice
  const [dense, setDense] = useState(false);
  const [toast, setToast] = useState(null);
  const [seek, setSeek] = useState(null); // a jump the NTS tab hasn't reported back yet
  const [, setTick] = useState(0);

  // State from the extension, as it changes.
  useEffect(() => {
    const onState = (next) => setS(next);
    const onClose = () => setOnline(false);
    client.on('state', onState);
    client.on('close', onClose);
    return () => {
      client.off('state', onState);
      client.off('close', onClose);
    };
  }, [client]);
  useEffect(() => () => client.close(), [client]);

  // Chrome quit: pick up again when the host's socket comes back.
  useEffect(() => {
    if (online) return;
    let trying = false;
    let watcher;
    const retry = async () => {
      if (trying) return;
      trying = true;
      try {
        const c = await connect({ launch: false });
        setS(await c.subscribe());
        setClient(c);
        setOnline(true);
      } catch {}
      trying = false;
    };
    try {
      watcher = fs.watch(path.dirname(socketPath()), retry);
    } catch {}
    return () => watcher?.close();
  }, [online]);

  // Redraw the position each second while playing.
  const playing = isPlaying(s?.now);
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [playing]);

  // Images no view has shown for a few renders are freed.
  useEffect(() => gfx?.sweep());

  // Messages clear after a few seconds, except the one asking you to press
  // play in the NTS tab, which stays until something plays.
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!toast || waiting) return;
    const timer = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(timer);
  }, [toast, waiting]);
  useEffect(() => {
    if (!waiting || !playing) return;
    setWaiting(false);
    setToast(null);
  }, [waiting, playing]);

  const cards = useMemo(() => (s ? queueCards(s) : []), [s]);
  const v = s && nowView(s, seek);

  // Layout: tabs, a gap, the header, a gap, the view, the keys.
  const header = gfx ? HEADER_ROWS : 3;
  const height = Math.max(1, rows - header - 4);
  const pw = previewWidth(columns);
  const grid = gfx && view === 'hosts' ? hostGrid(gfx, columns, height) : null;

  let items = [];
  let focusable = [];
  let tracks = [];
  const active = zone === 'list';
  if (s && view === 'queue') {
    items = queueItems({ gfx, s, cards, focus, dense, active, menu });
    focusable = items;
  } else if (s && view === 'tracks') {
    const t = trackItems({ gfx, s, focus, active });
    items = t.items;
    tracks = t.focusable;
    focusable = tracks;
  } else if (s && view === 'hosts') {
    if (grid) focusable = hostsView(s, buildProfile(s)).shows;
    else {
      items = hostLines(s, focus, active, (t, e) => act(t, e));
      focusable = items.filter((l) => l.focusable);
    }
  }
  const n = focusable.length;
  const at =
    view === 'tracks'
      ? (tracks[Math.min(focus, n - 1)]?.index ?? 0)
      : view === 'hosts' && !grid
        ? Math.max(0, items.indexOf(focusable[Math.min(focus, n - 1)]))
        : Math.min(focus, Math.max(0, n - 1));

  // Keep focus on the list as it shrinks (a card played, removed or skipped).
  useEffect(() => {
    if (focus > 0 && focus >= n) setFocus(Math.max(0, n - 1));
  }, [focus, n]);
  // A menu belongs to the card it opened on: it closes if the queue moves
  // that card away.
  const focusedKey = view === 'queue' ? cards[focus]?.key : null;
  const menuOn = useRef(null);
  useEffect(() => {
    if (menu == null) menuOn.current = null;
    else if (menuOn.current == null) menuOn.current = focusedKey;
    else if (menuOn.current !== focusedKey) setMenu(null);
  }, [menu, focusedKey]);

  // Sends a command and reports how it went, as the panel does.
  async function run(msg) {
    const starting = ['play', 'jump', 'skip'].includes(msg.type) || msg.play === true;
    const slow = starting && setTimeout(() => setToast('Loading in your NTS tab…'), 400);
    setWaiting(false);
    try {
      const value = await client.request(msg);
      if (value?.empty) setToast('Queue is empty');
      else if (value?.started === false) {
        setToast("Switched to the NTS tab. Press play there if it hasn't started");
        setWaiting(true);
      } else if (starting) setToast(null);
      return value;
    } catch (error) {
      setSeek(null);
      setToast(error.message);
    } finally {
      clearTimeout(slow);
    }
  }

  function nextTrack() {
    if (!v) return;
    if (!v.ep.tracks?.length) return setToast('No tracklist for this episode');
    if (!v.next) return setToast("That's the last listed track");
    setSeek({ alias: v.alias, pos: v.next.offset, at: Date.now() });
    run({ type: 'jump', alias: v.alias, path: v.ep.path, offset: v.next.offset });
  }

  // Opening the player starts playing, unless something already is.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !s || !online) return;
    started.current = true;
    if (!isPlaying(s.now)) run({ type: 'toggle', play: true });
  });

  // A page on nts.live for what was clicked or has focus, in the browser.
  function urlFor(t) {
    let path;
    if (t.type === 'now' || t.type === 'button') path = v?.ep.path;
    else if (t.type === 'card') path = cards[t.i]?.ep.path;
    else if (t.type === 'track') path = tracks[t.i]?.track.path;
    else if (t.type === 'url') path = t.path;
    else if (t.type === 'host') {
      const h = hostsView(s, buildProfile(s)).shows[t.i];
      path = h && `/shows/${h.alias}`;
    }
    return path && NTS + path;
  }
  function open(t) {
    const url = urlFor(t);
    if (url) opener(url, (error) => error && setToast(`Couldn't open ${url}`));
  }
  const focused = () =>
    zone === 'transport'
      ? { type: 'now' }
      : { type: { queue: 'card', tracks: 'track', hosts: 'host' }[view], i: focus };

  function reorder(to) {
    if (to < 0 || to >= cards.length) return;
    const order = cards.map((c) => c.alias);
    order.splice(to, 0, ...order.splice(focus, 1));
    run({ type: 'reorder', aliases: order, moved: to, from: focus });
    setFocus(to);
  }

  useInput((input, key) => {
    if (!online) {
      if (input === 'q' || (key.ctrl && input === 'c')) return exit();
      if (input === ' ')
        connect().then(
          () => setToast('Starting Chrome…'),
          (error) => setToast(error.message),
        );
      return;
    }
    const a = onKey(input, key, { zone, button, view, focus, n, per: grid ? grid.per : 0, menu });
    if (a.zone !== undefined) setZone(a.zone);
    if (a.button !== undefined) setButton(a.button);
    if (a.view !== undefined) setView(a.view);
    if (a.focus !== undefined) setFocus(a.focus);
    if (a.menu !== undefined) setMenu(a.menu);
    if (a.do === 'quit') return exit();
    if (s && a.do) command(a.do, { to: a.to });
  });

  // Carries out a command from a key or a click, on item `at` (focus, unless
  // a click says otherwise).
  function command(what, { at = focus, to } = {}) {
    const card = view === 'queue' && cards[at];
    switch (what) {
      case 'toggle':
        return run({ type: 'toggle', play: !isPlaying(s.now) });
      case 'skip':
        return run({ type: 'skip' });
      case 'next':
        return nextTrack();
      case 'open':
        return open(focused());
      case 'dense':
        return gfx && setDense((d) => !d);
      case 'reorder':
        return reorder(to);
      case 'top':
        return card && run({ type: 'top', alias: card.alias });
      case 'play':
        return card && run({ type: 'play', alias: card.alias });
      case 'remove':
        return card && run({ type: 'remove', aliases: [card.alias] });
      case 'jump': {
        const t = tracks[at]?.track;
        if (!t) return;
        setSeek({ alias: t.alias, pos: t.offset, at: Date.now() });
        return run({ type: 'jump', alias: t.alias, path: t.path, offset: t.offset });
      }
    }
  }

  // Clicks. Option-click opens what was clicked on nts.live. Otherwise a
  // click does what Enter would there; a track or host only gets focus first,
  // since Enter there jumps or leaves for the browser.
  function act(t, e) {
    if (!s || !online) return;
    if (e.alt) return open(t);
    const again = zone === 'list' && focus === t.i;
    switch (t.type) {
      case 'button':
        setZone('transport');
        setButton(t.i);
        setMenu(null);
        return command(BUTTONS[t.i].id);
      case 'tab':
        setView(t.view);
        setFocus(0);
        setZone('list');
        return setMenu(null);
      case 'card':
        setZone('list');
        setFocus(t.i);
        return setMenu(again && menu != null ? null : 0);
      case 'menu':
        setMenu(null);
        return command(MENU[t.i].id);
      case 'track':
      case 'host':
        setZone('list');
        setFocus(t.i);
        setMenu(null);
        if (again) return t.type === 'track' ? command('jump', { at: t.i }) : open(t);
    }
  }

  // The wheel moves focus through the list, a row of tiles at a time.
  useWheel((e) => {
    if (!s || !n) return;
    setMenu(null);
    setZone('list');
    if (zone === 'list') setFocus((f) => Math.max(0, Math.min(n - 1, f + e.wheel * (grid ? grid.per : 1))));
  });

  const empty = {
    queue: 'Nothing queued. New episodes show up here as NTS adds them.',
    tracks: 'Tracks show up here as they play. Enter jumps back to one.',
    hosts: '',
  }[view];
  let body;
  if (!s) body = ui`<${Box} height=${height} />`;
  else if (grid)
    body = ui`<${HostGrid} gfx=${gfx} s=${s} focus=${focus} columns=${columns} height=${height} active=${active} />`;
  else {
    const side =
      pw > 0 &&
      view === 'queue' &&
      ui`<${QueuePreview} gfx=${gfx} s=${s} card=${cards[at]} width=${pw - 2} height=${height} />`;
    const sideT =
      pw > 0 &&
      view === 'tracks' &&
      ui`<${TrackPreview} gfx=${gfx} s=${s} track=${tracks[focus]?.track} width=${pw - 2} height=${height} />`;
    body = ui`<${Box} height=${height}>
      <${List} key=${view + dense} items=${items} at=${at} height=${height} empty=${empty} />
      ${side || sideT}
    <//>`;
  }
  // The terminal's width, clipped: on a resize Ink draws the tree it has at
  // once, before this renders for the new size, and a line wider than the
  // terminal would wrap, scroll the screen, and throw every later frame off.
  return ui`<${Act.Provider} value=${act}><${Box} flexDirection="column" width="100%" height=${rows} overflow="hidden">
    <${Tabs} view=${view} count=${s ? queuedCount(s) : 0} />
    <${Text}> <//>
    <${Now} gfx=${gfx} s=${s} v=${v} width=${columns} transport=${{ button, active: !active }} />
    <${Text}> <//>
    ${body}
    <${Box} paddingX=${1}>
      <${Text} wrap="truncate-end" color=${online ? undefined : 'yellow'} dimColor=${online && !toast}>
        ${online ? toast || (active ? ' ' : BUTTONS[button].label) : 'Chrome is closed. Waiting for it to start. Space starts it, q quits.'}
      <//>
    <//>
  <//><//>`;
}

// Ink draws incrementally: it rewrites only what changed since its last
// frame, which assumes the terminal still shows that frame. A resize breaks
// that (lines wrap or reflow, the screen scrolls), and every frame after it
// would land a little wrong: stale text, and placeholders for images long
// freed. So on a resize the screen is cleared, Ink forgets its last frame and
// draws the next one whole, and the screen is held in a synchronized update
// until it has (or a moment passes). Returns a function that stops it.
export function redrawOnResize(stdout = process.stdout) {
  let held = null;
  const onResize = () => {
    if (!held) stdout.write(BSU);
    stdout.write('\x1b[H\x1b[2J');
    const ink = inks?.get(stdout);
    if (ink?.log?.reset) {
      ink.log.reset();
      ink.lastOutput = '';
      ink.lastOutputToRender = '';
      ink.lastOutputHeight = 0;
    }
    clearTimeout(held);
    held = setTimeout(() => {
      held = null;
      stdout.write(ESU);
    }, 100);
  };
  // Before Ink's own listener, which draws at once.
  stdout.prependListener('resize', onResize);
  return () => {
    stdout.off('resize', onResize);
    clearTimeout(held);
  };
}

// Puts the app on a terminal: raw mode, mouse reports, and Ink's frames.
// The harness mounts it the same way on a terminal of its own. Returns Ink's
// instance and a function that hands the terminal back.
export function mount({ client, gfx, stdin = process.stdin, stdout = process.stdout, opener, ...options }) {
  // Ink asks the terminal about the kitty keyboard protocol before it turns
  // off echo, so the reply would land on screen as text. Turn it off first.
  stdin.setRawMode(true);
  const unmouse = hookMouse({ stdin, stdout });
  const unhold = redrawOnResize(stdout);
  const app = render(ui`<${GfxProvider} gfx=${gfx}><${App} initial=${client} opener=${opener} /><//>`, {
    stdin,
    stdout,
    alternateScreen: true,
    // Rewrites only the lines that changed: the clock ticking doesn't redraw
    // every cover.
    incrementalRendering: true,
    kittyKeyboard: { mode: 'auto' },
    exitOnCtrlC: false,
    ...options,
  });
  const release = () => {
    unmouse();
    unhold();
    gfx?.dispose();
  };
  return { app, release };
}

export async function runTui() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('nts tui needs a terminal');
  const cells = await detect();
  const client = await connect();
  await client.subscribe();
  const gfx = cells && new Gfx({ ...cells, write: (s) => process.stdout.write(s) });
  const { app, release } = mount({ client, gfx });
  try {
    await app.waitUntilExit();
  } finally {
    release();
  }
}
