'use client';

import { useState } from 'react';
import type { ClaudeModelCatalogue } from '@/lib/types';

const CUSTOM = '__custom__';

export interface ModelOption {
  value: string;
  label: string;
}

/**
 * What the dropdown offers. The catalogue first; then, when the row already holds a
 * name the catalogue does not list (a model released since, or one that was typed),
 * that name too, so opening an existing row never silently shows a different model
 * from the one it uses.
 */
export function modelOptions(
  catalogue: ClaudeModelCatalogue,
  current: string,
): ModelOption[] {
  const options = catalogue.models.map((model) => ({ value: model.id, label: model.name }));
  const known = options.some((option) => option.value === current);
  if (current && !known) {
    options.push({ value: current, label: `${current} (not in the list)` });
  }
  return options;
}

/**
 * Picks the model for a Claude subscription from the list the server provides, so
 * nobody has to know or type a model name. The last option switches to a text box
 * for a name the list does not have. Until the list arrives (or if it cannot be
 * loaded) the text box is shown, so the form is never blocked.
 */
export function ClaudeModelSelect({
  id,
  value,
  onChange,
  catalogue,
  disabled,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  catalogue: ClaudeModelCatalogue | null;
  disabled?: boolean;
}) {
  const [custom, setCustom] = useState(false);

  if (!catalogue || custom) {
    return (
      <div className="space-y-2">
        <input
          id={id}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          placeholder={catalogue?.defaultModel ?? 'model name'}
          className="field-input font-mono text-callout"
        />
        {catalogue ? (
          <button
            type="button"
            onClick={() => {
              setCustom(false);
              onChange(catalogue.defaultModel);
            }}
            className="text-meta text-accent underline"
          >
            Choose from the list
          </button>
        ) : null}
      </div>
    );
  }

  const options = modelOptions(catalogue, value);

  return (
    <select
      id={id}
      value={value || catalogue.defaultModel}
      onChange={(event) => {
        if (event.target.value === CUSTOM) {
          setCustom(true);
          onChange('');
        } else {
          onChange(event.target.value);
        }
      }}
      disabled={disabled}
      className="field-input"
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
      <option value={CUSTOM}>Use a different name…</option>
    </select>
  );
}
