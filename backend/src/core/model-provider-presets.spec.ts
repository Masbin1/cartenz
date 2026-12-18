import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { MODEL_PROVIDER_IDS, MODEL_PROVIDER_PRESETS, isLoopbackUrl } from './enums';

/**
 * The preset list is offered in the portal and fills a form; a wrong entry costs an
 * operator a confusing failure at first use, so the rules a preset must satisfy are
 * checked here rather than discovered with a live key.
 */
describe('MODEL_PROVIDER_PRESETS', () => {
  it('has unique ids', () => {
    const ids = MODEL_PROVIDER_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('stores every preset as an existing provider kind', () => {
    for (const preset of MODEL_PROVIDER_PRESETS) {
      expect(MODEL_PROVIDER_IDS).toContain(preset.providerId);
    }
  });

  it('keeps a remote endpoint on https and never embeds a credential in the URL', () => {
    for (const preset of MODEL_PROVIDER_PRESETS) {
      if (!preset.baseUrl) continue;
      const url = new URL(preset.baseUrl);
      expect(url.username).toBe('');
      expect(url.password).toBe('');
      if (!isLoopbackUrl(preset.baseUrl)) {
        expect(url.protocol).toBe('https:');
      }
    }
  });

  it('gives every openai-compatible preset a base URL', () => {
    for (const preset of MODEL_PROVIDER_PRESETS) {
      if (preset.providerId === 'openai-compatible') {
        expect(preset.baseUrl).not.toBe('');
      }
    }
  });

  it('offers Qwen, Kimi and Gemini as direct presets', () => {
    for (const id of ['qwen', 'kimi', 'gemini']) {
      const preset = MODEL_PROVIDER_PRESETS.find((candidate) => candidate.id === id);
      expect(preset).toBeDefined();
      expect(preset?.providerId).toBe('openai-compatible');
      expect(isLoopbackUrl(preset?.baseUrl)).toBe(false);
    }
  });

  /**
   * The portal keeps its own copy (there is no endpoint serving the list), so a
   * preset added on one side only would silently never appear. Skipped when the
   * frontend is not part of the checkout the tests run in.
   */
  it('is mirrored in the portal preset list', () => {
    const page = join(__dirname, '../../../frontend/lib/provider-presets.ts');
    if (!existsSync(page)) return;
    const source = readFileSync(page, 'utf8');
    for (const preset of MODEL_PROVIDER_PRESETS) {
      expect(source).toContain(`id: '${preset.id}'`);
      if (preset.baseUrl) expect(source).toContain(`baseUrl: '${preset.baseUrl}'`);
    }
  });
});
