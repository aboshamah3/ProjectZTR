'use client';

import { useState, type ComponentProps } from 'react';
import { Eye, EyeOff } from 'pulsoicon-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** A password field with a button that shows what was typed. Put it straight inside `FormControl`. */
export function PasswordInput(props: Omit<ComponentProps<typeof Input>, 'type' | 'className'>) {
  const [shown, setShown] = useState(false);
  const [label, Icon] = shown ? ['Hide what you typed', EyeOff] : ['Show what you typed', Eye];
  return (
    <div className="relative">
      <Input {...props} type={shown ? 'text' : 'password'} className="pe-10" />
      {/* `!`: the button's hover colour would paint over the edge of the field. */}
      <Button
        type="button"
        variant="ghost"
        mode="icon"
        size="sm"
        className="absolute inset-y-0 end-1.5 my-auto bg-transparent!"
        aria-label={label}
        onClick={() => setShown((now) => !now)}
      >
        <Icon className="text-muted-foreground" animated={false} />
      </Button>
    </div>
  );
}
