import type { ModelProviderPreset } from '@/lib/types';

/**
 * Ready-made configurations, mirrored from `MODEL_PROVIDER_PRESETS` in
 * `backend/src/core/enums.ts`. There is no endpoint that serves them, so the two
 * lists are kept in step by hand; the fields that matter and cannot be guessed
 * are `baseUrl` and `structuredOutputs`, and both are copied exactly.
 */
export const PRESETS: ModelProviderPreset[] = [
  {
    id: 'hermes',
    label: 'Hermes (Claude engine)',
    providerId: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:20128/v1',
    model: 'cc/claude-sonnet-5',
    structuredOutputs: true,
    detail:
      'Claude as the agent engine, through the local gateway. Set this as priority 1 and ' +
      'add a second provider below it as the maintenance fallback.',
  },
  {
    id: 'local-gateway',
    label: 'Local gateway (9router / Hermes)',
    providerId: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:20128/v1',
    model: '',
    structuredOutputs: true,
    detail: 'A gateway on this machine. Load its model list rather than guessing a name.',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    providerId: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    structuredOutputs: false,
    detail: 'Enforces JSON objects rather than schemas, so schema checking falls to the SDK.',
  },
  {
    id: 'qwen',
    label: 'Qwen (Alibaba Model Studio)',
    providerId: 'openai-compatible',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    model: '',
    structuredOutputs: false,
    detail:
      'Qwen models through Alibaba Model Studio (pay-as-you-go key). Not the Coding or ' +
      'Token Plan subscription, which use other hosts and keys. Load the model list after ' +
      'entering the key.',
  },
  {
    id: 'kimi',
    label: 'Kimi (Moonshot)',
    providerId: 'openai-compatible',
    baseUrl: 'https://api.moonshot.ai/v1',
    model: '',
    structuredOutputs: false,
    detail:
      'Kimi models through the Moonshot open platform (API key from platform.moonshot.ai). ' +
      'Load the model list after entering the key.',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    providerId: 'openai-compatible',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: '',
    structuredOutputs: false,
    detail:
      'Gemini through the OpenAI-compatible endpoint Google provides (API key from Google ' +
      'AI Studio). Load the model list after entering the key.',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    providerId: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    structuredOutputs: true,
    detail: 'OpenAI directly.',
  },
  {
    id: 'groq',
    label: 'Groq',
    providerId: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    structuredOutputs: true,
    detail: 'Open-weight models, served fast.',
  },
  {
    id: 'anthropic',
    label: 'Anthropic direct',
    providerId: 'anthropic',
    baseUrl: '',
    model: 'claude-sonnet-4-5',
    structuredOutputs: true,
    detail: 'Claude models, called directly rather than through a gateway.',
  },
];
