// The TUI on a terminal model (tui/harness.js): the rules its output has to
// follow in a real terminal, checked through a session driven hard, and the
// model's own checks shown to catch each way of breaking them.
import test from 'node:test';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import * as K from '../tui/kitty.js';
import { Screen, session, demoState } from '../tui/harness.js';
import * as P from '../tui/pixels.js';

const BSU = '\x1b[?2026h';
const ESU = '\x1b[?2026l';
const kinds = (screen) => [...new Set(screen.problems.map((p) => p.kind))].sort();

// --- the model catches each kind of breakage ----------------------------------------------

test('the screen model takes images and placeholders, and draws them', async () => {
  const screen = new Screen({ cols: 20, rows: 4, cw: 2, ch: 4 });
  await screen.feed(K.transmit(7, P.blank(6, 8, [255, 0, 0, 255]), 3, 2));
  await screen.feed('\x1b[2;3H' + K.cells(7, 3, 2).join('\x1b[3;3H'));
  assert.deepEqual(screen.problems, []);
  assert.deepEqual(screen.lines().slice(0, 3), ['', '  ###', '  ###']);
  assert.deepEqual(screen.cells()[2][4].img, { id: 7, row: 1, col: 2 });
  assert.match(screen.html(), /background-image:url\(data:image\/png;base64,/);
});

test('the screen model flags placements, which Rex garbles in bursts', async () => {
  const screen = new Screen();
  await screen.feed(K.transmit(1, P.blank(2, 2), 1, 1));
  await screen.feed('\x1b_Ga=p,q=2,i=1,p=1,c=4,r=1,z=1,C=1\x1b\\');
  assert.deepEqual(kinds(screen), ['placement']);
});

test('the screen model flags a placeholder for an image freed while it shows', async () => {
  const screen = new Screen();
  await screen.feed(K.transmit(1, P.blank(2, 2), 1, 1) + K.cells(1, 1, 1)[0]);
  assert.deepEqual(screen.problems, []);
  await screen.feed(K.free(1));
  assert.deepEqual(kinds(screen), ['placeholder for an image the terminal lacks']);
});

test('the screen model lets a synchronized update swap images before the screen shows', async () => {
  const screen = new Screen();
  await screen.feed(K.transmit(1, P.blank(2, 2), 1, 1) + K.cells(1, 1, 1)[0]);
  await screen.feed(BSU);
  await screen.feed(K.free(1));
  await screen.feed(K.transmit(2, P.blank(2, 2), 1, 1) + '\x1b[H' + K.cells(2, 1, 1)[0]);
  await screen.feed(ESU);
  assert.deepEqual(screen.problems, []);
});

test('the screen model flags transmits cut short, and protocol text in the cells', async () => {
  const screen = new Screen();
  const img = P.blank(64, 64);
  img.data.set(crypto.randomBytes(img.data.length)); // incompressible, so it takes several chunks
  const chunks = K.transmit(1, img, 2, 2).split('\x1b\\');
  assert.ok(chunks.length > 2);
  await screen.feed(chunks[0] + '\x1b\\' + K.free(9));
  await screen.feed('a=p,q=2,i=1,p=1,c=4,r=1,z=1,C=1');
  assert.deepEqual(kinds(screen), ['protocol text on screen', 'transmit cut short']);
});

// --- the TUI keeps to them --------------------------------------------------------------

// A seeded stream of what a hurried user does: keys, clicks, the wheel,
// resizes, and the extension's state changing underneath.
function* hurry(seed, steps) {
  let n = seed;
  const rnd = () => (n = (n * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const keys = ['up', 'down', 'down', 'left', 'right', 'enter', 'escape', 'pageup', 'pagedown'];
  const more = ['1', '2', '3', 'd', 'space', 'n', 'N', 'x', 't', 'o'];
  for (let i = 0; i < steps; i++) {
    const r = rnd();
    const wait = pick([0, 0, 5, 20]);
    if (r < 0.35) yield { key: pick(keys), wait };
    else if (r < 0.45) yield { key: pick(more), wait };
    else if (r < 0.65)
      yield { wheel: [Math.floor(rnd() * 120), 8 + Math.floor(rnd() * 25), pick([1, -1])], wait };
    else if (r < 0.88)
      yield { click: [Math.floor(rnd() * 120), Math.floor(rnd() * 34)], alt: rnd() < 0.1, wait };
    else if (r < 0.95) yield { resize: [80 + Math.floor(rnd() * 70), 24 + Math.floor(rnd() * 20)], wait };
    else yield { seek: Math.floor(rnd() * 3600) };
  }
}

async function drive(s, steps) {
  for (const step of steps) {
    if (step.key) await s.press(step.key, step.wait);
    else if (step.wheel) await s.wheel(...step.wheel, step.wait);
    else if (step.click) await s.click(...step.click, { alt: step.alt }, step.wait);
    else if (step.resize) await s.resize(...step.resize, step.wait);
    else s.client.set((st) => ({ ...st, now: { ...st.now, pos: step.seek, at: Date.now() } }));
  }
  // Paused, so the clock holds still while the screen is compared.
  s.client.set((st) => ({ ...st, now: { ...st.now, playing: false, at: Date.now() } }));
  await s.settle(1200);
}

test('the TUI, used hard, keeps every rule of a real terminal, and its screen stays true', async () => {
  const s = await session({ state: demoState(), cols: 120, rows: 40 });
  try {
    await drive(s, hurry(7, 220));
    assert.deepEqual(s.screen.problems, [], 'no rule broken');
    assert.equal(s.screen.stats.placements, 0);
    assert.ok(s.screen.stats.transmits > 20 && s.screen.stats.frees > 0, 'images came and went');
    assert.ok(
      s.opened.every((u) => u.startsWith('https://www.nts.live/')),
      'opened nothing for real',
    );
    // What was drawn a line at a time matches the screen drawn whole.
    assert.deepEqual(await s.drift(), []);
    const lines = s.screen.lines();
    assert.match(lines[0], /Nuts to Soup/);
  } finally {
    await s.close();
  }
});

test('resizes, wider and narrower, taller and shorter, leave nothing stale on screen', async () => {
  const s = await session({ state: demoState(), cols: 120, rows: 40 });
  try {
    s.client.set((st) => ({ ...st, now: { ...st.now, playing: false } }));
    const sizes = [
      [84, 30],
      [99, 46],
      [150, 30],
      [90, 44],
      [130, 26],
      [100, 40],
    ];
    for (const view of ['1', '3', '2']) {
      await s.press(view);
      for (const [cols, rows] of sizes) {
        await s.resize(cols, rows, 0);
        await s.press('down', 0);
        assert.deepEqual(await s.drift(), [], `${view} at ${cols}x${rows}`);
      }
    }
    assert.deepEqual(s.screen.problems, []);
  } finally {
    await s.close();
  }
});

test('the header paints the cover, blurred, behind its text, with its pictures over it', async () => {
  const s = await session({ state: demoState(), cols: 100, rows: 30 });
  try {
    await s.settle(800);
    const rows = s.screen.cells().slice(2, 8); // the header, below the tabs and a gap
    const ids = new Set(rows.flat().flatMap((c) => (c.img ? [c.img.id] : [])));
    assert.ok(ids.size >= 2, 'the turntable and the timeline are placeholders');
    for (const row of rows)
      assert.ok(
        row.every((c) => c.bg),
        'every cell of the header is on the backdrop',
      );
    const colors = new Set(rows.flat().map((c) => c.bg));
    assert.ok(colors.size > 20, 'the backdrop varies, as the cover does');
    assert.equal(s.screen.cells()[9][0].bg, null, 'and stops at the header');
    assert.deepEqual(s.screen.problems, []);
  } finally {
    await s.close();
  }
});

test('the text-only TUI keeps its screen true through resizes too', async () => {
  const s = await session({ state: demoState(), cols: 100, rows: 30, graphics: false });
  try {
    await drive(s, hurry(3, 80));
    assert.deepEqual(s.screen.problems, []);
    assert.deepEqual(await s.drift(), []);
  } finally {
    await s.close();
  }
});
