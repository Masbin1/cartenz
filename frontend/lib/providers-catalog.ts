import type { ModelProviderPreset, ModelProviderRow } from '@/lib/types';
import { PRESETS } from '@/lib/provider-presets';

/**
 * The providers the portal shows as cards, and how a stored provider row is
 * assigned to one.
 *
 * Presentation only. The server stores a flat, ordered list of rows (the
 * failover chain); a "provider" here is a way of grouping those rows for a person
 * who thinks "my DeepSeek connections", not "priority 3". Colours and initials are
 * taken from 9router's provider registry (MIT licence, Copyright (c) 2024-2026
 * decolua and contributors); no vendor logo is used.
 */

export type ProviderGroup = 'oauth' | 'apikey';

export interface ProviderEntry {
  /** The path segment: /providers/<key>. */
  key: string;
  name: string;
  group: ProviderGroup;
  color: string;
  textIcon: string;
  /** False when the card is listed but cannot be connected yet. */
  available: boolean;
  /** Where to obtain an account or a key. */
  link?: { label: string; href: string };
  /** Shown above the connections, for providers that need a caution. */
  notice?: string;
  /** The preset that pre-fills a new API-key connection. */
  presetId?: string;
  /** Host names that identify an openai-compatible row as belonging here. */
  hosts?: readonly string[];
}

const OAUTH_NOTICE =
  'This provider uses a subscription sign-in that is not officially licensed for proxy or ' +
  'router use. The account may be restricted or banned. Use at your own risk.';

export const PROVIDERS_CATALOG: readonly ProviderEntry[] = [
  {
    key: 'claude-code',
    name: 'Claude Code',
    group: 'oauth',
    color: '#D97757',
    textIcon: 'CC',
    available: true,
    link: { label: 'Sign up / Learn more', href: 'https://claude.ai' },
    notice: OAUTH_NOTICE,
  },
  {
    key: 'openai-codex',
    name: 'OpenAI Codex',
    group: 'oauth',
    color: '#3B82F6',
    textIcon: 'CX',
    available: true,
    link: { label: 'Sign up / Learn more', href: 'https://chatgpt.com/codex' },
    notice: OAUTH_NOTICE,
  },
  {
    key: 'anthropic',
    name: 'Anthropic',
    group: 'apikey',
    color: '#D97757',
    textIcon: 'AN',
    available: true,
    presetId: 'anthropic',
    link: { label: 'Get an API key', href: 'https://console.anthropic.com/settings/keys' },
  },
  {
    key: 'openai',
    name: 'OpenAI',
    group: 'apikey',
    color: '#10A37F',
    textIcon: 'OA',
    available: true,
    presetId: 'openai',
    hosts: ['api.openai.com'],
    link: { label: 'Get an API key', href: 'https://platform.openai.com/api-keys' },
  },
  {
    key: 'deepseek',
    name: 'DeepSeek',
    group: 'apikey',
    color: '#4D6BFE',
    textIcon: 'DS',
    available: true,
    presetId: 'deepseek',
    hosts: ['api.deepseek.com'],
    link: { label: 'Get an API key', href: 'https://platform.deepseek.com/api_keys' },
  },
  {
    key: 'qwen',
    name: 'Qwen',
    group: 'apikey',
    color: '#8B3DFE',
    textIcon: 'QW',
    available: true,
    presetId: 'qwen',
    hosts: ['dashscope-intl.aliyuncs.com', 'dashscope.aliyuncs.com'],
    link: { label: 'Get an API key', href: 'https://modelstudio.console.alibabacloud.com/?apiKey=1' },
  },
  {
    key: 'kimi',
    name: 'Kimi',
    group: 'apikey',
    color: '#1E3A8A',
    textIcon: 'KM',
    available: true,
    presetId: 'kimi',
    hosts: ['api.moonshot.ai', 'api.moonshot.cn'],
    link: { label: 'Get an API key', href: 'https://platform.moonshot.ai/console/api-keys' },
  },
  {
    key: 'gemini',
    name: 'Gemini',
    group: 'apikey',
    color: '#4285F4',
    textIcon: 'GE',
    available: true,
    presetId: 'gemini',
    hosts: ['generativelanguage.googleapis.com'],
    link: { label: 'Get an API key', href: 'https://aistudio.google.com/app/apikey' },
  },
  {
    key: 'groq',
    name: 'Groq',
    group: 'apikey',
    color: '#F55036',
    textIcon: 'GQ',
    available: true,
    presetId: 'groq',
    hosts: ['api.groq.com'],
    link: { label: 'Get an API key', href: 'https://console.groq.com/keys' },
  },
  {
    key: 'custom',
    name: 'Custom endpoint',
    group: 'apikey',
    color: '#64748B',
    textIcon: 'CU',
    available: true,
    presetId: 'local-gateway',
  },
];

export function findProvider(key: string): ProviderEntry | undefined {
  return PROVIDERS_CATALOG.find((entry) => entry.key === key);
}

export function presetFor(entry: ProviderEntry): ModelProviderPreset | undefined {
  return entry.presetId ? PRESETS.find((preset) => preset.id === entry.presetId) : undefined;
}

function hostOf(baseUrl: string | null): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Which provider card a stored row belongs to.
 *
 * A signed-in Claude row and an Anthropic key row are different cards, because
 * they are connected differently and carry different cautions. An
 * openai-compatible row is matched by its host; anything unrecognised (a local
 * gateway, a self-hosted model, the scripted mock) is a custom endpoint rather
 * than being dropped from view.
 */
export function providerKeyOf(
  row: Pick<ModelProviderRow, 'providerId' | 'authKind' | 'baseUrl'>,
): string {
  if (row.providerId === 'codex-oauth') return 'openai-codex';
  if (row.providerId === 'claude-oauth' || row.authKind === 'oauth') return 'claude-code';
  if (row.providerId === 'anthropic') return 'anthropic';
  if (row.providerId === 'openai-compatible') {
    const host = hostOf(row.baseUrl);
    const match = PROVIDERS_CATALOG.find((entry) => host && entry.hosts?.includes(host));
    if (match) return match.key;
  }
  return 'custom';
}

export function rowsFor(
  rows: readonly ModelProviderRow[],
  key: string,
): ModelProviderRow[] {
  return rows.filter((row) => providerKeyOf(row) === key);
}

/** A short, plain count for a card: "2 connections", "No connections". */
export function connectionSummary(rows: readonly ModelProviderRow[]): {
  text: string;
  active: boolean;
} {
  if (rows.length === 0) return { text: 'No connections', active: false };
  const enabled = rows.filter((row) => row.enabled).length;
  const total = `${rows.length} ${rows.length === 1 ? 'connection' : 'connections'}`;
  if (enabled === 0) return { text: `${total}, all disabled`, active: false };
  if (enabled === rows.length) {
    return { text: rows.length === 1 ? '1 connected' : `${rows.length} connected`, active: true };
  }
  return { text: `${enabled} of ${total} active`, active: true };
}

/**
 * The full chain order after moving one row a step among its own provider's rows.
 *
 * The server's order is one list across every provider, so "up" for a DeepSeek
 * connection means swapping places with the next DeepSeek connection above it,
 * leaving every other row where it was. Null when there is nowhere to move.
 */
export function orderAfterMove(
  allRowsInOrder: readonly Pick<ModelProviderRow, 'id'>[],
  groupIds: readonly string[],
  rowId: string,
  direction: -1 | 1,
): string[] | null {
  const ids = allRowsInOrder.map((row) => row.id);
  const inGroup = ids.filter((id) => groupIds.includes(id));
  const at = inGroup.indexOf(rowId);
  const neighbour = inGroup[at + direction];
  if (at === -1 || neighbour === undefined) return null;

  const next = [...ids];
  const a = next.indexOf(rowId);
  const b = next.indexOf(neighbour);
  [next[a], next[b]] = [next[b], next[a]];
  return next;
}
