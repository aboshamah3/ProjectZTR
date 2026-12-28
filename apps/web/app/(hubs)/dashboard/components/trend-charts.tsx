'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import dynamic from 'next/dynamic';
import type { ApexOptions } from 'apexcharts';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatCount, type Bucket, type DashboardData } from './dashboard-data';

// ApexCharts touches `window` when it loads, so it renders on the client only.
const ApexChart = dynamic(() => import('react-apexcharts'), { ssr: false, loading: () => <Skeleton className="h-[250px] w-full" /> });

type Granularity = DashboardData['range']['granularity'];

const SERIES_COLORS = ['var(--chart-1)', 'var(--chart-2)'];

/** A bucket's axis label: "Dec 12" (day), "Dec 8" (week starting), "Dec" or "Dec 25" (month). */
function bucketLabel(b: Bucket, g: Granularity, spansYears: boolean): string {
  const d = new Date(`${b.start}T00:00:00`);
  if (g === 'month') return d.toLocaleDateString('en-US', { month: 'short', ...(spansYears ? { year: '2-digit' } : {}) });
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** The longer name of a bucket for tooltips and the text alternative. */
function bucketName(b: Bucket, g: Granularity): string {
  const start = new Date(`${b.start}T00:00:00`);
  const base =
    g === 'day'
      ? start.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
      : g === 'week'
        ? `Week of ${start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`
        : start.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  return b.partial ? `${base} (partial)` : base;
}

/** Room one x-axis label needs ("Dec 18*" at 12px, plus a gap). */
const LABEL_PX = 60;

/**
 * Which buckets get an x-axis label in a plot `width` px wide: every one when they fit, else every
 * n-th, counted back from the last bucket so the newest (often partial) one is always labelled.
 * Whole labels on a phone instead of ApexCharts trimming every one to "Dec…". `width` 0 (not
 * measured yet) labels every bucket.
 */
export function visibleLabels(count: number, width: number): boolean[] {
  const fits = width > 0 ? Math.max(2, Math.floor(width / LABEL_PX)) : count;
  const step = count <= fits ? 1 : Math.ceil(count / fits);
  return Array.from({ length: count }, (_, i) => (count - 1 - i) % step === 0);
}

/** The width of an element, kept current as it resizes (0 until measured). */
function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => setWidth(Math.round(entries[0]?.contentRect.width ?? 0)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

const HTML_CODES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const asText = (s: string) => s.replace(/[&<>"']/g, (c) => HTML_CODES[c]!);

/** The box beside the pointer: the period, then each series with its exact number. ApexCharts takes it as HTML. */
export function tooltipHtml(title: string, rows: { name: string; color: string; value: number }[]): string {
  const items = rows.map(
    ({ name, color, value }) =>
      `<li class="flex justify-between gap-4.5"><span class="flex items-center gap-1.5"><i class="size-2 rounded-full" style="background:${color}"></i>${asText(name)}</span><b class="font-semibold">${formatCount(value)}</b></li>`,
  );
  return `<ul class="space-y-2 p-3.5 text-sm"><li class="font-medium">${asText(title)}</li>${items.join('')}</ul>`;
}

const AXIS_TEXT = { colors: 'var(--color-secondary-foreground)', fontSize: '12px' };

/**
 * Only what differs from ApexCharts' own defaults. The charts are for reading: no buttons, no zoom, no
 * movement. Colours are the theme's CSS variables, so dark mode needs nothing extra.
 */
function chartOptions(type: 'line' | 'bar', names: string[], labels: string[], titles: string[]): ApexOptions {
  const shape: ApexOptions =
    type === 'line'
      ? { stroke: { curve: 'smooth', width: 3 } }
      : {
          // The see-through edge keeps the two columns of a bucket apart.
          stroke: { width: 2, colors: ['transparent'] },
          plotOptions: { bar: { columnWidth: '55%', borderRadius: 3, borderRadiusApplication: 'end' } },
        };
  return {
    ...shape,
    chart: { fontFamily: 'inherit', toolbar: { show: false }, zoom: { enabled: false }, animations: { enabled: false } },
    colors: SERIES_COLORS,
    dataLabels: { enabled: false },
    // A line's last point sits on the right edge of the plot: room so its label ("Dec 18*") is not cut.
    grid: { borderColor: 'var(--color-border)', strokeDashArray: 5, padding: { right: type === 'line' ? 30 : 0 } },
    legend: {
      position: 'top',
      horizontalAlign: 'left',
      fontSize: '13px',
      labels: { colors: AXIS_TEXT.colors },
      markers: { size: 5, offsetX: -2 },
      itemMargin: { horizontal: 10, vertical: 0 },
    },
    // A dot on every point of a line, larger under the pointer. The marks in the legend take their edge from here too.
    markers: { size: type === 'line' ? 3 : 0, strokeColors: SERIES_COLORS, hover: { sizeOffset: 3 } },
    xaxis: {
      categories: labels,
      // Always level: a narrow plot gets fewer labels (`visibleLabels`), not slanted ones.
      labels: { rotate: 0, style: AXIS_TEXT },
      axisBorder: { show: false },
      axisTicks: { show: false },
      crosshairs: type === 'line' ? { position: 'front', stroke: { color: 'var(--color-primary)' } } : { show: false },
      tooltip: { enabled: false },
    },
    // Counts: from zero, in whole numbers, about four steps.
    yaxis: { min: 0, tickAmount: 4, forceNiceScale: true, labels: { style: AXIS_TEXT, formatter: (n: number) => formatCount(Math.round(n)) } },
    // One box for the whole bucket, wherever the pointer is above it.
    tooltip: {
      shared: true,
      intersect: false,
      custom: ({ series, dataPointIndex: at }: { series: number[][]; dataPointIndex: number }) =>
        tooltipHtml(
          titles[at] ?? '',
          names.map((name, i) => ({ name, color: SERIES_COLORS[i]!, value: series[i]?.[at] ?? 0 })),
        ),
    },
  };
}

interface SeriesDef {
  name: string;
  values: (number | null)[];
}

/** The chart's numbers as a table for screen readers (the chart itself is hidden from them). */
function ChartTable({ caption, rows, series }: { caption: string; rows: string[]; series: SeriesDef[] }) {
  return (
    // The wrapper hides it: `sr-only` on a <table> does not take its 1px width (a table sizes to
    // its content), so on a phone the table widened the page.
    <div className="sr-only">
      <table data-testid="chart-table">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Period</th>
            {series.map((s) => (
              <th key={s.name} scope="col">
                {s.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r}>
              <th scope="row">{r}</th>
              {series.map((s) => (
                <td key={s.name}>{s.values[i] === null ? 'Not available' : formatCount(s.values[i]!)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TrendCard({
  title,
  testId,
  data,
  series,
  type,
  empty,
  note,
}: {
  title: string;
  testId: string;
  data: DashboardData;
  series: SeriesDef[];
  type: 'line' | 'bar';
  /** Shown instead of the chart when there is nothing to plot. */
  empty: string | null;
  note?: string | null;
}) {
  const g = data.range.granularity;
  const spansYears = data.buckets.length > 0 && data.buckets[0]!.start.slice(0, 4) !== data.buckets.at(-1)!.start.slice(0, 4);
  const [box, width] = useWidth<HTMLDivElement>();
  // The plot is narrower than the card by the y-axis labels (about 40 px).
  const shown = visibleLabels(data.buckets.length, width > 0 ? width - 40 : 0);
  const categories = data.buckets.map((b, i) => (shown[i] ? `${bucketLabel(b, g, spansYears)}${b.partial ? '*' : ''}` : ''));
  const titles = data.buckets.map((b) => bucketName(b, g));
  const plotted = series.filter((s) => s.values.some((v) => v !== null));
  const names = plotted.map((s) => s.name);
  const anyPartial = data.buckets.some((b) => b.partial);
  return (
    <Card className="h-full min-w-0" data-testid={testId}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      {/* `relative`: the screen-reader table is absolutely positioned and must not widen the page. */}
      <CardContent className="relative flex min-w-0 grow flex-col justify-end gap-2 p-3">
        {empty ? (
          <p className="flex h-[250px] items-center justify-center px-4 text-center text-sm text-muted-foreground" data-testid={`${testId}-empty`}>
            {empty}
          </p>
        ) : (
          <>
            <div aria-hidden className="min-w-0" ref={box}>
              <ApexChart
                type={type}
                height={250}
                options={chartOptions(type, names, categories, titles)}
                series={plotted.map((s) => ({ name: s.name, data: s.values.map((v) => v ?? 0) }))}
              />
            </div>
            <ChartTable caption={`${title}, per ${g}`} rows={titles} series={series} />
          </>
        )}
        {!empty && (anyPartial || note) ? (
          <p className="px-2 text-xs text-muted-foreground">
            {anyPartial ? '* Partial period: it has not ended yet or the range cuts it.' : null}
            {anyPartial && note ? ' ' : null}
            {note}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** People contacted vs people who replied: two lines. */
export function PeopleTrend({ data }: { data: DashboardData }) {
  const contacted = data.buckets.map((b) => b.contacted);
  const replied = data.buckets.map((b) => b.replied);
  const none = [...contacted, ...replied].every((v) => v === 0);
  return (
    <TrendCard
      title="People contacted and replies"
      testId="trend-people"
      data={data}
      type="line"
      series={[
        { name: 'People contacted', values: contacted },
        { name: 'People who replied', values: replied },
      ]}
      empty={none ? 'No one was contacted and no one replied in this period. The chart fills in once messages go out.' : null}
      note="A person counts once per period they were active in."
    />
  );
}

/** Meetings booked vs deals won: grouped columns. */
export function OutcomesTrend({ data }: { data: DashboardData }) {
  const meetings = data.buckets.map((b) => b.meetings);
  const won = data.buckets.map((b) => b.won);
  const meetingsKnown = data.totals.meetings.available;
  const wonKnown = data.totals.won.available;
  const none = [...meetings, ...won].every((v) => v === null || v === 0);
  let empty: string | null = null;
  if (!meetingsKnown && !wonKnown) empty = 'Meetings and won deals cannot be counted yet.';
  else if (none) empty = 'No meetings were booked and no deals were won in this period.';
  const notes = [
    !meetingsKnown ? 'Meetings are not counted until a booking tool is connected.' : null,
    !wonKnown ? 'Your role cannot see deals.' : null,
  ].filter(Boolean);
  return (
    <TrendCard
      title="Meetings booked and deals won"
      testId="trend-outcomes"
      data={data}
      type="bar"
      series={[
        { name: 'Meetings booked', values: meetings },
        { name: 'Deals won', values: won },
      ]}
      empty={empty}
      note={notes.length ? notes.join(' ') : null}
    />
  );
}
