import type { ClaudeModelCatalogue } from '@/lib/types';

/**
 * Model lists sourced from 9router's provider registry (open-sse/providers/registry/*.js,
 * MIT licence, Copyright (c) 2024-2026 decolua and contributors).
 * Chat/LLM models only — embeddings, TTS, STT, image entries excluded.
 * Claude Code and OpenAI Codex are listed here for the combo picker; the provider
 * pages use the live server list instead.
 */
export const PROVIDER_MODELS: Record<string, ClaudeModelCatalogue> = {
  'claude-code': {
    defaultModel: 'claude-fable-5-2',
    models: [
      { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-opus-5', name: 'Claude Opus 5' },
      { id: 'claude-fable-5', name: 'Claude Fable 5' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
      { id: 'claude-haiku-4-5-20251001', name: 'Claude 4.5 Haiku' },
    ],
  },
  'openai-codex': {
    defaultModel: 'gpt-6.3-astra',
    models: [
      { id: 'gpt-6.3-astra', name: 'GPT 6.3 Astra' },
      { id: 'gpt-6.3-astra[1m]', name: 'GPT 6.3 Astra (extended context)' },
      { id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' },
      { id: 'gpt-6.2-sol[1m]', name: 'GPT 6.2 Sol (extended context)' },
      { id: 'gpt-6.2-astra', name: 'GPT 6.2 Astra' },
      { id: 'gpt-6.2-astra[1m]', name: 'GPT 6.2 Astra (extended context)' },
      { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol' },
      { id: 'gpt-6.1-terra', name: 'GPT 6.1 Terra' },
      { id: 'gpt-6-astra', name: 'GPT 6.0 Astra' },
      { id: 'gpt-6-astra[1m]', name: 'GPT 6.0 Astra (extended context)' },
      { id: 'gpt-6-sol', name: 'GPT 6.0 Sol' },
      { id: 'gpt-6-sol[1m]', name: 'GPT 6.0 Sol (extended context)' },
      { id: 'gpt-6-luna', name: 'GPT 6.0 Luna' },
      { id: 'gpt-6-luna[1m]', name: 'GPT 6.0 Luna (extended context)' },
      { id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol' },
      { id: 'gpt-5.6-sol[1m]', name: 'GPT 5.6 Sol (extended context)' },
      { id: 'gpt-5.6-sol-review', name: 'GPT 5.6 Sol Review' },
      { id: 'gpt-5.6-terra', name: 'GPT 5.6 Terra' },
      { id: 'gpt-5.6-terra[1m]', name: 'GPT 5.6 Terra (extended context)' },
      { id: 'gpt-5.6-terra-review', name: 'GPT 5.6 Terra Review' },
      { id: 'gpt-5.6-luna', name: 'GPT 5.6 Luna' },
      { id: 'gpt-5.6-luna[1m]', name: 'GPT 5.6 Luna (extended context)' },
      { id: 'gpt-5.6-luna-review', name: 'GPT 5.6 Luna Review' },
      { id: 'gpt-daybreak-blue-latest', name: 'GPT Daybreak Blue' },
      { id: 'gpt-reserve', name: 'GPT Reserve' },
      { id: 'codex-auto-review', name: 'Codex Auto Review' },
    ],
  },
  'anthropic': {
    defaultModel: 'claude-sonnet-4-20250514',
    models: [
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4' },
      { id: 'claude-opus-4-20250514', name: 'Claude Opus 4' },
      { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet' },
    ],
  },
  'openai': {
    defaultModel: 'gpt-5.5',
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
      { id: 'gpt-4o', name: 'GPT-4o' },
      { id: 'gpt-4o-mini', name: 'GPT-4o Mini' },
      { id: 'gpt-4-turbo', name: 'GPT-4 Turbo' },
      { id: 'gpt-4.1', name: 'GPT-4.1' },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' },
      { id: 'gpt-4.1-nano', name: 'GPT-4.1 Nano' },
      { id: 'o3', name: 'O3' },
      { id: 'o3-mini', name: 'O3 Mini' },
      { id: 'o3-pro', name: 'O3 Pro' },
      { id: 'o4-mini', name: 'O4 Mini' },
      { id: 'o1', name: 'O1' },
      { id: 'o1-mini', name: 'O1 Mini' },
    ],
  },
  'deepseek': {
    defaultModel: 'deepseek-v4-pro',
    models: [
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'deepseek-v4-pro-max', name: 'DeepSeek V4 Pro Max' },
      { id: 'deepseek-v4-pro-none', name: 'DeepSeek V4 Pro No Thinking' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
      { id: 'deepseek-v4-flash-vision-exp', name: 'DeepSeek V4 Flash Vision (Exp)' },
      { id: 'deepseek-chat', name: 'DeepSeek V3.2 Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek V3.2 Reasoner' },
    ],
  },
  'qwen': {
    defaultModel: 'auto',
    models: [
      { id: 'auto', name: 'Auto' },
      { id: 'qwen4-max', name: 'Qwen4 Max' },
      { id: 'qwen4-max-preview', name: 'Qwen4 Max Preview' },
      { id: 'qwen3.8-max', name: 'Qwen3.8 Max' },
      { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash' },
      { id: 'qwen3.7-max', name: 'Qwen3.7 Max' },
      { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus' },
      { id: 'qwen3.6-flash', name: 'Qwen3.6 Flash' },
      { id: 'glm-5.3', name: 'GLM 5.3' },
      { id: 'glm-5.2', name: 'GLM 5.2' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro 0813' },
      { id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash 0731' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017' },
    ],
  },
  'kimi': {
    defaultModel: 'kimi-k3',
    models: [
      { id: 'kimi-k3', name: 'Kimi K3' },
      { id: 'k3', name: 'Kimi K3 (Code)' },
      { id: 'k3.1-pro', name: 'Kimi K3.1 Pro (Code)' },
      { id: 'k3.1-pro-highspeed', name: 'Kimi K3.1 Pro Highspeed (Code)' },
      { id: 'kimi-for-coding', name: 'Kimi for Coding' },
      { id: 'kimi-for-coding-highspeed', name: 'Kimi for Coding Highspeed' },
      { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code' },
      { id: 'kimi-k2.7-code-highspeed', name: 'Kimi K2.7 Code Highspeed' },
      { id: 'kimi-k2.6', name: 'Kimi K2.6' },
      { id: 'kimi-k2.5', name: 'Kimi K2.5' },
      { id: 'kimi-k2.5-thinking', name: 'Kimi K2.5 Thinking' },
      { id: 'kimi-latest', name: 'Kimi Latest' },
    ],
  },
  'gemini': {
    defaultModel: 'gemini-4-hydrogen',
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
  'groq': {
    defaultModel: 'llama-3.3-70b-versatile',
    models: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B' },
      { id: 'meta-llama/llama-4-maverick-17b-128e-instruct', name: 'Llama 4 Maverick' },
      { id: 'qwen/qwen3-32b', name: 'Qwen3 32B' },
      { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B' },
    ],
  },
};

/**
 * OAuth providers and Anthropic are listed in PROVIDER_MODELS for the combo picker,
 * but their provider pages use the live server list — staticModelsFor returns null for them.
 */
const OAUTH_PROVIDER_KEYS = new Set(['claude-code', 'openai-codex', 'anthropic']);

/** The fixed list for a provider card, or null where the server or the endpoint owns it. */
export function staticModelsFor(providerKey: string): ClaudeModelCatalogue | null {
  if (OAUTH_PROVIDER_KEYS.has(providerKey)) return null;
  return PROVIDER_MODELS[providerKey] ?? null;
}
