'use client';

import { api } from '@/lib/api';
import type { ModelProviderRow } from '@/lib/types';
import {
  OAuthConnectPanel,
  connectStep,
  type OAuthConnectConfig,
} from '@/components/providers/oauth-connect-panel';

export { connectStep };

/**
 * What a person must know before connecting, shown at the point of choice rather
 * than in documentation. Exported so the test asserts the wording is there.
 */
export const CLAUDE_CONNECT_NOTICE =
  'This signs in with a Claude subscription instead of an API key. Requests are sent as the ' +
  'Claude Code client, which Anthropic may treat as a breach of its terms and could restrict ' +
  'the account. Connect only an account you are prepared to put at that risk.';

const CLAUDE_CONFIG: OAuthConnectConfig = {
  idPrefix: 'claude',
  notice: CLAUDE_CONNECT_NOTICE,
  openLabel: 'Open the Claude sign-in',
  startText:
    'A new tab opens at Claude. Sign in and approve access, then copy the code it shows.',
  codeText: 'Paste the code from the Claude tab.',
  codeLabel: 'Code',
  codePlaceholder: 'Paste the code shown after signing in',
  codeHint: 'Either the code on its own, or the whole address if the page sent you to one.',
  labelPlaceholder: 'Claude (subscription)',
  loadModels: () => api.settings.claudeModels(),
  start: () => api.settings.startClaudeSignIn(),
  complete: (body) => api.settings.completeClaudeSignIn(body),
};

/** Connecting a Claude subscription. See `OAuthConnectPanel`. */
export function ClaudeConnectPanel({
  onConnected,
  onCancel,
}: {
  onConnected: (row: ModelProviderRow) => void;
  onCancel: () => void;
}) {
  return <OAuthConnectPanel config={CLAUDE_CONFIG} onConnected={onConnected} onCancel={onCancel} />;
}
