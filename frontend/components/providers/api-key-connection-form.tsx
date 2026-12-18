'use client';

import { useEffect, useState } from 'react';
import { ApiError, api } from '@/lib/api';
import type {
  ClaudeModelCatalogue,
  ModelProviderId,
  ModelProviderPreset,
  ModelProviderRow,
} from '@/lib/types';
import type { ProviderEntry } from '@/lib/providers-catalog';
import { PRESETS } from '@/lib/provider-presets';
import { staticModelsFor } from '@/lib/provider-models';
import { Alert } from '@/components/ui/alert';
import { Spinner } from '@/components/ui/spinner';
import { ClaudeModelSelect } from '@/components/settings/claude-model-select';

/**
 * Adds or edits a connection that uses an API key.
 *
 * The preset fixes what cannot be guessed (the endpoint and whether it enforces a
 * JSON schema), so a person supplies only a key and, if they care, a model. The
 * endpoint is editable only for a custom connection. The key is write-only: it is
 * sent once and never read back, and leaving it blank when editing keeps the one
 * already stored.
 */
export function ApiKeyConnectionForm({
  entry,
  preset,
  editing,
  onSaved,
  onCancel,
}: {
  entry: ProviderEntry;
  preset: ModelProviderPreset | undefined;
  editing: ModelProviderRow | null;
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const [providerId, setProviderId] = useState<ModelProviderId>(
    editing?.providerId ?? preset?.providerId ?? 'openai-compatible',
  );
  const isAnthropic = providerId === 'anthropic';
  const isCompatible = providerId === 'openai-compatible';
  // A custom connection is the one place where every setting is open, as the
  // old Settings form was: preset, provider, endpoint, schema.
  const endpointEditable = entry.key === 'custom';
  const needsKey = providerId !== 'mock';

  const [label, setLabel] = useState(editing?.label ?? '');
  const [apiKey, setApiKey] = useState('');
  // A provider with a fixed list offers it as a dropdown with a default chosen, so
  // the field is never left blank. Anthropic's list comes from the server below.
  const fixedModels = staticModelsFor(entry.key);
  const [model, setModel] = useState(
    editing?.model ?? (isAnthropic ? '' : preset?.model || fixedModels?.defaultModel || ''),
  );
  const [baseUrl, setBaseUrl] = useState(editing?.baseUrl ?? preset?.baseUrl ?? '');
  const [structuredOutputs, setStructuredOutputs] = useState<boolean | null>(
    editing ? editing.structuredOutputs : (preset?.structuredOutputs ?? null),
  );
  const [enabled, setEnabled] = useState(editing?.enabled ?? true);
  const [discovered, setDiscovered] = useState<string[] | null>(null);
  const [claudeModels, setClaudeModels] = useState<ClaudeModelCatalogue | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // An Anthropic key serves the same models as a Claude sign-in, so it offers the
  // same list rather than a text box.
  useEffect(() => {
    if (!isAnthropic) return;
    api.settings
      .claudeModels()
      .then((loaded) => {
        setClaudeModels(loaded);
        setModel((current) => current || loaded.defaultModel);
      })
      .catch(() => undefined);
  }, [isAnthropic]);

  const loadModels = async () => {
    setLoadingModels(true);
    setError(null);
    try {
      const { models } = await api.settings.discoverModels({
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.length > 0 ? apiKey : undefined,
      });
      setDiscovered(models);
      if (models.length > 0 && !models.includes(model)) setModel(models[0]);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The model list could not be loaded.');
    } finally {
      setLoadingModels(false);
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    const common = {
      label: label.trim() || undefined,
      providerId,
      model: model.trim(),
      baseUrl: baseUrl.trim(),
      apiKey: apiKey.length > 0 ? apiKey : undefined,
    };
    try {
      if (editing) {
        await api.settings.updateModelProvider(editing.id, { ...common, enabled, structuredOutputs });
        onSaved('The connection was saved.');
      } else {
        await api.settings.addModelProvider({
          ...common,
          structuredOutputs: structuredOutputs ?? undefined,
        });
        onSaved(`${entry.name} was connected. Use Test to confirm it answers.`);
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The connection could not be saved.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      {error ? <Alert tone="error">{error}</Alert> : null}

      {endpointEditable && !editing ? (
        <div>
          <label htmlFor="conn-preset" className="field-label">
            Preset
          </label>
          <select
            id="conn-preset"
            value=""
            onChange={(event) => {
              const chosen = PRESETS.find((candidate) => candidate.id === event.target.value);
              if (!chosen) return;
              setProviderId(chosen.providerId);
              setModel(chosen.model || staticModelsFor(chosen.id)?.defaultModel || '');
              setBaseUrl(chosen.baseUrl);
              setStructuredOutputs(chosen.structuredOutputs);
              setDiscovered(null);
            }}
            className="field-input"
          >
            <option value="" disabled>
              Choose a preset to fill the form…
            </option>
            {PRESETS.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.label}
              </option>
            ))}
          </select>
          <p className="field-hint">Fills in the provider, base URL, model and schema setting.</p>
        </div>
      ) : null}

      <div className="grid gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor="conn-label" className="field-label">
            Label
          </label>
          <input
            id="conn-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            disabled={busy}
            placeholder={endpointEditable ? '9router Paket-Hemat' : `${entry.name} connection`}
            className="field-input"
          />
        </div>

        {endpointEditable ? (
          <div>
            <label htmlFor="conn-provider" className="field-label">
              Provider
            </label>
            <select
              id="conn-provider"
              value={providerId}
              onChange={(event) => {
                setProviderId(event.target.value as ModelProviderId);
                setDiscovered(null);
              }}
              disabled={busy}
              className="field-input"
            >
              <option value="mock">No model (scripted)</option>
              <option value="anthropic">Anthropic</option>
              <option value="openai-compatible">OpenAI-compatible endpoint</option>
            </select>
          </div>
        ) : null}
      </div>

      {endpointEditable && isCompatible ? (
        <div>
          <label htmlFor="conn-url" className="field-label">
            Base URL
          </label>
          <input
            id="conn-url"
            value={baseUrl}
            onChange={(event) => {
              setBaseUrl(event.target.value);
              setDiscovered(null);
            }}
            disabled={busy}
            placeholder="https://api.openai.com/v1"
            className="field-input font-mono text-callout"
          />
          <p className="field-hint">
            Must be https: the prompt carries repository source and the key travels with it. Plain
            http is accepted only for localhost.
          </p>
        </div>
      ) : baseUrl && !endpointEditable ? (
        <p className="text-meta text-content-subtle">
          Endpoint <span className="font-mono text-caption">{baseUrl}</span>
        </p>
      ) : null}

      {needsKey ? (
        <>
          <div>
            <label htmlFor="conn-model" className="field-label">
              Model
            </label>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
              <div className="min-w-0 flex-1">
                {isAnthropic ? (
                  <ClaudeModelSelect
                    id="conn-model"
                    value={model}
                    onChange={setModel}
                    catalogue={claudeModels}
                    disabled={busy}
                  />
                ) : !discovered && fixedModels ? (
                  <ClaudeModelSelect
                    id="conn-model"
                    value={model}
                    onChange={setModel}
                    catalogue={fixedModels}
                    disabled={busy}
                  />
                ) : discovered && discovered.length > 0 ? (
                  <select
                    id="conn-model"
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                    disabled={busy}
                    className="field-input font-mono text-callout"
                  >
                    {!discovered.includes(model) && model ? (
                      <option value={model}>{model}</option>
                    ) : null}
                    {discovered.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="conn-model"
                    value={model}
                    onChange={(event) => setModel(event.target.value)}
                    disabled={busy}
                    placeholder="model name"
                    className="field-input font-mono text-callout"
                  />
                )}
              </div>
              {isCompatible ? (
                <button
                  type="button"
                  onClick={() => void loadModels()}
                  disabled={busy || loadingModels || !baseUrl.trim()}
                  className="btn-secondary shrink-0 sm:h-[46px]"
                >
                  {loadingModels ? <Spinner /> : null}
                  {loadingModels ? 'Loading' : 'Load models'}
                </button>
              ) : null}
            </div>
          </div>

          <div>
            <label htmlFor="conn-key" className="field-label">
              API token
            </label>
            <input
              id="conn-key"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              placeholder={
                editing?.hasApiKey ? 'A key is stored — type to replace it' : 'Paste the token'
              }
              className="field-input font-mono text-callout"
            />
            <p className="field-hint">
              Sealed by the secrets provider on arrival. Never returned by any endpoint, written to
              the audit trail or sent to the browser. Leave blank to keep the stored key.
              {entry.link ? (
                <>
                  {' '}
                  <a
                    href={entry.link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-accent underline"
                  >
                    {entry.link.label}
                  </a>
                  .
                </>
              ) : null}
            </p>
          </div>
        </>
      ) : null}

      {endpointEditable ? (
        <div>
          <label htmlFor="conn-schema" className="field-label">
            JSON schema
          </label>
          <select
            id="conn-schema"
            value={structuredOutputs === null ? '' : String(structuredOutputs)}
            onChange={(event) =>
              setStructuredOutputs(event.target.value === '' ? null : event.target.value === 'true')
            }
            disabled={busy}
            className="field-input"
          >
            <option value="">Follow the server default</option>
            <option value="true">The endpoint enforces a schema itself</option>
            <option value="false">JSON objects only (no schema)</option>
          </select>
          <p className="field-hint">
            DeepSeek rejects response_format json_schema and accepts only json_object, so choose
            &quot;JSON objects only&quot; for it; the SDK then checks the shape.
          </p>
        </div>
      ) : null}

      {editing ? (
        <label className="flex items-center gap-2 text-callout text-content">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            disabled={busy}
          />
          Enabled
        </label>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void save()} disabled={busy} className="btn-primary">
          {busy ? <Spinner /> : null}
          {busy ? 'Saving' : editing ? 'Save changes' : endpointEditable ? 'Add provider' : 'Connect'}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className="btn-ghost">
          Cancel
        </button>
      </div>
    </div>
  );
}
