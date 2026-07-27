import assert from 'node:assert/strict';
import test from 'node:test';

import { gridColumns } from '../js/grid/grid-app.mjs';
import { TileView } from '../js/grid/tile-view.mjs';

test('gridColumns picks the squarest layout for common camera counts', () => {
  assert.equal(gridColumns(16), 4);
  assert.equal(gridColumns(9), 3);
  assert.equal(gridColumns(4), 2);
  assert.equal(gridColumns(1), 1);
});

test('gridColumns rounds up so every camera gets a cell', () => {
  // 15 cameras need 4 columns (4x4 with one gap), not 3 (which fits only 9).
  assert.equal(gridColumns(15), 4);
  assert.equal(gridColumns(5), 3);
  assert.equal(gridColumns(2), 2);
});

test('gridColumns never returns zero columns', () => {
  assert.equal(gridColumns(0), 1);
});

test('keeps the HEVC canvas context-free for OffscreenCanvas transfer', () => {
  const contexts = [];
  const document = {
    createElement(tag) {
      return {
        tag,
        className: '',
        classList: { add() {}, remove() {}, toggle() {} },
        dataset: {},
        append() {},
        appendChild() {},
        getContext(type) {
          contexts.push({ tag, type, element: this });
          return { canvas: this };
        },
      };
    },
  };

  const view = new TileView({ document, index: 0 });

  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].element, view.nativeCanvas);
  assert.notEqual(contexts[0].element, view.canvas);
});
