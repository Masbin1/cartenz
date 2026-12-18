'use client';

import { api } from '@/lib/api';
import type { ModelProviderRow } from '@/lib/types';
import { OAuthConnectPanel, type OAuthConnectConfig } from './oauth-connect-panel';

/** Shown before the action, as the Claude one is. Exported so the test asserts the wording. */
export const CODEX_CONNECT_NOTICE =
  'This signs in with a ChatGPT subscription instead of an API key. Requests are sent as the ' +
  'Codex CLI, which OpenAI may treat as a breach of its terms and could restrict the account. ' +
  'Connect only an account you are prepared to put at that risk.';

/**
 * The Codex sign-in ends on an address that cannot load: OpenAI returns the
 * browser to a fixed port on the person's own machine, where nothing is listening.
 * That is expected, and the address bar still carries the code, so the person is
 * told to copy it rather than to fix the page.
 */
export const CODEX_CONFIG: OAuthConnectConfig = {
  idPrefix: 'codex',
  notice: CODEX_CONNECT_NOTICE,
  openLabel: 'Open the ChatGPT sign-in',
  startText:
    'A new tab opens at OpenAI. Sign in and approve access. The tab will then show a page that ' +
    'cannot be reached (localhost): that is expected.',
  codeText:
    'Copy the full address from that tab’s address bar (it starts with http://localhost:1455) ' +
    'and paste it here.',
  codeLabel: 'Address from the browser',
  codePlaceholder: 'http://localhost:1455/auth/callback?code=…',
  codeHint: 'The whole address, including everything after the question mark.',
  labelPlaceholder: 'ChatGPT (Codex)',
  loadModels: () => api.settings.codexModels(),
  start: () => api.settings.startCodexSignIn(),
  complete: (body) => api.settings.completeCodexSignIn(body),
};

/** Connecting a ChatGPT subscription through Codex. See `OAuthConnectPanel`. */
export function CodexConnectPanel({
  onConnected,
  onCancel,
}: {
  onConnected: (row: ModelProviderRow) => void;
  onCancel: () => void;
}) {
  return <OAuthConnectPanel config={CODEX_CONFIG} onConnected={onConnected} onCancel={onCancel} />;
}
