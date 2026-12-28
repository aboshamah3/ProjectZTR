import type { ReactNode, Ref } from 'react';
import { AlertCircle } from 'pulsoicon-react';
import { Alert, AlertIcon, AlertTitle } from '@/components/ui/alert';

/** The heading of a page in the sign-in area. With a `ref` the page can move the focus to it. */
export function ScreenTitle({ ref, children }: { ref?: Ref<HTMLHeadingElement>; children: ReactNode }) {
  return (
    <h1
      ref={ref}
      tabIndex={ref ? -1 : undefined}
      className="text-center text-2xl font-semibold tracking-tight outline-none [overflow-wrap:anywhere]"
    >
      {children}
    </h1>
  );
}

/** What a page in the sign-in area shows at one time: a title, a line that explains it, and the rest under it. */
export function Screen({
  title,
  titleRef,
  text,
  children,
}: {
  title: ReactNode;
  titleRef?: Ref<HTMLHeadingElement>;
  text?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5 pb-3">
        <ScreenTitle ref={titleRef}>{title}</ScreenTitle>
        {text && <p className="text-center text-sm text-muted-foreground [overflow-wrap:anywhere]">{text}</p>}
      </div>
      {children}
    </div>
  );
}

/** Says what went wrong and what to do about it. Read out as soon as it appears. */
export function Problem({ children }: { children: ReactNode }) {
  return (
    <Alert variant="destructive" appearance="light" role="alert">
      <AlertIcon>
        <AlertCircle animated={false} />
      </AlertIcon>
      <AlertTitle>{children}</AlertTitle>
    </Alert>
  );
}
