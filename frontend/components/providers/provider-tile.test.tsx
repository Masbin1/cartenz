import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProviderTile } from './provider-tile';

test('the tile shows the initials on the brand colour and is hidden from assistive tech', () => {
  const html = renderToStaticMarkup(<ProviderTile entry={{ color: '#4D6BFE', textIcon: 'DS' }} />);
  assert.ok(html.includes('DS'));
  assert.ok(html.includes('background-color:#4D6BFE'));
  assert.ok(html.includes('aria-hidden="true"'));
});

test('the large tile is larger than the default', () => {
  const small = renderToStaticMarkup(<ProviderTile entry={{ color: '#000', textIcon: 'X' }} />);
  const large = renderToStaticMarkup(<ProviderTile entry={{ color: '#000', textIcon: 'X' }} size="large" />);
  assert.ok(small.includes('h-10 w-10'));
  assert.ok(large.includes('h-14 w-14'));
});
