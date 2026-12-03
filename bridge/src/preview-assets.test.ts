import assert from 'node:assert/strict';
import test from 'node:test';
import { PREVIEW_MAX_BYTES } from './protocol/session-preview.js';
import { PreviewAssetLimitError, renderPreviewAssets } from './preview-assets.js';

test('resolves registered image candidates relative to the entry and preserves unrelated markup verbatim', () => {
  const asset = { mime: 'image/png', bytes: Buffer.from([0, 255, 32]) };
  const assets = new Map([['images/a b.png', asset]]);
  const untouched = '<!-- <img src="../images/a b.png"> --><img src="../../images/a%20b.png"><a href="../second.html">Next</a><img src="//example.org/images/a%20b.png">';
  const source = untouched + '<picture><source srcset="../images/a%20b.png?v=2 1x, ../images/a%20b.png 2x"></picture>';
  assert.equal(renderPreviewAssets(source, 'pages/first.html', assets),
    untouched + '<picture><source srcset="data:image/png;base64,AP8g 1x, data:image/png;base64,AP8g 2x"></picture>');
});

test('stops repeated references that would expand a small entry beyond the transfer limit', () => {
  const assets = new Map([['large.png', { mime: 'image/png', bytes: Buffer.alloc(PREVIEW_MAX_BYTES / 2) }]]);
  assert.throws(() => renderPreviewAssets('<img src="large.png"><img src="large.png">', 'entry.html', assets), PreviewAssetLimitError);
});
