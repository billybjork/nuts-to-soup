import test from 'node:test';
import assert from 'node:assert/strict';
import { onKey } from '../tui/keys.js';

const K = (k = {}) => ({ ctrl: false, meta: false, shift: false, ...k });
const at = (over = {}) => ({
  zone: 'transport',
  button: 0,
  view: 'queue',
  focus: 0,
  n: 5,
  per: 0,
  menu: null,
  ...over,
});

test('the TUI opens on play/pause: enter presses it, left and right move between the buttons', () => {
  assert.deepEqual(onKey('', K({ return: true }), at()), { do: 'toggle' });
  assert.deepEqual(onKey('', K({ rightArrow: true }), at()), { button: 1 });
  assert.deepEqual(onKey('', K({ rightArrow: true }), at({ button: 2 })), { button: 2 });
  assert.deepEqual(onKey('', K({ leftArrow: true }), at()), { button: 0 });
  assert.deepEqual(onKey('', K({ return: true }), at({ button: 2 })), { do: 'skip' });
  assert.deepEqual(onKey('', K({ downArrow: true }), at()), { zone: 'list' });
});

test('in a list, up from the top goes back to the buttons, and left and right change views', () => {
  const list = at({ zone: 'list' });
  assert.deepEqual(onKey('', K({ upArrow: true }), list), { zone: 'transport' });
  assert.deepEqual(onKey('', K({ upArrow: true }), { ...list, focus: 2 }), { focus: 1 });
  assert.deepEqual(onKey('', K({ downArrow: true }), { ...list, focus: 4 }), { focus: 4 });
  assert.deepEqual(onKey('', K({ rightArrow: true }), list), { view: 'tracks', focus: 0 });
  assert.deepEqual(onKey('', K({ leftArrow: true }), list), {});
  assert.deepEqual(onKey('', K({ escape: true }), list), { zone: 'transport' });
});

test('j and k no longer move', () => {
  assert.deepEqual(onKey('j', K(), at({ zone: 'list' })), {});
  assert.deepEqual(onKey('k', K(), at({ zone: 'list', focus: 2 })), {});
});

test('host tiles take left and right, stepping to the next view only past the ends', () => {
  const grid = at({ zone: 'list', view: 'hosts', per: 4, n: 9, focus: 5 });
  assert.deepEqual(onKey('', K({ rightArrow: true }), grid), { focus: 6 });
  assert.deepEqual(onKey('', K({ downArrow: true }), grid), { focus: 8 });
  assert.deepEqual(onKey('', K({ upArrow: true }), grid), { focus: 1 });
  assert.deepEqual(onKey('', K({ upArrow: true }), { ...grid, focus: 2 }), { zone: 'transport' });
  assert.deepEqual(onKey('', K({ leftArrow: true }), { ...grid, focus: 0 }), { view: 'tracks', focus: 0 });
  assert.deepEqual(onKey('', K({ rightArrow: true }), { ...grid, focus: 8 }), {});
});

test("enter on a card opens its menu: play next first, esc closes it, and it can't run off the ends", () => {
  const list = at({ zone: 'list' });
  assert.deepEqual(onKey('', K({ return: true }), list), { menu: 0 });
  const open = { ...list, menu: 0 };
  assert.deepEqual(onKey('', K({ return: true }), open), { menu: null, do: 'top' });
  assert.deepEqual(onKey('', K({ leftArrow: true }), open), { menu: 0 });
  assert.deepEqual(onKey('', K({ rightArrow: true }), { ...open, menu: 1 }), { menu: 2 });
  assert.deepEqual(onKey('', K({ rightArrow: true }), { ...open, menu: 2 }), { menu: 2 });
  assert.deepEqual(onKey('', K({ return: true }), { ...open, menu: 1 }), { menu: null, do: 'play' });
  assert.deepEqual(onKey('', K({ return: true }), { ...open, menu: 2 }), { menu: null, do: 'remove' });
  assert.deepEqual(onKey('', K({ escape: true }), open), { menu: null });
  // Any other key closes it and does what it does.
  assert.deepEqual(onKey('', K({ downArrow: true }), open), { focus: 1, menu: null });
});

test('enter jumps to a track and opens a host; the shortcuts work from either zone', () => {
  assert.deepEqual(onKey('', K({ return: true }), at({ zone: 'list', view: 'tracks' })), { do: 'jump' });
  assert.deepEqual(onKey('', K({ return: true }), at({ zone: 'list', view: 'hosts' })), { do: 'open' });
  assert.deepEqual(onKey('', K({ return: true }), at({ zone: 'list', n: 0 })), {});
  for (const zone of ['transport', 'list']) {
    assert.deepEqual(onKey(' ', K(), at({ zone })), { do: 'toggle' });
    assert.deepEqual(onKey('N', K(), at({ zone })), { do: 'next' });
    assert.deepEqual(onKey('n', K(), at({ zone })), { do: 'skip' });
    assert.deepEqual(onKey('o', K(), at({ zone })), { do: 'open' });
    assert.deepEqual(onKey('2', K(), at({ zone })), { view: 'tracks', focus: 0, zone: 'list' });
    assert.deepEqual(onKey('q', K(), at({ zone })), { do: 'quit' });
  }
  assert.deepEqual(onKey('x', K(), at({ zone: 'list' })), { do: 'remove' });
  assert.deepEqual(onKey('', K({ meta: true, downArrow: true }), at({ zone: 'list', focus: 1 })), {
    do: 'reorder',
    to: 2,
  });
});
