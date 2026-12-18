import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CLAUDE_CONNECT_NOTICE,
  ClaudeConnectPanel,
  connectStep,
} from './claude-connect-panel';

/**
 * The panel is rendered to static markup, so these cover what a person is shown
 * at the first step: the warning about what connecting means, the action, and the
 * absence of the second step's fields. The click-through is covered at the API
 * layer on the backend; the step order is a pure function tested below.
 */

const noop = () => undefined;

test('the first step shows the risk notice before the sign-in action', () => {
  const html = renderToStaticMarkup(<ClaudeConnectPanel onConnected={noop} onCancel={noop} />);

  const notice = html.indexOf('Claude Code client');
  const action = html.indexOf('Open the Claude sign-in');
  assert.ok(notice !== -1, 'the notice is shown');
  assert.ok(action !== -1, 'the sign-in action is shown');
  assert.ok(notice < action, 'the notice comes first');
});

test('the first step does not show the code field', () => {
  const html = renderToStaticMarkup(<ClaudeConnectPanel onConnected={noop} onCancel={noop} />);
  assert.ok(!html.includes('claude-code'), 'no code input before the sign-in starts');
  assert.ok(html.includes('Step 1 of 2'));
});

test('the notice names the consequence and the choice', () => {
  assert.match(CLAUDE_CONNECT_NOTICE, /breach of its terms/);
  assert.match(CLAUDE_CONNECT_NOTICE, /restrict/);
  assert.match(CLAUDE_CONNECT_NOTICE, /prepared to put at that risk/);
});

test('the step follows whether a sign-in has been started', () => {
  assert.equal(connectStep(null), 'start');
  assert.equal(connectStep({ flowId: 'f', authorizeUrl: 'https://example.test/a' }), 'code');
});
