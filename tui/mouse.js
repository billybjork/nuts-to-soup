// Clicks and the scroll wheel in the TUI. Ink has no mouse support, so this
// turns on the terminal's SGR mouse reports, takes them out of stdin before
// Ink's parser sees them, and hit-tests each click against the elements that
// asked for clicks, by their place in Ink's layout.
import React, { useEffect, useRef } from 'react';
import { Box } from 'ink';
import htm from 'htm';

const ui = htm.bind(React.createElement);
const ON = '\x1b[?1000h\x1b[?1006h'; // presses, releases and the wheel; SGR coordinates
const OFF = '\x1b[?1006l\x1b[?1000l';
const ESC = '\x1b';
const SGR = new RegExp(`${ESC}\\[<(\\d+);(\\d+);(\\d+)([Mm])`, 'g');

// Splits mouse reports out of a chunk of input. `rest` is everything else; a
// report cut off at the end of the chunk comes back as `partial`, to go in
// front of the next one.
export function parseMouse(text) {
  const events = [];
  let rest = text.replace(SGR, (_, b, x, y, m) => {
    const code = Number(b);
    events.push({
      x: Number(x) - 1,
      y: Number(y) - 1,
      button: code & 3,
      press: m === 'M',
      wheel: code & 64 ? (code & 1 ? 1 : -1) : 0,
      shift: Boolean(code & 4),
      alt: Boolean(code & 8),
      ctrl: Boolean(code & 16),
      motion: Boolean(code & 32),
    });
    return '';
  });
  // Only an ESC that could still become a mouse report is held back: a lone
  // ESC is the Escape key, and Ink needs it.
  const m = new RegExp(`${ESC}\\[<[\\d;]*$`).exec(rest);
  const partial = m ? m[0] : '';
  if (partial) rest = rest.slice(0, -partial.length);
  return { events, rest, partial };
}

const targets = new Set(); // { ref, on }
let onWheel = null;

// A Box that gets clicks: on(event) with { x, y, alt, shift, ctrl }.
export function Hit({ on, children, ...props }) {
  const ref = useRef(null);
  const handler = useRef(on);
  handler.current = on;
  useEffect(() => {
    const t = { ref, on: (e) => handler.current?.(e) };
    targets.add(t);
    return () => targets.delete(t);
  }, []);
  return ui`<${Box} ref=${ref} ...${props}>${children}<//>`;
}

export function useWheel(fn) {
  const handler = useRef(fn);
  handler.current = fn;
  useEffect(() => {
    onWheel = (e) => handler.current(e);
    return () => (onWheel = null);
  }, []);
}

// Where an Ink element is on screen, from its layout and its parents'.
export function rectOf(el) {
  const node = el?.yogaNode;
  if (!node) return null;
  let x = 0;
  let y = 0;
  for (let n = el; n; n = n.parentNode)
    if (n.yogaNode) {
      x += n.yogaNode.getComputedLeft();
      y += n.yogaNode.getComputedTop();
    }
  return { x, y, w: node.getComputedWidth(), h: node.getComputedHeight() };
}

// The innermost target under (x, y).
export function hit(x, y, all = targets) {
  let best = null;
  for (const t of all) {
    const r = rectOf(t.ref.current);
    if (!r || x < r.x || y < r.y || x >= r.x + r.w || y >= r.y + r.h) continue;
    if (!best || r.w * r.h < best.area) best = { t, area: r.w * r.h };
  }
  return best?.t || null;
}

function dispatch(e) {
  if (e.wheel) return e.press && onWheel?.(e);
  // A click is the press of the left button; releases and drags are dropped.
  if (!e.press || e.button !== 0 || e.motion) return;
  hit(e.x, e.y)?.on(e);
}

// Turns mouse reports on, and wraps stdin.read (which Ink reads through) to
// take them out. Returns a function that undoes both.
export function hookMouse({ stdin = process.stdin, stdout = process.stdout, log } = {}) {
  const read = stdin.read.bind(stdin);
  let partial = '';
  stdin.read = (...args) => {
    for (;;) {
      const chunk = read(...args);
      if (chunk === null) return null;
      const text = partial + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      const parsed = parseMouse(text);
      partial = parsed.partial;
      for (const e of parsed.events) {
        log?.(e);
        dispatch(e);
      }
      // A chunk that was all mouse: read on, since null would stop Ink reading.
      if (parsed.rest) return typeof chunk === 'string' ? parsed.rest : Buffer.from(parsed.rest);
    }
  };
  stdout.write(ON);
  return () => {
    stdin.read = read;
    stdout.write(OFF);
  };
}
