// Images in the TUI, when the terminal speaks the kitty graphics protocol.
//
// Every image is shown with Unicode placeholders (<Img>), so Ink treats it as
// text: nothing is placed at a screen position, and nothing has to be written
// alongside Ink's frames. The header's blurred backdrop is cell backgrounds
// (backdrop()), not an image. Everything here no-ops gracefully: without
// graphics, `gfx` is null and the views fall back to text.
import { Worker } from 'node:worker_threads';
import React, { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import { Box, Text } from 'ink';
import htm from 'htm';
import * as K from './kitty.js';
import { createArt } from './art.js';
import { accent, hex, blur, cover, darken, resample } from './pixels.js';

const ui = htm.bind(React.createElement);
const ESC = '\x1b';
const DA1 = new RegExp(`${ESC}\\[\\?[\\d;]*c`); // primary device attributes
const CELL = new RegExp(`${ESC}\\[6;(\\d+);(\\d+)t`); // cell size, height;width

// Asks the terminal whether it shows kitty graphics, and its cell size, before
// Ink takes over stdin. Null when it doesn't answer, or graphics are off.
export async function detect({ stdin = process.stdin, stdout = process.stdout, env = process.env } = {}) {
  if (env.NTS_GRAPHICS === '0' || env.TMUX || env.STY || !stdin.isTTY || !stdout.isTTY) return null;
  const reply = await new Promise((resolve) => {
    let got = '';
    const done = () => {
      clearTimeout(timer);
      stdin.off('data', on);
      stdin.setRawMode(false);
      stdin.pause();
      resolve(got);
    };
    // Primary device attributes come last: every terminal answers those.
    const on = (d) => {
      got += d.toString('latin1');
      if (DA1.test(got)) done();
    };
    const timer = setTimeout(done, 800);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', on);
    stdout.write('\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[16t\x1b[c');
  });
  if (!reply.includes('\x1b_Gi=31;OK')) return null;
  const cell = CELL.exec(reply);
  const ch = cell ? +cell[1] : 16;
  const cw = cell ? +cell[2] : 8;
  // Rex (and some others) report cells in points: draw at 2x for Retina.
  const scale = ch < 24 ? 2 : 1;
  return { cw: cw * scale, ch: ch * scale };
}

export class Gfx {
  constructor({
    cw,
    ch,
    write,
    art = createArt(),
    workerUrl = new URL('./frames-worker.js', import.meta.url),
  }) {
    this.cw = cw;
    this.ch = ch;
    this.write = write;
    this.art = art;
    this.workerUrl = workerUrl;
    this.nextId = 1;
    this.images = new Map(); // key -> { id, ready, failed, used, cols, rows }
    this.families = new Map(); // family -> { shown: last ready entry, latest: key last asked for }
    this.blurs = new Map(); // url -> blurred cover, or null while it's made
    this.version = 0;
    this.listeners = new Set();
    this.turn = 0;
    this.jobs = new Map();
    this.settle = 150; // ms a family's new version waits, while it keeps changing
    this.now = Date.now();
    this.linger = 1000; // ms an image stays after its last use, so Ink's frame without it lands first
  }

  // Cells for a square `rows` tall, and the pixels for a box of cells.
  sq = (rows, ratio = 1) => Math.max(1, Math.round((rows * this.ch * ratio) / this.cw));
  px = (cols, rows) => [cols * this.cw, rows * this.ch];

  subscribe = (fn) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  snapshot = () => this.version;
  changed() {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  id() {
    return this.nextId++;
  }

  // An image made once by `make()` (async, returning RGBA) and shown through
  // placeholders at cols x rows. Returns its entry; `ready` once it's sent.
  //
  // Images in a `family` are versions of one picture (other sizes, a focus
  // frame, a progress step). Until a new version is ready, the last one shown
  // stands in for it (at its own size: read `cols` and `rows` off the entry),
  // so nothing blanks; and while one keeps changing (a resize being dragged),
  // a version is only made once it has been asked for a moment.
  image(key, cols, rows, make, family) {
    let e = this.images.get(key);
    const fam = family && this.families.get(family);
    if (fam) fam.latest = key;
    if (!e) {
      e = { id: this.id(), ready: false, used: this.turn, cols, rows };
      this.images.set(key, e);
      const start = () => {
        // Asked for something newer meanwhile: never made, never sent.
        if (fam && fam.latest !== key) return this.images.get(key) === e && this.images.delete(key);
        Promise.resolve()
          .then(make)
          .then((img) => {
            if (this.images.get(key) !== e) return;
            this.write(K.transmit(e.id, img, cols, rows));
            e.bytes = img.w * img.h * 4;
            e.ready = true;
            if (family) {
              const f = this.families.get(family) || { latest: key };
              if (f.shown && f.shown !== e) f.shown.superseded = true;
              f.shown = e;
              this.families.set(family, f);
            }
            this.changed();
          })
          .catch(() => {
            e.failed = true;
            this.changed();
          });
      };
      if (fam?.shown) setTimeout(start, this.settle).unref?.();
      else {
        if (family && !fam) this.families.set(family, { latest: key });
        start();
      }
    }
    this.touch(e);
    if (!e.ready && fam?.shown && !fam.shown.freed) return this.keep(fam.shown);
    return e;
  }

  touch(e) {
    e.used = this.turn;
    e.at = this.now;
  }

  // Marks an entry this render still shows, so sweep() keeps it.
  keep(e) {
    if (e) this.touch(e);
    return e;
  }

  // The turntable, which the frame worker draws (`job` is { url, S, t }; see
  // frames-worker.js), shown through placeholders at `cells`.
  turntable(key, job, cells) {
    let e = this.images.get(key);
    if (!e) {
      e = { id: this.id(), ready: false, used: this.turn, spinning: false };
      this.images.set(key, e);
      this.art
        .image(job.url, 400)
        .then((art) => this.work({ ...job, id: e.id, art, cols: cells.cols, rows: cells.rows }))
        .then(({ out, bytes }) => {
          if (this.images.get(key) !== e) return;
          this.write(out);
          e.bytes = bytes;
          e.ready = true;
          this.changed();
        })
        .catch(() => {
          e.failed = true;
          this.changed();
        });
    }
    this.touch(e);
    return e;
  }

  // Sets an animation turning, or holds it still where it is.
  spin(e, playing) {
    if (!e?.ready || e.spinning === playing) return;
    e.spinning = playing;
    this.write(playing ? K.loop(e.id) : K.stop(e.id));
  }

  work(args) {
    if (!this.worker) {
      this.worker = new Worker(this.workerUrl);
      this.worker.unref();
      this.worker.on('message', ({ job, error, ...result }) => {
        const p = this.jobs.get(job);
        this.jobs.delete(job);
        if (error) p?.reject(new Error(error));
        else p?.resolve(result);
      });
    }
    const job = this.id();
    const { w, h, data } = args.art;
    const copy = data.slice();
    return new Promise((resolve, reject) => {
      this.jobs.set(job, { resolve, reject });
      this.worker.postMessage({ job, ...args, art: { w, h, data: copy.buffer } }, [copy.buffer]);
    });
  }

  // The cover, blurred and dimmed, as a background color for each of `cols`
  // x `rows` cells (rows of [r, g, b]), or null until the cover is in. A blur
  // that heavy has no detail finer than a cell, so cells lose nothing, and
  // text sits on it with no image under or over it.
  backdrop(url, cols, rows) {
    if (!url) return null;
    if (!this.blurs.has(url)) {
      if (this.blurs.size >= 16) this.blurs.delete(this.blurs.keys().next().value);
      this.blurs.set(url, null);
      this.art
        .image(url, 400)
        .then((art) => {
          this.blurs.set(url, darken(blur(cover(art, 96, 96), 6), 0.3));
          this.changed();
        })
        .catch(() => {});
    }
    const img = this.blurs.get(url);
    if (!img) return null;
    const key = `${url}:${cols}x${rows}`;
    if (this.grid?.key === key) return this.grid.cells;
    // Cells are taller than they are wide: crop the cover to the box's shape
    // in pixels, then take a color per cell.
    let sw = img.w;
    let sh = img.h;
    const aspect = (cols * this.cw) / (rows * this.ch);
    if (sw / sh > aspect) sw = sh * aspect;
    else sh = sw / aspect;
    const px = resample(img, (img.w - sw) / 2, (img.h - sh) / 2, sw, sh, cols, rows).data;
    const cells = [];
    for (let r = 0; r < rows; r++) {
      const row = [];
      for (let c = 0; c < cols; c++) row.push([...px.subarray((r * cols + c) * 4, (r * cols + c) * 4 + 3)]);
      cells.push(row);
    }
    this.grid = { key, cells };
    return cells;
  }

  // Called once per render: frees the images the last few renders didn't
  // use, oldest first, while there are too many or they take too much of
  // the terminal's image memory (Rex evicts past about 128 MB).
  // Versions a family has replaced go as soon as nothing shows them.
  sweep({ limit = 250, budget = 48e6, now = Date.now() } = {}) {
    this.turn++;
    this.now = now;
    let bytes = [...this.images.values()].reduce((n, e) => n + (e.bytes || 0), 0);
    let count = this.images.size;
    const stale = [...this.images]
      .filter(([, e]) => e.used < this.turn - 2 && now - (e.at ?? 0) >= this.linger)
      .sort((a, b) => (b[1].superseded ? 1 : 0) - (a[1].superseded ? 1 : 0) || a[1].used - b[1].used);
    let out = '';
    for (const [key, e] of stale) {
      if (!e.superseded && count <= limit && bytes <= budget) break;
      this.images.delete(key);
      e.freed = true;
      out += K.free(e.id);
      count--;
      bytes -= e.bytes || 0;
    }
    if (out) this.write(out);
  }

  dispose() {
    let out = '';
    for (const e of this.images.values()) out += K.free(e.id);
    this.write(out);
    this.worker?.terminate();
  }
}

// --- React ------------------------------------------------------------------------

const Ctx = createContext(null);
export const GfxProvider = ({ gfx, children }) => ui`<${Ctx.Provider} value=${gfx}>${children}<//>`;

// The Gfx, or null without graphics. Re-renders when an image becomes ready.
export function useGfx() {
  const gfx = useContext(Ctx);
  useSyncExternalStore(gfx ? gfx.subscribe : noop, gfx ? gfx.snapshot : zero);
  return gfx;
}
const noop = () => () => {};
const zero = () => 0;

// An image entry's placeholder cells, or blank space of the same size.
// A stand-in from the image's family may be another size: it keeps its own,
// within the box.
export function Img({ e, cols, rows }) {
  if (!e?.ready) return ui`<${Box} width=${cols} height=${rows} flexShrink=${0} />`;
  const c = Math.min(cols, e.cols ?? cols);
  const r = Math.min(rows, e.rows ?? rows);
  return ui`<${Box} flexDirection="column" width=${cols} height=${rows} flexShrink=${0} overflow="hidden">
    ${K.cells(e.id, c, r).map((line, i) => ui`<${Text} key=${i}>${line}<//>`)}
  <//>`;
}

// The cover's accent color (hex), or `fallback` until it's known (or for a
// grey cover).
const accents = new Map();
export function useAccent(gfx, url, fallback = 'green') {
  useEffect(() => {
    if (!gfx || !url || accents.has(url)) return;
    accents.set(url, null);
    gfx.art
      .image(url, 64)
      .then((img) => {
        const c = accent(img);
        accents.set(url, c && hex(c));
        gfx.changed();
      })
      .catch(() => {});
  }, [gfx, url]);
  return (url && accents.get(url)) || fallback;
}
