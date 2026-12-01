// The TUI on a terminal of its own, for tests and for agents to look at it.
//
// session() mounts the real App, through the same mount() as `nts tui`, on a
// fake TTY with a fake client, and feeds everything it writes into Screen: a
// terminal model (xterm's) plus a kitty graphics interpreter. Screen keeps
// the images, checks the rules the TUI's output has to follow, and draws
// the screen, pictures and all, as HTML or PNG.
//
// The rules (Screen.problems):
// - Graphics commands are well formed, and chunked transmits are complete.
// - No placements (`a=p`): an image is sent and shown by one `a=T,U=1`.
//   Rex loses bytes from its input when placements of different images come
//   in bursts; placeholders never need them.
// - Every placeholder cell on screen names an image the terminal still has,
//   whenever the screen is not inside a synchronized update. Freeing an image
//   before the frame that stops showing it makes it vanish.
// - No protocol text in the cells.
import './harness-env.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import xterm from '@xterm/headless';
import stringWidth from 'string-width';
import DIACRITICS from './diacritics.js';
import { Gfx } from './graphics.js';
import * as P from './pixels.js';

const { Terminal } = xterm;
const inks = (await import(new URL('./node_modules/ink/build/instances.js', import.meta.url))).default;
const PLACEHOLDER = 0x10eeee;
const INDEX = new Map(DIACRITICS.map((c, i) => [c, i]));
const BSU = '\x1b[?2026h';
const ESU = '\x1b[?2026l';
const LEAK = /\b[a-zA-Z]=\d+,[a-zA-Z]=/;

// Character widths as the terminals the TUI runs in count them: Ink's own
// (string-width), with every placeholder diacritic zero wide, as the kitty
// protocol has it. xterm's built-in table, from Unicode 6, makes some of them
// a cell wide.
const MARKS = new Set(DIACRITICS);
const widths = new Map();
const WIDTHS = {
  version: 'nts',
  wcwidth(cp) {
    if (cp >= 0x20 && cp < 0x300) return 1;
    if (MARKS.has(cp)) return 0;
    let w = widths.get(cp);
    if (w === undefined) widths.set(cp, (w = Math.min(2, stringWidth(String.fromCodePoint(cp)))));
    return w;
  },
  // xterm's packing: (state << 3) | (width << 1) | joins-the-previous-cell.
  charProperties(cp, preceding) {
    let width = this.wcwidth(cp);
    let join = width === 0 && preceding !== 0;
    if (join) {
      const before = (preceding >> 1) & 3;
      if (before === 0) join = false;
      else if (before > width) width = before;
    }
    return (width << 1) | (join ? 1 : 0);
  },
};

// --- the terminal --------------------------------------------------------------------

// A TTY pair for Ink: stdout records what's written, stdin takes input.
export function fakeTty({ cols = 120, rows = 40 } = {}) {
  const stdout = new EventEmitter();
  Object.assign(stdout, {
    isTTY: true,
    columns: cols,
    rows,
    chunks: [],
    write(chunk, enc, cb) {
      stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      (typeof enc === 'function' ? enc : cb)?.();
      return true;
    },
    resize(c, r) {
      stdout.columns = c;
      stdout.rows = r;
      stdout.emit('resize');
    },
  });
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, isRaw: false, ref() {}, unref() {} });
  stdin.setRawMode = (on) => ((stdin.isRaw = on), stdin);
  return { stdout, stdin };
}

const params = (ctrl) =>
  Object.fromEntries(
    ctrl
      .split(',')
      .filter(Boolean)
      .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]),
  );

export class Screen {
  constructor({ cols = 120, rows = 40, cw = 10, ch = 20 } = {}) {
    // convertEol: a TTY turns \n into \r\n on the way out (onlcr), and Ink counts on it.
    this.term = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true, convertEol: true });
    this.term.unicode.register(WIDTHS);
    this.term.unicode.activeVersion = WIDTHS.version;
    this.cw = cw;
    this.ch = ch;
    this.images = new Map(); // id -> { w, h, data, cols, rows, shown }
    this.problems = [];
    this.stats = { writes: 0, bytes: 0, transmits: 0, frames: 0, frees: 0, placements: 0 };
    this.pending = null; // a chunked transmit under way
    this.carry = ''; // a command cut off at the end of a write
    this.inSync = false;
  }

  problem(kind, detail) {
    if (this.problems.length < 200) this.problems.push({ kind, detail });
  }

  resize(cols, rows) {
    this.term.resize(cols, rows);
  }

  // Takes one write. Resolves once the terminal model has it.
  async feed(text) {
    this.stats.writes++;
    this.stats.bytes += Buffer.byteLength(text);
    let s = this.carry + text;
    this.carry = '';
    let i = 0;
    while (i < s.length) {
      const at = s.indexOf('\x1b_', i);
      if (at < 0) {
        await this.text(s.slice(i));
        break;
      }
      if (at > i) await this.text(s.slice(i, at));
      const end = s.indexOf('\x1b\\', at + 2);
      if (end < 0) {
        this.carry = s.slice(at);
        break;
      }
      const body = s.slice(at + 2, end);
      if (body.includes('\x1b')) this.problem('escape inside a graphics command', body.slice(0, 60));
      else this.apc(body);
      i = end + 2;
    }
    if (!this.inSync && !this.carry) this.check();
  }

  async text(t) {
    // Synchronized updates: the terminal shows nothing in between.
    for (let k = t.indexOf('\x1b[?2026'); k >= 0; k = t.indexOf('\x1b[?2026', k + 1)) {
      if (t.startsWith(BSU, k)) this.inSync = true;
      if (t.startsWith(ESU, k)) this.inSync = false;
    }
    await new Promise((resolve) => this.term.write(t, resolve));
  }

  apc(body) {
    if (body[0] !== 'G') return this.problem('not a graphics command', body.slice(0, 40));
    const semi = body.indexOf(';');
    const ctrl = semi < 0 ? body.slice(1) : body.slice(1, semi);
    const payload = semi < 0 ? '' : body.slice(semi + 1);
    const k = params(ctrl);
    if (this.pending && !k.a && 'm' in k) {
      this.pending.data.push(payload);
      if (k.m !== '1') this.finish();
      return;
    }
    if (this.pending) {
      this.problem('transmit cut short', this.pending.k);
      this.pending = null;
    }
    const a = k.a || 't';
    if (a === 't' || a === 'T' || a === 'f') {
      this.pending = { k: { ...k, a }, data: [payload] };
      if (k.m !== '1') this.finish();
    } else if (a === 'p') {
      this.stats.placements++;
      this.problem('placement', ctrl);
    } else if (a === 'a') {
      if (!this.images.has(+k.i)) this.problem('animation of a missing image', ctrl);
    } else if (a === 'd') {
      if (k.d === 'I' || k.d === 'i') {
        this.stats.frees++;
        this.images.delete(+k.i);
      }
    } else if (a !== 'q') this.problem('unknown graphics action', ctrl);
  }

  finish() {
    const { k, data } = this.pending;
    this.pending = null;
    let raw;
    try {
      raw = Buffer.from(data.join(''), 'base64');
      if (k.o === 'z') raw = zlib.inflateSync(raw);
    } catch {
      return this.problem('undecodable image', k);
    }
    const w = +k.s;
    const h = +k.v;
    if (k.f !== '32' || raw.length !== w * h * 4) return this.problem('image size mismatch', k);
    if (k.a === 'f') {
      this.stats.frames++;
      if (!this.images.has(+k.i)) this.problem('frame for a missing image', k);
      return;
    }
    this.stats.transmits++;
    this.images.set(+k.i, {
      w,
      h,
      data: new Uint8ClampedArray(raw),
      cols: +k.c || 0,
      rows: +k.r || 0,
      shown: k.a === 'T' && k.U === '1',
    });
  }

  // The rules that hold whenever the terminal shows the screen.
  check() {
    const missing = new Set();
    for (const row of this.cells()) {
      let line = '';
      for (const cell of row) {
        line += cell.img ? '#' : cell.text || ' ';
        if (!cell.img) continue;
        const img = this.images.get(cell.img.id);
        if (!img?.shown) missing.add(cell.img.id);
      }
      if (LEAK.test(line)) this.problem('protocol text on screen', line.trim().slice(0, 80));
    }
    for (const id of missing) this.problem('placeholder for an image the terminal lacks', id);
  }

  // The screen as rows of cells: { text, fg, bg, bold, dim, inverse,
  // underline, img: { id, row, col } for placeholder cells }.
  cells() {
    const buf = this.term.buffer.active;
    const out = [];
    const cell = buf.getNullCell();
    for (let y = 0; y < this.term.rows; y++) {
      const line = buf.getLine(buf.viewportY + y);
      const row = [];
      for (let x = 0; x < this.term.cols; x++) {
        line?.getCell(x, cell);
        const chars = cell.getChars();
        const c = {
          text: chars,
          width: cell.getWidth(),
          fg: color(cell, 'Fg'),
          bg: color(cell, 'Bg'),
          bold: !!cell.isBold(),
          dim: !!cell.isDim(),
          inverse: !!cell.isInverse(),
          underline: !!cell.isUnderline(),
        };
        if (chars.codePointAt(0) === PLACEHOLDER) {
          const marks = [...chars.slice(2)].map((m) => INDEX.get(m.codePointAt(0)) ?? 0);
          c.img = { id: cell.isFgRGB() ? cell.getFgColor() : 0, row: marks[0] ?? 0, col: marks[1] ?? 0 };
        }
        row.push(c);
      }
      out.push(row);
    }
    return out;
  }

  // The screen's text, one string a row, with placeholder cells as '#'.
  lines() {
    return this.cells().map((row) =>
      row
        .map((c) => (c.img ? '#' : c.width ? c.text || ' ' : ''))
        .join('')
        .trimEnd(),
    );
  }

  // The screen as a page: cells in a grid, pictures where their placeholders are.
  html() {
    const { cw, ch } = this;
    const urls = new Map();
    const url = (id) => {
      if (!urls.has(id)) urls.set(id, `data:image/png;base64,${png(this.images.get(id)).toString('base64')}`);
      return urls.get(id);
    };
    let body = '';
    for (const row of this.cells()) {
      body += '<div class="r">';
      for (const c of row) {
        if (c.width === 0) continue;
        let fg = c.fg || 'var(--fg)';
        let bg = c.bg || 'transparent';
        if (c.inverse) [fg, bg] = [c.bg || 'var(--bg)', c.fg || 'var(--fg)'];
        let style = `background-color:${bg};width:${cw * c.width}px`;
        let text = '';
        const img = c.img && this.images.get(c.img.id);
        if (img?.shown) {
          style +=
            `;background-image:url(${url(c.img.id)});background-size:${img.cols * cw}px ${img.rows * ch}px` +
            `;background-position:${-c.img.col * cw}px ${-c.img.row * ch}px`;
        } else if (c.img) style += ';outline:1px dashed red';
        else {
          text = escapeHtml(c.text || ' ');
          style += `;color:${fg}`;
          if (c.bold) style += ';font-weight:bold';
          if (c.dim) style += ';opacity:.55';
          if (c.underline) style += ';text-decoration:underline';
        }
        body += `<span style="${style}">${text}</span>`;
      }
      body += '</div>';
    }
    return `<!doctype html><meta charset="utf-8"><style>
:root{--fg:#d8d8d8;--bg:#16181c}
body{margin:0;background:var(--bg);color:var(--fg);font:${Math.round(ch * 0.68)}px/${ch}px Menlo,monospace}
.r{display:flex;height:${ch}px;white-space:pre}.r span{display:inline-block;height:${ch}px;overflow:hidden;flex:none}
</style>${body}`;
  }

  // Writes the screen to `file` as a PNG, through headless Chrome; or as
  // HTML (next to it) when Chrome isn't there. Returns the path written.
  shot(file) {
    const html = file.replace(/\.png$/, '') + '.html';
    fs.writeFileSync(html, this.html());
    const chrome = chromePath();
    if (!chrome) return html;
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nts-shot-'));
    try {
      execFileSync(
        chrome,
        [
          '--headless=new',
          '--disable-gpu',
          '--hide-scrollbars',
          `--user-data-dir=${profile}`,
          `--window-size=${this.term.cols * this.cw},${this.term.rows * this.ch}`,
          `--screenshot=${path.resolve(file)}`,
          `file://${path.resolve(html)}`,
        ],
        { stdio: 'ignore', timeout: 30000 },
      );
    } finally {
      fs.rmSync(profile, { recursive: true, force: true });
    }
    return file;
  }
}

const PALETTE = [
  '#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
  '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff',
]; // prettier-ignore

function color(cell, which) {
  if (cell[`is${which}Default`]()) return null;
  const v = cell[`get${which}Color`]();
  if (cell[`is${which}RGB`]()) return `#${v.toString(16).padStart(6, '0')}`;
  if (v < 16) return PALETTE[v];
  if (v < 232) {
    const n = v - 16;
    const c = (x) => (x ? 55 + x * 40 : 0);
    return `rgb(${c(Math.floor(n / 36))},${c(Math.floor(n / 6) % 6)},${c(n % 6)})`;
  }
  const g = 8 + (v - 232) * 10;
  return `rgb(${g},${g},${g})`;
}

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function chromePath() {
  const candidates = [
    process.env.CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

// An RGBA image as a PNG.
export function png({ w, h, data }) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++)
    Buffer.from(data.buffer, data.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  const chunk = (type, body) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(tb));
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- the world around it ---------------------------------------------------------------

// Covers made up from their URL, so nothing goes to the network.
export function fakeArt() {
  const cache = new Map();
  return {
    image: async (url) => {
      if (!cache.has(url)) {
        let hash = 0;
        for (const ch of url) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
        const hue = hash % 360;
        const rgb = (hh, l) => {
          const f = (n) => {
            const k = (n + hh / 30) % 12;
            return 255 * (l - 0.5 * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
          };
          return [f(0), f(8), f(4), 255];
        };
        const n = 120;
        const img = P.map(P.blank(n, n), (r, g, b, a, x, y) =>
          rgb((hue + (x + y) / 3) % 360, 0.25 + (0.4 * y) / n),
        );
        P.disc(img, n * (0.3 + (hash % 40) / 100), n * 0.45, n * 0.22, rgb((hue + 180) % 360, 0.6));
        cache.set(url, img);
      }
      return cache.get(url);
    },
  };
}

// A client that serves `state` and carries out a few commands on it, so the
// screen moves as it would. Every request is logged in `client.sent`.
export function fakeClient(state) {
  const client = new EventEmitter();
  client.state = state;
  client.sent = [];
  client.close = () => {};
  client.set = (fn) => {
    client.state = fn(client.state);
    client.emit('state', client.state);
  };
  client.request = async (m) => {
    client.sent.push(m);
    const now = Date.now();
    if (m.type === 'toggle') client.set((s) => ({ ...s, now: { ...s.now, playing: m.play, at: now } }));
    if (m.type === 'jump') client.set((s) => ({ ...s, now: { ...s.now, pos: m.offset, at: now } }));
    if (m.type === 'skip' || m.type === 'play') {
      client.set((s) => {
        const next = m.alias || s.queue.find((q) => q.alias !== s.now.alias)?.alias;
        if (!next) return s;
        return {
          ...s,
          now: { ...s.now, alias: next, path: s.eps[next].path, pos: 0, at: now, playing: true },
          queue: s.queue.filter((q) => q.alias !== next),
        };
      });
    }
    if (m.type === 'remove')
      client.set((s) => ({ ...s, queue: s.queue.filter((q) => !m.aliases.includes(q.alias)) }));
    return {};
  };
  return client;
}

// A made-up library: `shows` followed shows, `eps` episodes with tracklists,
// most of them queued, one playing. Deterministic for a given size.
export function demoState({ shows = 12, eps = 60, now = Date.now() } = {}) {
  const genres = ['ambient', 'dub', 'jazz', 'house', 'folk', 'soul', 'techno', 'experimental'];
  const follows = Array.from({ length: shows }, (_, i) => ({
    alias: `show-${i}`,
    name: `Show Number ${i + 1}`,
  }));
  const all = {};
  for (let i = 0; i < eps; i++) {
    const show = follows[i % shows].alias;
    const alias = `${show}-ep-${i}`;
    const tracks = Array.from({ length: 6 + (i % 9) }, (_, t) => ({
      artist: `Artist ${t + 1}`,
      title: `Track ${t + 1} of episode ${i}`,
      offset: t * 400 + 10,
      duration: 380,
    }));
    all[alias] = {
      alias,
      show,
      path: `/shows/${show}/episodes/${alias}`,
      name: `Episode ${i} of ${follows[i % shows].name}${i % 7 === 3 ? ' with a long guest list, and more' : ''}`,
      date: now - i * 36e5 * 20,
      image: `fake://cover/${i}`,
      thumb: `fake://thumb/${i}`,
      genres: [genres[i % genres.length], genres[(i * 3 + 1) % genres.length]],
      moods: [],
      artists: [],
      location: i % 3 ? 'London' : 'Manchester',
      detail: true,
      tracks,
    };
  }
  const aliases = Object.keys(all);
  const playing = aliases[0];
  return {
    eps: all,
    queue: aliases.slice(1, Math.round(eps * 0.8)).map((alias, i) => ({ alias, addedAt: now - i * 1000 })),
    plays: aliases.slice(0, 20).map((alias, i) => ({
      alias,
      ...all[alias].tracks[i % all[alias].tracks.length],
      path: all[alias].path,
      at: now - i * 6e5,
    })),
    dismissed: {},
    done: {},
    follows: { shows: follows, syncedAt: now - 36e5 },
    saved: [],
    history: [],
    seen: aliases,
    now: { alias: playing, path: all[playing].path, dur: 3600, pos: 1200, at: now, playing: true },
    chainFrom: null,
    settings: { autoAdvance: true },
    polledAt: now,
    syncError: null,
    progress: Object.fromEntries(
      aliases.slice(2, 8).map((a, i) => [a, { at: now, dur: 3600, pos: 300 * (i + 1) }]),
    ),
  };
}

// --- a session -----------------------------------------------------------------------

const KEYS = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  enter: '\r',
  escape: '\x1b',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  space: ' ',
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The TUI running against `state`, on a `cols` x `rows` terminal with cells
// `cw` x `ch` pixels. Graphics on unless `graphics` is false.
export async function session({
  state = demoState(),
  cols = 120,
  rows = 40,
  cw = 10,
  ch = 20,
  graphics = true,
  art = fakeArt(),
} = {}) {
  const { mount } = await import('./app.js');
  const tty = fakeTty({ cols, rows });
  const screen = new Screen({ cols, rows, cw, ch });
  const client = fakeClient(state);
  const opened = [];
  const gfx = graphics ? new Gfx({ cw, ch, art, write: (s) => tty.stdout.write(s) }) : null;
  const { app, release } = mount({
    client,
    gfx,
    stdin: tty.stdin,
    stdout: tty.stdout,
    opener: (url, done) => (opened.push(url), done?.()),
    interactive: true,
    kittyKeyboard: { mode: 'disabled' },
    patchConsole: false,
  });
  let read = 0;
  // Feeds what the TUI has written so far into the screen.
  const flush = async () => {
    while (read < tty.stdout.chunks.length) await screen.feed(tty.stdout.chunks[read++]);
  };
  const input = async (data, wait = 40) => {
    tty.stdin.write(data);
    await sleep(wait);
    await flush();
  };
  const s = {
    screen,
    client,
    opened,
    gfx,
    stdout: tty.stdout,
    // Waits `ms` for the TUI to settle (images drawn, frames written).
    settle: async (ms = 300) => {
      await sleep(ms);
      await flush();
    },
    press: (name, wait) => input(KEYS[name] ?? name, wait),
    click: (x, y, { alt = false } = {}, wait) => {
      const b = alt ? 8 : 0;
      return input(`\x1b[<${b};${x + 1};${y + 1}M\x1b[<${b};${x + 1};${y + 1}m`, wait);
    },
    wheel: (x, y, dir = 1, wait) => input(`\x1b[<${dir > 0 ? 65 : 64};${x + 1};${y + 1}M`, wait),
    resize: async (c, r, wait = 60) => {
      await flush();
      screen.resize(c, r);
      tty.stdout.resize(c, r);
      await sleep(wait);
      await flush();
    },
    // The screen as Ink drew it, a changed line at a time, against Ink's own
    // record of its last frame drawn whole on a fresh screen. Returns the
    // rows that differ: what a real terminal would show wrong.
    drift: async () => {
      await s.settle(300);
      const ink = inks.get(tty.stdout);
      const whole = new Screen({ cols: tty.stdout.columns, rows: tty.stdout.rows, cw, ch });
      await whole.feed(ink.lastOutput);
      const drawn = screen.lines();
      return whole
        .lines()
        .flatMap((line, i) => (line === drawn[i] ? [] : [{ row: i, drawn: drawn[i], whole: line }]));
    },
    shot: async (file) => {
      await flush();
      return screen.shot(file);
    },
    close: async () => {
      app.unmount();
      release();
      await sleep(20);
      await flush();
    },
  };
  await s.settle(400);
  return s;
}

// --- from the command line -------------------------------------------------------------

// node tui/harness.js [--state FILE] [--size 120x40] [--out DIR] [STEP...]
// Runs the TUI headless and writes a PNG of the screen after each step (and
// at the start), printing their paths and any rule broken. A STEP is a key
// (up, down, left, right, enter, escape, space, pageup, pagedown, or text),
// click:X,Y, alt-click:X,Y, wheel:X,Y,±1, resize:COLSxROWS, or wait:MS.
async function main(argv) {
  const opt = { size: '120x40', out: fs.mkdtempSync(path.join(os.tmpdir(), 'nts-tui-')), steps: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--state') opt.state = argv[++i];
    else if (argv[i] === '--size') opt.size = argv[++i];
    else if (argv[i] === '--out') opt.out = argv[++i];
    else opt.steps.push(argv[i]);
  }
  const [cols, rows] = opt.size.split('x').map(Number);
  let state = demoState();
  if (opt.state) {
    state = JSON.parse(fs.readFileSync(opt.state, 'utf8'));
    state.now = state.now && { ...state.now, at: Date.now(), playing: true };
  }
  fs.mkdirSync(opt.out, { recursive: true });
  const art = opt.state ? (await import('./art.js')).createArt() : fakeArt();
  const s = await session({ state, cols, rows, art });
  await s.settle(1500);
  const shots = [await s.shot(path.join(opt.out, '00-start.png'))];
  for (const [i, step] of opt.steps.entries()) {
    const [verb, arg = ''] = step.split(':');
    const n = arg.split(/[,x]/).map(Number);
    if (verb === 'click' || verb === 'alt-click') await s.click(n[0], n[1], { alt: verb === 'alt-click' });
    else if (verb === 'wheel') await s.wheel(n[0], n[1], n[2] || 1);
    else if (verb === 'resize') await s.resize(n[0], n[1]);
    else if (verb === 'wait') await s.settle(n[0]);
    else await s.press(step);
    await s.settle(600);
    shots.push(
      await s.shot(
        path.join(opt.out, `${String(i + 1).padStart(2, '0')}-${step.replace(/[^\w-]+/g, '_')}.png`),
      ),
    );
  }
  await s.close();
  for (const f of shots) console.log(f);
  if (s.opened.length) console.log('opened (not really):', s.opened.join(' '));
  for (const p of s.screen.problems) console.log('problem:', p.kind, JSON.stringify(p.detail));
  process.exit(s.screen.problems.length ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
