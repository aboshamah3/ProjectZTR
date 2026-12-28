import { LogoMark } from '@/components/brand/logo';

/** Over the whole window, while it is not yet known which page the person gets. */
export function ScreenLoader() {
  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-2 text-sm font-medium text-muted-foreground">
      <LogoMark size={30} title="Zero-to-Revenue" />
      <span>Loading...</span>
    </div>
  );
}
