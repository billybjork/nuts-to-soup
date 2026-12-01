import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMouse, hit, hookMouse } from '../tui/mouse.js';

test('mouse reports come out of the input, with their button, modifiers and the wheel', () => {
  const { events, rest, partial } = parseMouse('a\x1b[<0;10;5Mb\x1b[<8;3;4M\x1b[<0;10;5m\x1b[<65;1;1M');
  assert.equal(rest, 'ab');
  assert.equal(partial, '');
  assert.deepEqual(
    events.map((e) => [e.x, e.y, e.press, e.alt, e.wheel]),
    [
      [9, 4, true, false, 0],
      [2, 3, true, true, 0],
      [9, 4, false, false, 0],
      [0, 0, true, false, 1],
    ],
  );
});

test('a report cut off between chunks is held for the next, but a lone Escape is not', () => {
  assert.deepEqual(parseMouse('x\x1b[<0;1'), { events: [], rest: 'x', partial: '\x1b[<0;1' });
  assert.deepEqual(parseMouse('\x1b'), { events: [], rest: '\x1b', partial: '' });
  assert.deepEqual(parseMouse('\x1b[A'), { events: [], rest: '\x1b[A', partial: '' });
});

// A fake Ink element at (left, top) inside `parent`.
const el = (left, top, w, h, parent = null) => ({
  parentNode: parent,
  yogaNode: {
    getComputedLeft: () => left,
    getComputedTop: () => top,
    getComputedWidth: () => w,
    getComputedHeight: () => h,
  },
});

test('a click goes to the innermost target under it, placed by its parents', () => {
  const row = el(0, 10, 80, 2);
  const card = { ref: { current: row }, name: 'card' };
  const item = { ref: { current: el(20, 1, 10, 1, row) }, name: 'menu' };
  const all = new Set([card, item]);
  assert.equal(hit(25, 11, all), item);
  assert.equal(hit(5, 11, all), card);
  assert.equal(hit(25, 10, all), card);
  assert.equal(hit(25, 12, all), null);
  assert.equal(hit(1, 1, new Set([{ ref: { current: null } }])), null);
});

test("stdin's reads lose the mouse reports, and a read of only reports reads on", () => {
  const chunks = ['\x1b[<0;2;2M', 'j\x1b[<0;2', ';2M', 'k'];
  const stdin = { read: () => chunks.shift() ?? null };
  const out = [];
  const seen = [];
  const unhook = hookMouse({ stdin, stdout: { write: (s) => out.push(s) }, log: (e) => seen.push(e) });
  assert.equal(stdin.read(), 'j');
  assert.equal(stdin.read(), 'k');
  assert.equal(stdin.read(), null);
  assert.equal(seen.length, 2);
  unhook();
  assert.deepEqual(out, ['\x1b[?1000h\x1b[?1006h', '\x1b[?1006l\x1b[?1000l']);
});
