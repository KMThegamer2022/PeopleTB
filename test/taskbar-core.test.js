const test = require('node:test');
const assert = require('node:assert');
const { detectEdge, parseStuckRects, layoutFor } = require('../src/taskbar-core');

const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
const work = {
  bottom: { x: 0, y: 0, width: 1920, height: 1040 },
  top: { x: 0, y: 40, width: 1920, height: 1040 },
  left: { x: 62, y: 0, width: 1858, height: 1080 },
  right: { x: 0, y: 0, width: 1858, height: 1080 }
};

test('finds the taskbar on every edge', () => {
  for (const edge of Object.keys(work)) assert.strictEqual(detectEdge({ bounds, workArea: work[edge] }).edge, edge);
  assert.strictEqual(detectEdge({ bounds, workArea: bounds }), null);
});

test('window covers the taskbar and sticks out into the screen', () => {
  const at = (edge) => layoutFor({ bounds, workArea: work[edge] }, 2).bounds;
  assert.deepStrictEqual(at('bottom'), { x: 0, y: 660, width: 1920, height: 420 });
  assert.deepStrictEqual(at('top'), { x: 0, y: 0, width: 1920, height: 420 });
  assert.deepStrictEqual(at('left'), { x: 0, y: 0, width: 442, height: 1080 });
  assert.deepStrictEqual(at('right'), { x: 1478, y: 0, width: 442, height: 1080 });
});

test('works on a display that does not start at 0,0', () => {
  const d = { bounds: { x: -1920, y: 200, width: 1920, height: 1080 }, workArea: { x: -1858, y: 200, width: 1858, height: 1080 } };
  assert.deepStrictEqual(layoutFor(d, 2).bounds, { x: -1920, y: 200, width: 442, height: 1080 });
});

test('auto-hide uses the remembered edge and stays on this monitor', () => {
  const d = { bounds, workArea: bounds };
  assert.strictEqual(layoutFor(d, 2, null).layout.edge, 'bottom');
  assert.deepStrictEqual(layoutFor(d, 2, null).bounds, { x: 0, y: 700, width: 1920, height: 428 });
  assert.deepStrictEqual(layoutFor(d, 2, 'left').bounds, { x: 0, y: 0, width: 380, height: 1080 });
  assert.deepStrictEqual(layoutFor(d, 2, 'right').bounds, { x: 1540, y: 0, width: 380, height: 1080 });
  assert.deepStrictEqual(layoutFor(d, 2, 'top').bounds, { x: 0, y: 0, width: 1920, height: 380 });
});

test('reads the edge from the registry value', () => {
  const out = (n) => `\r\nHKEY_CURRENT_USER\\...\\StuckRects3\r\n    Settings    REG_BINARY    30000000FEFFFFFF030000000${n}0000003E00000028000000\r\n`;
  assert.deepStrictEqual([0, 1, 2, 3].map((n) => parseStuckRects(out(n))), ['left', 'top', 'right', 'bottom']);
  assert.strictEqual(parseStuckRects(out(9)), null);
  assert.strictEqual(parseStuckRects('ERROR: not found'), null);
});
