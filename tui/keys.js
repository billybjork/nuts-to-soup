// What a key does in the TUI, as a pure function of where focus is, so it can
// be tested without a terminal. Focus is in one of two zones: the transport
// (the buttons in the header, where the TUI opens) or the list below it. Left
// and right move along whatever row focus is on: between the buttons, between
// the views, or between host tiles (stepping to the next view past the ends).

export const BUTTONS = [
  { id: 'toggle', label: 'Play / pause' },
  { id: 'next', label: 'Next track' },
  { id: 'skip', label: 'Next episode' },
];
export const MENU = [
  { id: 'top', label: 'Play next' },
  { id: 'play', label: 'Play now' },
  { id: 'remove', label: 'Remove' },
];
export const VIEWS = ['queue', 'tracks', 'hosts'];

const clamp = (i, n) => Math.max(0, Math.min(n - 1, i));

// `ctx`: { zone, button, view, focus, n (focusable items), per (host tiles a
// row, or 0 when the view isn't a grid), menu (open menu's index, or null) }.
// Returns the state to change, and `do`: a command for the app to carry out
// ('quit', 'toggle', 'next', 'skip', 'top', 'play', 'remove', 'jump',
// 'open', 'dense', 'reorder' with `to`), or nothing.
export function onKey(input, key, ctx) {
  const { zone, button, view, focus, n, per, menu } = ctx;
  if (input === 'q' || (key.ctrl && input === 'c')) return { do: 'quit' };

  if (menu != null) {
    if (key.escape) return { menu: null };
    if (key.leftArrow) return { menu: clamp(menu - 1, MENU.length) };
    if (key.rightArrow) return { menu: clamp(menu + 1, MENU.length) };
    if (key.return) return { menu: null, do: MENU[menu].id };
    // Anything else closes it and then does what it always does.
    return { ...onKey(input, key, { ...ctx, menu: null }), menu: null };
  }

  if (input === ' ') return { do: 'toggle' };
  if (input === 'n') return { do: 'skip' };
  if (input === 'N') return { do: 'next' };
  if (input === 'o') return { do: 'open' };
  if (input === 'd') return { do: 'dense' };
  const v = VIEWS[Number(input) - 1];
  if (v) return { view: v, focus: 0, zone: 'list' };

  if (zone === 'transport') {
    if (key.leftArrow) return { button: clamp(button - 1, BUTTONS.length) };
    if (key.rightArrow) return { button: clamp(button + 1, BUTTONS.length) };
    if (key.return) return { do: BUTTONS[button].id };
    if (key.downArrow || key.pageDown) return { zone: 'list' };
    return {};
  }

  if (key.escape) return { zone: 'transport' };
  const card = view === 'queue' && n > 0;
  if (key.meta && (key.upArrow || key.downArrow))
    return card ? { do: 'reorder', to: focus + (key.upArrow ? -1 : 1) } : {};
  const row = per || 1;
  if (key.upArrow) return focus - row < 0 ? { zone: 'transport' } : { focus: focus - row };
  if (key.downArrow) return { focus: clamp(focus + row, n) };
  if (key.pageUp) return { focus: clamp(focus - 10, n) };
  if (key.pageDown) return { focus: clamp(focus + 10, n) };
  if (key.leftArrow || key.rightArrow) {
    const step = key.leftArrow ? -1 : 1;
    if (per && focus + step >= 0 && focus + step < n) return { focus: focus + step };
    const next = VIEWS[VIEWS.indexOf(view) + step];
    return next ? { view: next, focus: 0 } : {};
  }
  if ((key.return && key.shift) || input === 't') return card ? { do: 'top' } : {};
  if (input === 'x') return card ? { do: 'remove' } : {};
  if (key.return) {
    if (card) return { menu: 0 };
    if (view === 'tracks' && n > 0) return { do: 'jump' };
    if (view === 'hosts' && n > 0) return { do: 'open' };
  }
  return {};
}
