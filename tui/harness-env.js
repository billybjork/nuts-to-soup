// Loaded before Ink by tui/harness.js: Ink's colors (chalk) decide how many
// colors to draw from the process's own terminal, which the harness doesn't
// have. The terminal the harness models has 24-bit color.
process.env.FORCE_COLOR ??= '3';
