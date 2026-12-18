import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { CODEX_CONNECT_NOTICE, CodexConnectPanel } from './codex-connect-panel';

const noop = () => undefined;

test('the first step shows the risk notice before the sign-in action', () => {
  const html = renderToStaticMarkup(<CodexConnectPanel onConnected={noop} onCancel={noop} />);

  const notice = html.indexOf('Codex CLI');
  const action = html.indexOf('Open the ChatGPT sign-in');
  assert.ok(notice !== -1 && action !== -1);
  assert.ok(notice < action, 'the notice comes first');
});

test('the first step prepares the person for a page that cannot be reached', () => {
  const html = renderToStaticMarkup(<CodexConnectPanel onConnected={noop} onCancel={noop} />);
  assert.ok(html.includes('Step 1 of 2'));
  assert.ok(html.includes('cannot be reached'));
  assert.ok(!html.includes('codex-code'), 'no address field before the sign-in starts');
});

test('the notice names the consequence and the choice', () => {
  assert.match(CODEX_CONNECT_NOTICE, /breach of its terms/);
  assert.match(CODEX_CONNECT_NOTICE, /restrict/);
  assert.match(CODEX_CONNECT_NOTICE, /prepared to put at that risk/);
});
