'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { ApiError } from '@/lib/api';
import type { ClaudeModelCatalogue, ClaudeSignInStart, ModelProviderRow } from '@/lib/types';
import { ClaudeModelSelect } from '@/components/settings/claude-model-select';
import { Alert } from '@/components/ui/alert';
import { Spinner } from '@/components/ui/spinner';

/**
 * Which step the panel shows. A pure function of what has happened, so the order
 * of the steps is testable without simulating clicks.
 */
export function connectStep(flow: ClaudeSignInStart | null): 'start' | 'code' {
  return flow ? 'code' : 'start';
}

/** What differs between one subscription sign-in and another. */
export interface OAuthConnectConfig {
  /** Prefixes the element ids, so two panels on a page never collide. */
  readonly idPrefix: string;
  /** Shown before the action, always: what connecting means. */
  readonly notice: string;
  readonly openLabel: string;
  /** Step 1 instruction. */
  readonly startText: ReactNode;
  /** Step 2 instruction, up to the "open again" link. */
  readonly codeText: ReactNode;
  readonly codeLabel: string;
  readonly codePlaceholder: string;
  readonly codeHint: string;
  readonly labelPlaceholder: string;
  readonly loadModels: () => Promise<ClaudeModelCatalogue>;
  readonly start: () => Promise<ClaudeSignInStart>;
  readonly complete: (body: {
    flowId: string;
    codeInput: string;
    label?: string;
    model?: string;
  }) => Promise<ModelProviderRow>;
}

/**
 * Connecting a subscription: open the sign-in page, bring back what it gives,
 * paste it here. Two steps because a server-hosted portal cannot receive the
 * redirect on the person's own machine.
 *
 * No token passes through this component. The first call returns an address and a
 * handle; the second sends back what the person pasted and receives a provider
 * row.
 */
export function OAuthConnectPanel({
  config,
  onConnected,
  onCancel,
}: {
  config: OAuthConnectConfig;
  onConnected: (row: ModelProviderRow) => void;
  onCancel: () => void;
}) {
  const [flow, setFlow] = useState<ClaudeSignInStart | null>(null);
  const [codeInput, setCodeInput] = useState('');
  const [label, setLabel] = useState('');
  const [model, setModel] = useState('');
  const [catalogue, setCatalogue] = useState<ClaudeModelCatalogue | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const step = connectStep(flow);
  const id = (name: string) => `${config.idPrefix}-${name}`;

  // The list of models arrives while the person signs in. If it cannot be loaded
  // the model field stays a text box and the server's default applies, so
  // connecting never depends on it.
  useEffect(() => {
    config
      .loadModels()
      .then((loaded) => {
        setCatalogue(loaded);
        setModel((current) => current || loaded.defaultModel);
      })
      .catch(() => undefined);
    // The config is built once per panel; reloading on identity would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const started = await config.start();
      setFlow(started);
      setCodeInput('');
      window.open(started.authorizeUrl, '_blank', 'noopener,noreferrer');
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The sign-in could not be started.',
      );
    } finally {
      setBusy(false);
    }
  };

  const complete = async () => {
    if (!flow) return;
    setBusy(true);
    setError(null);
    try {
      const row = await config.complete({
        flowId: flow.flowId,
        codeInput: codeInput.trim(),
        label: label.trim() || undefined,
        model: model.trim() || undefined,
      });
      onConnected(row);
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : 'The account could not be connected.',
      );
    } finally {
      setBusy(false);
    }
  };

  const startAgain = () => {
    setFlow(null);
    setCodeInput('');
    setError(null);
  };

  return (
    <div className="space-y-5">
      <Alert tone="warning">{config.notice}</Alert>

      {error ? <Alert tone="error">{error}</Alert> : null}

      {step === 'start' ? (
        <div className="space-y-3">
          <p className="text-callout text-content-muted">Step 1 of 2. {config.startText}</p>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void start()} disabled={busy} className="btn-primary">
              {busy ? <Spinner /> : <ExternalLink className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />}
              {busy ? 'Starting' : config.openLabel}
            </button>
            <button type="button" onClick={onCancel} disabled={busy} className="btn-ghost">
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          <p className="text-callout text-content-muted">
            Step 2 of 2. {config.codeText} If the tab did not open,{' '}
            <a
              href={flow?.authorizeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent underline"
            >
              open the sign-in again
            </a>
            . The code works once and the request expires after ten minutes.
          </p>

          <div>
            <label htmlFor={id('code')} className="field-label">
              {config.codeLabel}
            </label>
            <input
              id={id('code')}
              value={codeInput}
              onChange={(event) => setCodeInput(event.target.value)}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              placeholder={config.codePlaceholder}
              className="field-input font-mono text-callout"
            />
            <p className="field-hint">{config.codeHint}</p>
          </div>

          <div className="grid gap-5 sm:grid-cols-2">
            <div>
              <label htmlFor={id('label')} className="field-label">
                Label
              </label>
              <input
                id={id('label')}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                disabled={busy}
                placeholder={config.labelPlaceholder}
                className="field-input"
              />
            </div>
            <div>
              <label htmlFor={id('model')} className="field-label">
                Model
              </label>
              <ClaudeModelSelect
                id={id('model')}
                value={model}
                onChange={setModel}
                catalogue={catalogue}
                disabled={busy}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void complete()}
              disabled={busy || codeInput.trim().length === 0}
              className="btn-primary"
            >
              {busy ? <Spinner /> : null}
              {busy ? 'Connecting' : 'Connect account'}
            </button>
            <button type="button" onClick={startAgain} disabled={busy} className="btn-secondary">
              Start again
            </button>
            <button type="button" onClick={onCancel} disabled={busy} className="btn-ghost">
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
