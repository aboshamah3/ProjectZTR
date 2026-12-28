'use client';

import type { ComponentProps } from 'react';
import type { FieldPath, FieldValues } from 'react-hook-form';
import { Input } from '@/components/ui/input';
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form';
import { PasswordInput } from './password-input';

type InputProps = Pick<ComponentProps<typeof Input>, 'type' | 'autoComplete' | 'placeholder'>;

export interface TextFieldProps<Values extends FieldValues> extends InputProps {
  name: FieldPath<Values>;
  label: string;
  /** A hint under the field. An error takes its place. */
  description?: string;
}

/** One line to fill in, inside `Form`: the label, the box, and the hint or the error that belongs to it. */
export function TextField<Values extends FieldValues>({
  name,
  label,
  description,
  type = 'text',
  ...input
}: TextFieldProps<Values>) {
  return (
    <FormField<Values>
      name={name}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{label}</FormLabel>
          <FormControl>
            {type === 'password' ? <PasswordInput {...input} {...field} /> : <Input type={type} {...input} {...field} />}
          </FormControl>
          {description && <FormDescription>{description}</FormDescription>}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}
