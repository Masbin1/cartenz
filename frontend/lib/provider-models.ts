import type { ClaudeModelCatalogue } from '@/lib/types';

/**
 * The models each API-key provider serves, so a person picks one and never has to
 * know or type a name, and a provider's page is never an empty list.
 *
 * Taken from 9router's provider registry (open-sse/providers/registry/*.js, MIT
 * licence, Copyright (c) 2024-2026 decolua and contributors), keeping only chat
 * models: embeddings, speech and image entries are left out, and so are 9router's
 * own virtual ids (a "-max" or "-none" suffix that it rewrites before calling).
 *
 * A fixed list goes stale. It is a convenience, not a statement of what a key can
 * use: the form's "Load models" button asks the endpoint itself, and any other
 * name can still be typed. Claude, Codex and Anthropic are not here: their lists
 * come from the server (`/settings/model-providers/oauth/*`), which owns them.
 *
 * Two lists come from a different service than the preset's endpoint, and are
 * narrowed rather than copied:
 *  - Qwen: the DashScope international endpoint, from 9router's "Alibaba Studio".
 *  - Kimi: 9router's registry describes Kimi Code (api.kimi.com/coding); the preset
 *    is the Moonshot platform (api.moonshot.ai). Only the general models are kept,
 *    not the coding-plan ids.
 */
export const PROVIDER_MODELS: Record<string, ClaudeModelCatalogue> = {
  openai: {
    defaultModel: 'gpt-5.4-mini',
    models: [
      { id: 'gpt-5.5', name: 'GPT-5.5' },
      { id: 'gpt-5.4', name: 'GPT-5.4' },
      { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
      { id: 'gpt-5.4-nano', name: 'GPT-5.4 Nano' },
      { id: 'gpt-5.2', name: 'GPT-5.2' },
      { id: 'gpt-5.1', name: 'GPT-5.1' },
      { id: 'gpt-5', name: 'GPT-5' },
      { id: 'gpt-5-mini', name: 'GPT-5 Mini' },
      { id: 'gpt-5-nano', name: 'GPT-5 Nano' },
      { id: 'gpt-4.1', name: 'GPT-4.1' },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' },
      { id: 'gpt-4.1-nano', name: 'GPT-4.1 Nano' },
      { id: 'gpt-4o', name: 'GPT-4o' },
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini' },
      { id: 'o3', name: 'O3' },
      { id: 'o3-mini', name: 'O3 Mini' },
      { id: 'o3-pro', name: 'O3 Pro' },
      { id: 'o4-mini', name: 'O4 Mini' },
    ],
  },
  deepseek: {
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek V3.2 Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek V3.2 Reasoner' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
    ],
  },
  qwen: {
    defaultModel: 'qwen3.5-plus',
    models: [
      { id: 'qwen3.5-plus', name: 'Qwen3.5 Plus' },
      { id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' },
      { id: 'qwen3-coder-next', name: 'Qwen3 Coder Next' },
      { id: 'kimi-k2.5', name: 'Kimi K2.5' },
      { id: 'glm-5', name: 'GLM 5' },
      { id: 'glm-4.7', name: 'GLM 4.7' },
      { id: 'MiniMax-M2.5', name: 'MiniMax M2.5' },
    ],
  },
  kimi: {
    defaultModel: 'kimi-k2.5',
    models: [
      { id: 'kimi-k3', name: 'Kimi K3' },
      { id: 'kimi-k2.6', name: 'Kimi K2.6' },
      { id: 'kimi-k2.5', name: 'Kimi K2.5' },
      { id: 'kimi-k2.5-thinking', name: 'Kimi K2.5 Thinking' },
      { id: 'kimi-latest', name: 'Kimi Latest' },
    ],
  },
  gemini: {
    defaultModel: 'gemini-2.5-flash',
    models: [
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash' },
      { id: 'gemini-3.6-flash', name: 'Gemini 3.6 Flash' },
      { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite' },
      { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview' },
      { id: 'gemini-3.1-flash-lite-preview', name: 'Gemini 3.1 Flash Lite Preview' },
      { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash Preview' },
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite' },
      { id: 'gemma-4-31b-it', name: 'Gemma 4 31B IT' },
    ],
  },
  groq: {
    defaultModel: 'llama-3.3-70b-versatile',
    models: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B' },
      { id: 'meta-llama/llama-4-maverick-17b-128e-instruct', name: 'Llama 4 Maverick' },
      { id: 'qwen/qwen3-32b', name: 'Qwen3 32B' },
      { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B' },
    ],
  },
};

/** The fixed list for a provider card, or null where the server or the endpoint owns it. */
export function staticModelsFor(providerKey: string): ClaudeModelCatalogue | null {
  return PROVIDER_MODELS[providerKey] ?? null;
}
