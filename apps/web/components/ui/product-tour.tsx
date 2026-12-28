'use client';

// Spotlight tour, adapted from the 21st.dev "Product Tour" component by laziekiki
// (https://21st.dev/@laziekiki/components/product-tour): `<Tour steps>` plus `useTour()`, React and
// framer-motion only. Changes here: the app's colour tokens instead of fixed zinc/white, the app's
// icons, an optional action per step, Enter left alone on a focused step button, focus given back to
// where it was when the tour closes, theme read from the page (`.dark` on <html>), and the dim layer
// and the spotlight keyed apart (reusing one element left the spotlight at opacity 0).
//
// It is a tour, not a popup: a step names the page its element lives on (`href`). When the element
// is not visible where the person is (another page, or a tab that is not the open one), the tour
// goes there (`onNavigate`) and waits for it to appear before it shows the step. The spotlighted
// element stays clickable; using it closes the tour so that what it opens is not under the dim layer.

import * as React from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { ArrowRight, X } from 'pulsoicon-react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';

export type TourPlacement = 'top' | 'bottom' | 'left' | 'right' | 'auto' | 'center';

export type TourStep = {
  /** A CSS selector of the element to spotlight. Only a visible match counts (not one in a closed tab). */
  target?: string;
  /** The page the element lives on. The tour goes there when no visible match is on the current page. */
  href?: string;
  title: string;
  content: React.ReactNode;
  /** Shown left of Next / Done, for the step's own action (a button or link). */
  action?: React.ReactNode;
  placement?: TourPlacement;
  padding?: number;
};

export type TourProps = {
  steps: TourStep[];
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  index?: number;
  onIndexChange?: (index: number) => void;
  onFinish?: () => void;
  onSkip?: () => void;
  showProgress?: boolean;
  clickToNext?: boolean;
  /** Accessible name of the tour when a step title is not a string. */
  label?: string;
  /** The current path (`usePathname()`), so a step is looked for again after the page changed. */
  pathname?: string | null;
  /** Goes to a step's `href` (`router.push`). Without it the tour never leaves the page. */
  onNavigate?: (href: string) => void;
  className?: string;
};

type Rect = { top: number; left: number; width: number; height: number };

const SPRING = { type: 'spring' as const, stiffness: 320, damping: 32, mass: 0.7 };
const FOCUSABLE = 'button:not([disabled]), [href], input, [tabindex]:not([tabindex="-1"])';
/** How long a step waits for its element after going to its page, before it is shown centred. */
export const LOCATE_TIMEOUT_MS = 2500;

/** On screen for a person: laid out with a size, and not hidden by a closed tab or a collapsed parent. */
function isVisible(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return false;
  return typeof el.checkVisibility === 'function' ? el.checkVisibility({ visibilityProperty: true }) : true;
}

/** The first visible match of a step's selector on the page as it is now. */
export function findTourTarget(selector: string | undefined): HTMLElement | null {
  if (!selector) return null;
  try {
    return Array.from(document.querySelectorAll<HTMLElement>(selector)).find(isVisible) ?? null;
  } catch {
    return null;
  }
}

const pathOf = (href: string) => href.split(/[?#]/)[0]!.replace(/\/+$/, '') || '/';

export function Tour({
  steps,
  open,
  onOpenChange,
  index: controlledIndex,
  onIndexChange,
  onFinish,
  onSkip,
  showProgress = true,
  clickToNext = false,
  label = 'Guided tour',
  pathname,
  onNavigate,
  className,
}: TourProps) {
  const reduce = useReducedMotion();
  const [mounted, setMounted] = React.useState(false);
  const [indexState, setIndexState] = React.useState(0);
  const index = Math.min(controlledIndex ?? indexState, Math.max(steps.length - 1, 0));
  const setIndex = React.useCallback(
    (i: number) => {
      onIndexChange?.(i);
      setIndexState(i);
    },
    [onIndexChange],
  );

  const cardRef = React.useRef<HTMLDivElement>(null);
  const returnFocus = React.useRef<HTMLElement | null>(null);
  const [rect, setRect] = React.useState<Rect | null>(null);
  const [cardSize, setCardSize] = React.useState({ w: 340, h: 180 });
  const [vp, setVp] = React.useState({ w: 1024, h: 768 });
  const [dark, setDark] = React.useState(false);
  /** True while a step's element is still being looked for (the page is changing): no card yet. */
  const [locating, setLocating] = React.useState(false);
  /** The step the tour last left the page for, so it goes at most once per step. */
  const wentFor = React.useRef<string | null>(null);
  const navigate = React.useRef(onNavigate);
  navigate.current = onNavigate;

  React.useEffect(() => setMounted(true), []);

  const step = steps[index];
  const count = steps.length;
  const isFirst = index === 0;
  const isLast = index === count - 1;
  const pad = step?.padding ?? 8;

  const close = React.useCallback(() => {
    onOpenChange?.(false);
    setIndexState(0);
    const back = returnFocus.current;
    returnFocus.current = null;
    if (back && document.contains(back)) window.setTimeout(() => back.focus(), 0);
  }, [onOpenChange]);

  const finish = React.useCallback(() => {
    onFinish?.();
    close();
  }, [onFinish, close]);

  const skip = React.useCallback(() => {
    onSkip?.();
    close();
  }, [onSkip, close]);

  const next = React.useCallback(() => {
    if (isLast) finish();
    else setIndex(index + 1);
  }, [isLast, finish, index, setIndex]);

  const back = React.useCallback(() => {
    if (!isFirst) setIndex(index - 1);
  }, [isFirst, index, setIndex]);

  // Remember what had focus, to give it back when the tour closes.
  React.useEffect(() => {
    if (open && !returnFocus.current && document.activeElement instanceof HTMLElement) returnFocus.current = document.activeElement;
    if (open) setDark(document.documentElement.classList.contains('dark'));
  }, [open]);

  const target = step?.target;
  const href = step?.href;
  React.useEffect(() => {
    if (!open) {
      wentFor.current = null;
      setLocating(false);
      return;
    }
    let el: HTMLElement | null = null;
    const measure = () => {
      setVp({ w: window.innerWidth, h: window.innerHeight });
      if (el && (!document.contains(el) || !isVisible(el))) el = null;
      if (!el) el = findTourTarget(target);
      if (!el) {
        setRect(null);
        return;
      }
      const r = el.getBoundingClientRect();
      setRect({ top: r.top, left: r.left, width: r.width, height: r.height });
    };
    const show = () => {
      setLocating(false);
      el?.scrollIntoView?.({ behavior: reduce ? 'auto' : 'smooth', block: 'center', inline: 'center' });
      measure();
    };

    let poll: number | undefined;
    let giveUp: number | undefined;
    el = findTourTarget(target);
    if (el || !target) {
      show();
    } else {
      // Not visible here: go to the page it lives on (once per step), then wait for it to appear.
      const key = `${index}:${href ?? ''}`;
      const here = pathname ?? window.location.pathname;
      if (href && navigate.current && wentFor.current !== key && pathOf(here) !== pathOf(href)) {
        wentFor.current = key;
        navigate.current(href);
      }
      setLocating(true);
      setRect(null);
      poll = window.setInterval(() => {
        el = findTourTarget(target);
        if (!el) return;
        window.clearInterval(poll);
        window.clearTimeout(giveUp);
        show();
      }, 80);
      giveUp = window.setTimeout(() => {
        window.clearInterval(poll);
        show();
      }, LOCATE_TIMEOUT_MS);
    }

    const settle = window.setTimeout(measure, reduce ? 0 : 320);
    // Using the spotlighted element (a button, a field) ends the tour: what it opens must not sit under the dim layer.
    const onUse = (e: PointerEvent) => {
      if (el && e.target instanceof Node && el.contains(e.target)) close();
    };
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    document.addEventListener('pointerdown', onUse, true);
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(giveUp);
      window.clearTimeout(settle);
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
      document.removeEventListener('pointerdown', onUse, true);
    };
  }, [open, index, target, href, pathname, reduce, close]);

  React.useLayoutEffect(() => {
    if (cardRef.current) {
      const r = cardRef.current.getBoundingClientRect();
      if (r.width > 0) setCardSize({ w: r.width, h: r.height });
    }
  }, [index, open, rect, locating]);

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      const onOwnControl = !!active && !!cardRef.current?.contains(active) && active.matches('button, a, input') && !active.hasAttribute('data-tour-primary');
      if (e.key === 'Escape') {
        e.preventDefault();
        skip();
      } else if (e.key === 'ArrowRight' || (e.key === 'Enter' && !onOwnControl)) {
        e.preventDefault();
        next();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        back();
      } else if (e.key === 'Tab') {
        const focusables = cardRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
        if (!focusables || focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const inside = !!active && cardRef.current!.contains(active);
        if (!inside) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, next, back, skip]);

  React.useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => {
      cardRef.current?.querySelector<HTMLElement>('[data-tour-primary]')?.focus();
    }, 40);
    return () => window.clearTimeout(t);
  }, [open, index, locating]);

  if (!mounted || !open || !step) return null;

  const gap = 14;
  let place: TourPlacement = step.placement ?? 'auto';
  if (!rect) place = 'center';
  if (place === 'auto' && rect) {
    if (rect.top + rect.height + gap + cardSize.h < vp.h) place = 'bottom';
    else if (rect.top - gap - cardSize.h > 0) place = 'top';
    else if (rect.left + rect.width + gap + cardSize.w < vp.w) place = 'right';
    else place = 'left';
  }

  let left = vp.w / 2 - cardSize.w / 2;
  let top = vp.h / 2 - cardSize.h / 2;
  if (rect) {
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    if (place === 'bottom') {
      left = cx - cardSize.w / 2;
      top = rect.top + rect.height + gap + pad;
    } else if (place === 'top') {
      left = cx - cardSize.w / 2;
      top = rect.top - gap - pad - cardSize.h;
    } else if (place === 'right') {
      left = rect.left + rect.width + gap + pad;
      top = cy - cardSize.h / 2;
    } else if (place === 'left') {
      left = rect.left - gap - pad - cardSize.w;
      top = cy - cardSize.h / 2;
    }
  }
  left = Math.min(Math.max(12, left), vp.w - 12 - cardSize.w);
  top = Math.min(Math.max(12, top), vp.h - 12 - cardSize.h);

  const spot = rect ? { top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 } : null;
  const overlayInk = dark ? 'rgba(0,0,0,0.72)' : 'rgba(17,17,20,0.48)';
  // The click-catcher has a hole over the spotlight, so the element under it can be used.
  const hole = spot
    ? `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${spot.left}px ${spot.top}px, ${spot.left}px ${spot.top + spot.height}px, ${spot.left + spot.width}px ${spot.top + spot.height}px, ${spot.left + spot.width}px ${spot.top}px, ${spot.left}px ${spot.top}px)`
    : undefined;

  return createPortal(
    <div className={className} data-testid="product-tour">
      <AnimatePresence>
        <motion.div
          key="tour-layer"
          className="pointer-events-none fixed inset-0 z-[100]"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduce ? 0 : 0.2 }}
          role="dialog"
          aria-modal="true"
          aria-label={typeof step.title === 'string' ? step.title : label}
        >
          <div className="pointer-events-auto absolute inset-0" style={hole ? { clipPath: hole } : undefined} onClick={() => clickToNext && next()} />

          {spot ? (
            <motion.div
              key="spot"
              className="pointer-events-none absolute rounded-xl"
              initial={false}
              animate={{ opacity: 1, top: spot.top, left: spot.left, width: spot.width, height: spot.height }}
              transition={reduce ? { duration: 0 } : SPRING}
              style={{ boxShadow: `0 0 0 9999px ${overlayInk}`, outline: '2px solid var(--primary)', outlineOffset: 2 }}
            />
          ) : (
            <motion.div
              key="dim"
              className="pointer-events-none absolute inset-0"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              style={{ background: overlayInk }}
            />
          )}

          {locating ? null : (
          <motion.div
            ref={cardRef}
            className="pointer-events-auto absolute w-[340px] max-w-[calc(100vw-24px)] rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-2xl shadow-black/20"
            initial={reduce ? false : { opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1, left, top }}
            transition={reduce ? { duration: 0 } : SPRING}
            style={{ left, top }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-sm font-semibold leading-snug text-foreground">{step.title}</h3>
              <button
                type="button"
                onClick={skip}
                aria-label="Close"
                className="-me-1 -mt-1 rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="mt-1.5 text-sm leading-relaxed text-secondary-foreground">{step.content}</div>

            {step.action ? <div className="mt-3 flex flex-wrap items-center gap-2">{step.action}</div> : null}

            <div className="mt-4 flex items-center justify-between">
              {showProgress && count > 1 ? (
                <div className="flex items-center gap-1.5" aria-hidden>
                  {steps.map((_, i) => (
                    <span
                      key={i}
                      className={cn(
                        'h-1.5 rounded-full transition-all duration-300 motion-reduce:transition-none',
                        i === index ? 'w-4 bg-primary-accent' : 'w-1.5 bg-border',
                      )}
                    />
                  ))}
                </div>
              ) : (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {index + 1} / {count}
                </span>
              )}

              <div className="flex items-center gap-1.5">
                {!isFirst && (
                  <button
                    type="button"
                    onClick={back}
                    className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <ArrowRight className="size-3.5 rotate-180" />
                    Back
                  </button>
                )}
                <button
                  type="button"
                  data-tour-primary
                  onClick={next}
                  className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                >
                  {isLast ? 'Done' : 'Next'}
                  {!isLast && <ArrowRight className="size-3.5" />}
                </button>
              </div>
            </div>
          </motion.div>
          )}
        </motion.div>
      </AnimatePresence>
    </div>,
    document.body,
  );
}

export function useTour() {
  const [open, setOpen] = React.useState(false);
  const [index, setIndex] = React.useState(0);
  const start = React.useCallback(() => {
    setIndex(0);
    setOpen(true);
  }, []);
  return { open, setOpen, index, setIndex, start };
}
