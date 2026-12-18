import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClaudeModelSelect, modelOptions } from './claude-model-select';

const catalogue = {
  models: [
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  ],
  defaultModel: 'claude-sonnet-5-5',
};

const noop = () => undefined;

test('the options are the catalogue, in order', () => {
  assert.deepEqual(
    modelOptions(catalogue, 'claude-opus-5-5').map((option) => option.value),
    ['claude-sonnet-5-5', 'claude-opus-5-5'],
  );
});

test('a name the list does not have is kept and marked, not silently replaced', () => {
  const options = modelOptions(catalogue, 'claude-sonnet-4-5');
  const kept = options.find((option) => option.value === 'claude-sonnet-4-5');
  assert.ok(kept, 'the stored name is still offered');
  assert.match(kept.label, /not in the list/);
});

test('an empty value adds nothing extra', () => {
  assert.equal(modelOptions(catalogue, '').length, 2);
});

test('with the list loaded it renders a dropdown with the default selected', () => {
  const html = renderToStaticMarkup(
    <ClaudeModelSelect id="m" value="" onChange={noop} catalogue={catalogue} />,
  );
  assert.ok(html.includes('<select'));
  assert.ok(html.includes('Claude Sonnet 5.5'));
  assert.ok(html.includes('Use a different name'));
  assert.match(html, /<option value="claude-sonnet-5-5" selected/);
});

test('without the list it falls back to a text box, so the form is never blocked', () => {
  const html = renderToStaticMarkup(
    <ClaudeModelSelect id="m" value="" onChange={noop} catalogue={null} />,
  );
  assert.ok(html.includes('<input'));
  assert.ok(!html.includes('<select'));
});
