'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { ZtrError } from '@ztr/client';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SecretInput } from '@/components/credentials/secret-input';
import { useQueryClient } from '@tanstack/react-query';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { api } from '@/lib/ztr/api';
import { useAction } from '@/lib/ztr/query';
import { errorText, newKey } from '@/app/(hubs)/settings/components/util';

/** The entry of the model dropdown that switches to typing a name. */
const OTHER = '__other__';

/** Shown next to the saved model when the provider no longer lists it (`ai.models` `savedModelGone`). */
export const MODEL_RETIRED = 'This model was retired, choose another.';

/**
 * Three steps in one form: pick the provider by name, paste its key, pick the model. The models are
 * read from the provider with the key (`ai.models`) as soon as one is pasted, so the list is always
 * what that key can really use; until then the provider's suggestions are offered. A provider with
 * an address of its own (a local server, another API) also asks for it.
 *
 * Calls go through `api.run` (not a react-query mutation, so the key never sits in a cache). The key
 * is held only in this form's state and cleared on save and unmount. With a key already saved for
 * the same provider the key field may stay empty: the saved key is kept (e.g. to change the model).
 */
export function AiKeyForm({
  currentVendor,
  currentModel,
  currentBaseUrl,
  submitLabel = 'Save and check',
  onSaved,
  onCancel,
}: {
  /** The saved provider's id (`ai.status` `vendor`), when a key is saved. */
  currentVendor?: string | null | undefined;
  currentModel?: string | null | undefined;
  currentBaseUrl?: string | null | undefined;
  submitLabel?: string;
  onSaved?: (status: string) => void;
  onCancel?: (() => void) | undefined;
}) {
  const qc = useQueryClient();
  const catalogue = useAction('ai.providers', {});
  const providers = catalogue.data?.providers ?? [];

  const [pending, setPending] = useState(false);
  const [vendorId, setVendorId] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [typing, setTyping] = useState(false);
  const [baseUrl, setBaseUrl] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [live, setLive] = useState<string[] | null>(null);
  const [goneModel, setGoneModel] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const loadSeq = useRef(0);
  useEffect(() => () => setApiKey(''), []);

  const chosenId = vendorId ?? currentVendor ?? providers[0]?.id ?? '';
  const info = providers.find((p) => p.id === chosenId);
  const keepsSavedKey = !!currentVendor && currentVendor === chosenId;
  const address = baseUrl ?? (keepsSavedKey ? currentBaseUrl : null) ?? info?.defaultBaseUrl ?? '';
  const options = live ?? info?.suggestedModels ?? [];
  const savedModel = keepsSavedKey ? (currentModel ?? '') : '';
  const modelValue = model ?? (savedModel || info?.defaultModel || options[0] || '');
  const retired = keepsSavedKey && goneModel !== null && goneModel === modelValue;
  const freeText = typing || options.length === 0;
  const listed = options.includes(modelValue) ? options : modelValue ? [modelValue, ...options] : options;

  /** Reads the provider's model list with the typed key, or with the saved one when none is typed. */
  async function loadModels(forVendor = chosenId, key = apiKey.trim(), url = address.trim()) {
    const p = providers.find((x) => x.id === forVendor);
    if (!p) return;
    const usesSaved = key === '' && !!currentVendor && currentVendor === forVendor;
    if (p.needsKey && key === '' && !usesSaved) return;
    if (p.asksBaseUrl && url === '') return;
    const seq = ++loadSeq.current;
    setLoading(true);
    setKeyError(null);
    try {
      const r = await api.run(
        'ai.models',
        { provider: forVendor, ...(key ? { apiKey: key } : {}), ...(p.asksBaseUrl && url ? { baseUrl: url } : {}) },
        { idempotencyKey: newKey() },
      );
      if (seq !== loadSeq.current) return;
      setLive(r.live && r.models.length > 0 ? r.models : null);
      setGoneModel(r.savedModelGone ? (currentModel ?? null) : null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setLive(null);
      setGoneModel(null);
      // A rejected key is worth saying under the field; anything else leaves the suggestions in place.
      if (e instanceof ZtrError && e.code === 'invalid_input') setKeyError(`${p.name} rejected this key. Check that it was copied whole.`);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  // With a saved key, the real list is there as soon as the form opens.
  const autoLoaded = useRef(false);
  useEffect(() => {
    if (autoLoaded.current || providers.length === 0 || !currentVendor) return;
    autoLoaded.current = true;
    void loadModels(currentVendor, '', currentBaseUrl ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providers.length, currentVendor]);

  function pickVendor(id: string) {
    loadSeq.current++;
    setVendorId(id);
    setModel(null);
    setTyping(false);
    setBaseUrl(null);
    setLive(null);
    setGoneModel(null);
    setKeyError(null);
    setResult(null);
    setLoading(false);
    const p = providers.find((x) => x.id === id);
    if (p && (!p.needsKey || apiKey.trim() !== '' || currentVendor === id)) {
      void loadModels(id, apiKey.trim(), (currentVendor === id ? currentBaseUrl : null) ?? p.defaultBaseUrl ?? '');
    }
  }

  const canSubmit =
    !!info && !pending && (!info.needsKey || apiKey.trim() !== '' || keepsSavedKey) && (!info.asksBaseUrl || address.trim() !== '') && modelValue.trim() !== '';

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!info || !canSubmit) return;
    const key = apiKey.trim();
    setApiKey('');
    setResult(null);
    setPending(true);
    try {
      const r = await api.run(
        'ai.configure',
        {
          provider: info.id,
          model: modelValue.trim(),
          ...(key ? { apiKey: key } : {}),
          ...(info.asksBaseUrl ? { baseUrl: address.trim() } : {}),
        },
        { idempotencyKey: newKey() },
      );
      setResult(r.status);
      if (r.status === 'valid') toast.success(`${r.vendorName} is connected`);
      else if (r.status === 'invalid') toast.error(`${r.vendorName} rejected the key or the model`);
      else toast.success('Saved. The check could not run yet.');
      void qc.invalidateQueries({ queryKey: ['action'] });
      if (r.status !== 'invalid') onSaved?.(r.status);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setPending(false);
    }
  }

  if (catalogue.error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{errorText(catalogue.error)}</AlertDescription>
      </Alert>
    );
  }
  if (!info) return null;

  return (
    <form onSubmit={(e) => void submit(e)} className="flex max-w-lg flex-col gap-4" data-testid="ai-key-form">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ai-provider">1. Provider</Label>
        <Select value={chosenId} onValueChange={pickVendor}>
          <SelectTrigger id="ai-provider">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {providers.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {info.asksBaseUrl ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ai-base-url">Address</Label>
          <Input
            id="ai-base-url"
            type="url"
            value={address}
            placeholder="https://example.com/v1"
            onChange={(e) => setBaseUrl(e.target.value)}
            onBlur={() => void loadModels()}
            required
          />
          <p className="text-xs text-muted-foreground">
            {info.id === 'ollama'
              ? 'Where Ollama answers, ending in /v1. The default reaches Ollama on the machine that runs this app.'
              : 'The API address of the provider, usually ending in /v1. It must accept the OpenAI request format.'}
          </p>
        </div>
      ) : null}

      {info.needsKey ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-3">
            <Label htmlFor="ai-key">2. API key</Label>
            {info.keyUrl ? (
              <a href={info.keyUrl} target="_blank" rel="noreferrer" className="text-xs font-medium text-primary-accent underline">
                Get a key
              </a>
            ) : null}
          </div>
          <SecretInput
            id="ai-key"
            value={apiKey}
            placeholder={keepsSavedKey ? 'Leave empty to keep the saved key' : 'Paste the key here'}
            disabled={pending}
            onChange={(e) => {
              setApiKey(e.target.value);
              setKeyError(null);
            }}
            onBlur={() => {
              if (apiKey.trim() !== '') void loadModels();
            }}
            required={!keepsSavedKey}
          />
          {keyError ? (
            <p className="text-xs text-destructive" role="alert">
              {keyError}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">Stored encrypted. It is never shown again, only its last characters.</p>
          )}
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ai-model">{info.needsKey ? '3. Model' : '2. Model'}</Label>
        {freeText ? (
          <Input
            id="ai-model"
            value={modelValue}
            placeholder="The model's name, as the provider lists it"
            aria-describedby={retired ? 'ai-model-retired' : undefined}
            onChange={(e) => setModel(e.target.value)}
            required
          />
        ) : (
          <Select
            value={modelValue}
            onValueChange={(v) => {
              if (v === OTHER) {
                setTyping(true);
                setModel('');
              } else setModel(v);
            }}
          >
            <SelectTrigger id="ai-model" aria-describedby={retired ? 'ai-model-retired' : undefined}>
              <SelectValue placeholder="Choose a model" />
            </SelectTrigger>
            <SelectContent>
              {listed.map((m) => (
                <SelectItem key={m} value={m}>
                  {m}
                </SelectItem>
              ))}
              <SelectItem value={OTHER}>Another model…</SelectItem>
            </SelectContent>
          </Select>
        )}
        {retired ? (
          <p id="ai-model-retired" className="text-xs text-destructive" role="alert">
            {MODEL_RETIRED}
          </p>
        ) : null}
        <p className="text-xs text-muted-foreground" data-testid="ai-model-note">
          {loading
            ? `Reading the models from ${info.name}…`
            : live
              ? `These are the ${live.length} models your key can use.`
              : freeText && options.length > 0
                ? ''
                : info.needsKey && !keepsSavedKey && apiKey.trim() === ''
                  ? 'Paste the key to see every model it can use.'
                  : options.length > 0
                    ? 'Suggested models. The full list could not be read from the provider.'
                    : 'Type the name of the model.'}
          {freeText && options.length > 0 ? (
            <button
              type="button"
              className="font-medium text-primary-accent underline"
              onClick={() => {
                setTyping(false);
                setModel(null);
              }}
            >
              Choose from the list
            </button>
          ) : null}
        </p>
      </div>

      {result === 'invalid' ? (
        <Alert variant="destructive">
          <AlertDescription>{info.name} rejected the key or the model. Check both and try again.</AlertDescription>
        </Alert>
      ) : null}
      <div className="flex gap-2">
        {onCancel ? (
          <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button type="submit" variant="primary" disabled={!canSubmit}>
          {pending ? 'Checking...' : submitLabel}
        </Button>
      </div>
    </form>
  );
}
