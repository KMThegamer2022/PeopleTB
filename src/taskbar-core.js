// Works out which screen edge the Windows taskbar is on and where the character window goes.
// Pure functions (no Electron), so they can be tested on their own.
const ABOVE = 190;           // height of the part of a pet that sticks out past the taskbar (base px, matches renderer.js)
const HIDDEN_TB = 48;        // assumed taskbar thickness when it auto-hides and so reserves no space
const MIN_THICKNESS = 10;    // anything thinner than this isn't a visible taskbar
const MIN_SIDE_ABOVE = 320;  // on a left/right taskbar, speech bubbles need this much room next to it
const EDGES = ['left', 'top', 'right', 'bottom']; // in the order Windows numbers them (ABE_LEFT = 0 ...)

// The taskbar is whatever takes the most space off one side of the display's work area.
// Returns null when nothing does, i.e. the taskbar is set to auto-hide.
function detectEdge({ bounds: b, workArea: w }) {
  const inset = {
    bottom: b.y + b.height - (w.y + w.height),
    top: w.y - b.y,
    left: w.x - b.x,
    right: b.x + b.width - (w.x + w.width)
  };
  const edge = Object.keys(inset).reduce((a, e) => (inset[e] > inset[a] ? e : a));
  return inset[edge] >= MIN_THICKNESS ? { edge, thickness: inset[edge] } : null;
}

// An auto-hiding taskbar's edge is only recorded in Explorer's StuckRects registry value: a binary
// blob whose 13th byte is the edge. Takes the output of `reg query`.
function parseStuckRects(out) {
  const m = /REG_BINARY\s+([0-9a-f]+)/i.exec(out || '');
  return (m && EDGES[parseInt(m[1].substr(24, 2), 16)]) || null;
}

// Window bounds, plus what the renderer needs to draw into it. The window runs the full length of the
// taskbar's edge, covers the taskbar, and sticks out `above` px past it into the screen.
function layoutFor(display, maxScale, hiddenEdge) {
  const { bounds: b, workArea: w } = display;
  const found = detectEdge(display);
  const edge = found ? found.edge : hiddenEdge || 'bottom';
  const thickness = found ? found.thickness : HIDDEN_TB;
  const side = edge === 'left' || edge === 'right';
  const above = Math.max(Math.round(ABOVE * maxScale), side ? MIN_SIDE_ABOVE : 0);
  // With auto-hide the pets cling to the screen edge itself. Only the bottom window extends past it:
  // to the left/right/top there may be another monitor, where the hidden half of the hands would show.
  const cover = found || edge === 'bottom' ? thickness : 0;
  const size = above + cover;
  const bounds = {
    bottom: { x: b.x, y: w.y + w.height - above, width: b.width, height: size },
    top: { x: b.x, y: w.y - cover, width: b.width, height: size },
    left: { x: w.x - cover, y: b.y, width: size, height: b.height },
    right: { x: w.x + w.width - above, y: b.y, width: size, height: b.height }
  }[edge];
  return { bounds, layout: { edge, above, thickness } };
}

module.exports = { detectEdge, parseStuckRects, layoutFor };
