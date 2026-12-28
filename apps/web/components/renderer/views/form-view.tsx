'use client';

import { createContext, useContext, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { JsonSchema } from '@ztr/sdk';
import { ContentLoader } from '@/components/common/content-loader';
import { Alert, AlertDescription, AlertIcon } from '@/components/ui/alert';
import { CircleCheck } from 'pulsoicon-react';
import { api } from '@/lib/ztr/api';
import { newIdempotencyKey, useActionDescriptions, type FormView as FormViewSpec, type PanelContext } from '../context';
import { PanelError } from '../format';
import { SchemaForm } from '../schema-form';

/**
 * The look of a panel form's submit button. A page that has its own primary button (Settings: each
 * section's own Save, a tool's key button) provides `outline`, so a panel form never adds a second
 * primary button to the page (one primary button per page). Default `primary`.
 */
export const PanelFormSubmitVariant = createContext<'primary' | 'outline'>('primary');

/**
 * A dialog that holds one panel form and submits it from its own footer (`<button form={id}>`): the
 * form shows no button and no "Saved" line of its own, and starts from `value`.
 */
export const PanelFormHost = createContext<{
  id: string;
  value?: Record<string, unknown> | undefined;
  onSaved: () => void;
  onPending: (pending: boolean) => void;
  onDirtyChange: (dirty: boolean) => void;
} | null>(null);

/**
 * `FormView`: a `SchemaForm` for `view.action`. The schema is the panel's own, else the action's
 * input schema from `api.actions()`. Fields marked `x-context` are filled from the panel's `context`.
 * Submits through `api.runDynamic(view.action, value)`.
 */
export function FormView({ view, context }: { view: FormViewSpec; context: PanelContext }) {
  const qc = useQueryClient();
  const submitVariant = useContext(PanelFormSubmitVariant);
  const host = useContext(PanelFormHost);
  const [done, setDone] = useState(false);
  const descriptions = useActionDescriptions(view.schema === undefined);
  const schema: JsonSchema | undefined =
    view.schema ?? descriptions.data?.find((d) => d.id === view.action)?.inputSchema;

  const run = useMutation({
    mutationFn: (value: Record<string, unknown>) =>
      api.runDynamic(view.action, value, { idempotencyKey: newIdempotencyKey() }),
    onMutate: () => setDone(false),
    onSuccess: () => {
      setDone(true);
      return qc.invalidateQueries({ queryKey: ['action'] });
    },
  });

  if (schema === undefined) {
    if (descriptions.isPending) return <ContentLoader className="py-6" />;
    if (descriptions.isError) return <PanelError error={descriptions.error} />;
    return <PanelError error={{ code: 'not_found' }} title="This form's action is not available" />;
  }

  return (
    <div className="flex flex-col gap-4">
      {run.isError ? <PanelError error={run.error} title="Couldn't save" /> : null}
      {done && !host ? (
        <Alert variant="success" appearance="light" size="sm">
          <AlertIcon>
            <CircleCheck animated={false} />
          </AlertIcon>
          <AlertDescription>Saved</AlertDescription>
        </Alert>
      ) : null}
      <SchemaForm
        schema={schema}
        submitLabel={view.submitLabel}
        pending={run.isPending}
        submitVariant={submitVariant}
        context={context}
        {...(host ? { id: host.id, hideSubmit: true, onDirtyChange: host.onDirtyChange, ...(host.value ? { value: host.value } : {}) } : {})}
        onSubmit={async (value) => {
          host?.onPending(true);
          try {
            await run.mutateAsync(value);
            host?.onSaved();
          } catch {
            // Shown above the form (`run.error`).
          } finally {
            host?.onPending(false);
          }
        }}
      />
    </div>
  );
}
