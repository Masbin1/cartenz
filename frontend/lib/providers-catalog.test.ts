import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDERS_CATALOG,
  connectionSummary,
  findProvider,
  orderAfterMove,
  presetFor,
  providerKeyOf,
  rowsFor,
} from './providers-catalog';
import { PRESETS } from './provider-presets';
import type { ModelProviderRow } from './types';

const row = (over: Partial<ModelProviderRow>): ModelProviderRow => ({
  id: 'r',
  priority: 1,
  label: 'x',
  enabled: true,
  providerId: 'openai-compatible',
  model: null,
  baseUrl: null,
  hasApiKey: true,
  authKind: 'api-key',
  structuredOutputs: null,
  warning: null,
  updatedAt: null,
  userSelectable: false,
  displayLabel: null,
  allowedModels: [],
  ...over,
});

test('every card key is unique and every preset a card names exists', () => {
  const keys = PROVIDERS_CATALOG.map((entry) => entry.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const entry of PROVIDERS_CATALOG) {
    if (entry.presetId) {
      assert.ok(PRESETS.some((preset) => preset.id === entry.presetId), entry.key);
    }
  }
});

test('a signed-in row belongs to its own card: Claude Code, or OpenAI Codex', () => {
  assert.equal(providerKeyOf(row({ providerId: 'claude-oauth', authKind: 'oauth' })), 'claude-code');
  assert.equal(providerKeyOf(row({ providerId: 'codex-oauth', authKind: 'oauth' })), 'openai-codex');
  assert.equal(providerKeyOf(row({ providerId: 'codex-oauth', authKind: 'oauth', baseUrl: 'https://api.deepseek.com' })), 'openai-codex');
  assert.equal(providerKeyOf(row({ providerId: 'anthropic' })), 'anthropic');
});

test('an openai-compatible row is matched by its host', () => {
  const key = (baseUrl: string) => providerKeyOf(row({ baseUrl }));
  assert.equal(key('https://api.deepseek.com'), 'deepseek');
  assert.equal(key('https://api.openai.com/v1'), 'openai');
  assert.equal(key('https://dashscope-intl.aliyuncs.com/compatible-mode/v1'), 'qwen');
  assert.equal(key('https://api.moonshot.ai/v1'), 'kimi');
  assert.equal(key('https://generativelanguage.googleapis.com/v1beta/openai'), 'gemini');
  assert.equal(key('https://api.groq.com/openai/v1'), 'groq');
});

test('anything unrecognised is a custom endpoint rather than dropped', () => {
  assert.equal(providerKeyOf(row({ baseUrl: 'http://127.0.0.1:20128/v1' })), 'custom');
  assert.equal(providerKeyOf(row({ baseUrl: 'not a url' })), 'custom');
  assert.equal(providerKeyOf(row({ providerId: 'mock', baseUrl: null })), 'custom');
});

test('a host that merely contains a known name does not match', () => {
  assert.equal(providerKeyOf(row({ baseUrl: 'https://api.deepseek.com.evil.test/v1' })), 'custom');
});

test('every row lands on exactly one card', () => {
  const rows = [
    row({ id: '1', baseUrl: 'https://api.deepseek.com' }),
    row({ id: '2', providerId: 'claude-oauth', authKind: 'oauth' }),
    row({ id: '3', baseUrl: 'http://localhost:1/v1' }),
  ];
  const counted = PROVIDERS_CATALOG.reduce((sum, entry) => sum + rowsFor(rows, entry.key).length, 0);
  assert.equal(counted, rows.length);
});

test('the connection summary reads plainly', () => {
  assert.deepEqual(connectionSummary([]), { text: 'No connections', active: false });
  assert.deepEqual(connectionSummary([row({})]), { text: '1 connected', active: true });
  assert.deepEqual(connectionSummary([row({}), row({})]), { text: '2 connected', active: true });
  assert.deepEqual(connectionSummary([row({ enabled: false })]), {
    text: '1 connection, all disabled',
    active: false,
  });
  assert.deepEqual(connectionSummary([row({}), row({ enabled: false })]), {
    text: '1 of 2 connections active',
    active: true,
  });
});

test('moving a row swaps it with its neighbour in the same provider only', () => {
  const all = [{ id: 'a' }, { id: 'x' }, { id: 'b' }, { id: 'y' }, { id: 'c' }];
  const group = ['a', 'b', 'c'];
  assert.deepEqual(orderAfterMove(all, group, 'b', -1), ['b', 'x', 'a', 'y', 'c']);
  assert.deepEqual(orderAfterMove(all, group, 'b', 1), ['a', 'x', 'c', 'y', 'b']);
});

test('there is nowhere to move the first row up or the last row down', () => {
  const all = [{ id: 'a' }, { id: 'b' }];
  assert.equal(orderAfterMove(all, ['a', 'b'], 'a', -1), null);
  assert.equal(orderAfterMove(all, ['a', 'b'], 'b', 1), null);
  assert.equal(orderAfterMove(all, ['a', 'b'], 'zzz', 1), null);
});

test('findProvider and presetFor resolve', () => {
  assert.equal(findProvider('deepseek')?.name, 'DeepSeek');
  assert.equal(findProvider('nope'), undefined);
  assert.equal(presetFor(findProvider('deepseek')!)?.baseUrl, 'https://api.deepseek.com');
  assert.equal(presetFor(findProvider('claude-code')!), undefined);
});

test('every API-key provider with a fixed list has models, unique ids and a default that is in the list', async () => {
  const { PROVIDER_MODELS, staticModelsFor } = await import('./provider-models');
  for (const [key, catalogue] of Object.entries(PROVIDER_MODELS)) {
    assert.ok(findProvider(key), `${key} is a provider card`);
    assert.ok(catalogue.models.length > 0, `${key} has models`);
    const ids = catalogue.models.map((model) => model.id);
    assert.equal(new Set(ids).size, ids.length, `${key} ids are unique`);
    assert.ok(ids.includes(catalogue.defaultModel), `${key} default is listed`);
    assert.ok(catalogue.models.every((model) => model.id && model.name), `${key} entries are complete`);
  }
  assert.equal(staticModelsFor('claude-code'), null);
  assert.equal(staticModelsFor('custom'), null);
});

test('no API-key card is left without a model source', async () => {
  const { staticModelsFor } = await import('./provider-models');
  // Anthropic is served by the server (it shares the Claude list), and a custom
  // endpoint has no fixed list: its models depend on the endpoint. Every other
  // key provider must have its own list.
  const withoutList = PROVIDERS_CATALOG.filter(
    (entry) => entry.group === 'apikey' && !staticModelsFor(entry.key),
  ).map((entry) => entry.key);
  assert.deepEqual(withoutList.sort(), ['anthropic', 'custom']);
});

test('a preset names a model only when the fixed list contains it', async () => {
  const { staticModelsFor } = await import('./provider-models');
  for (const preset of PRESETS) {
    const list = staticModelsFor(preset.id);
    if (list && preset.model) {
      assert.ok(
        list.models.some((model) => model.id === preset.model),
        `${preset.id} preset model ${preset.model} is in its list`,
      );
    }
  }
});
