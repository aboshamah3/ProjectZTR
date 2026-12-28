'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActionMap } from '@ztr/client';
import { FileSpreadsheet, Upload } from 'pulsoicon-react';
import { formatBytes, useFileUpload } from '@/hooks/use-file-upload';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import DialogContent, {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  Stepper,
  StepperContent,
  StepperIndicator,
  StepperItem,
  StepperNav,
  StepperPanel,
  StepperSeparator,
  StepperTitle,
  StepperTrigger,
} from '@/components/ui/stepper';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { api } from '@/lib/ztr/api';
import { actionKey } from '@/lib/ztr/query';
import { errorMessage } from './format';

type Preview = ActionMap['import.csv.preview']['output'];
type PersonField = NonNullable<Preview['mapping'][string]>;
type LawfulBasis = 'consent' | 'legitimate_interest';
type Motion = 'b2b_prospecting' | 'opt_in';

const SKIP = '__skip__';
const FIELDS: { value: PersonField; label: string }[] = [
  { value: 'email', label: 'Email' },
  { value: 'phone', label: 'Phone' },
  { value: 'name', label: 'Full name' },
  { value: 'first_name', label: 'First name' },
  { value: 'last_name', label: 'Last name' },
  { value: 'title', label: 'Title' },
  { value: 'company', label: 'Company' },
  { value: 'domain', label: 'Company domain' },
  { value: 'country', label: 'Country' },
  { value: 'timezone', label: 'Time zone' },
  { value: 'city', label: 'City' },
  { value: 'linkedin_url', label: 'LinkedIn URL' },
];
const STEPS = ['File', 'Columns', 'Permission', 'Import'];
const RUNNING = new Set(['queued', 'running']);
/** Same ceiling as core (`MAX_CSV_BYTES`). */
const MAX_BYTES = 20 * 1024 * 1024;

/** Base64 of a file's bytes (no data-URL prefix). */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the file'));
    reader.onload = () => {
      const url = String(reader.result ?? '');
      const comma = url.indexOf(',');
      resolve(comma >= 0 ? url.slice(comma + 1) : '');
    };
    reader.readAsDataURL(file);
  });
}

/** CSV import: the file, what each column is, why these people may be written to, then the job. */
export function ImportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const qc = useQueryClient();
  const [step, setStep] = useState(1);
  const [content, setContent] = useState<{ name: string; size: number; base64: string } | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [statement, setStatement] = useState('');
  const [lawfulBasis, setLawfulBasis] = useState<LawfulBasis | ''>('');
  const [motion, setMotion] = useState<Motion>('b2b_prospecting');
  const [jobId, setJobId] = useState<string | null>(null);

  const preview = useMutation({
    mutationFn: (contentBase64: string) => api.run('import.csv.preview', { contentBase64 }),
    onSuccess: (p) => {
      setMapping(Object.fromEntries(p.columns.map((c) => [c, p.mapping[c] ?? SKIP])));
      setStep(2);
    },
  });

  const start = useMutation({
    mutationFn: () =>
      api.run('import.csv.start', {
        contentBase64: content!.base64,
        mapping: Object.fromEntries(
          Object.entries(mapping).map(([col, f]) => [col, f === SKIP ? null : (f as PersonField)]),
        ),
        attestation: {
          rights: 'user_attested',
          statement: statement.trim(),
          lawfulBasis: lawfulBasis as LawfulBasis,
        },
        motion,
      }),
    onSuccess: (r) => {
      setJobId(r.importJobId);
      setStep(4);
    },
  });

  const job = useQuery({
    queryKey: actionKey('import.get', { importJobId: jobId }),
    queryFn: () => api.run('import.get', { importJobId: jobId! }),
    enabled: jobId !== null,
    refetchInterval: (q) => (q.state.data && !RUNNING.has(q.state.data.status) ? false : 1500),
  });
  const finished = job.data !== undefined && !RUNNING.has(job.data.status);
  useEffect(() => {
    if (finished) void qc.invalidateQueries({ queryKey: ['action', 'people.list'] });
  }, [finished, qc]);

  const [upload, uploadActions] = useFileUpload({
    accept: '.csv,text/csv',
    maxSize: MAX_BYTES,
    onFilesAdded: (added) => {
      const f = added[0]?.file;
      if (!(f instanceof File)) return;
      void readBase64(f).then((base64) => {
        setContent({ name: f.name, size: f.size, base64 });
        preview.mutate(base64);
      }, () => undefined);
    },
  });

  function reset() {
    setStep(1);
    setContent(null);
    setMapping({});
    setStatement('');
    setLawfulBasis('');
    setMotion('b2b_prospecting');
    setJobId(null);
    preview.reset();
    start.reset();
    uploadActions.clearFiles();
    uploadActions.clearErrors();
  }

  const mapsContact = Object.values(mapping).some((f) => f === 'email' || f === 'phone');
  const attested = statement.trim() !== '' && lawfulBasis !== '';

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) reset();
        onOpenChange(o);
      }}
    >
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import people from CSV</DialogTitle>
          <DialogDescription>Choose a file, say what each column is, and why you may write to these people.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Stepper value={step} onValueChange={setStep} className="flex flex-col gap-6">
            <StepperNav>
              {STEPS.map((title, i) => (
                <StepperItem key={title} step={i + 1} disabled className="relative">
                  <StepperTrigger className="flex items-center gap-2" tabIndex={-1}>
                    <StepperIndicator>{i + 1}</StepperIndicator>
                    <StepperTitle className="hidden sm:block">{title}</StepperTitle>
                  </StepperTrigger>
                  {i < STEPS.length - 1 && <StepperSeparator className="mx-2" />}
                </StepperItem>
              ))}
            </StepperNav>

            <StepperPanel>
              <StepperContent value={1}>
                <div
                  className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-input p-8 text-center data-[dragging=true]:bg-accent/50"
                  data-dragging={upload.isDragging || undefined}
                  onDragEnter={uploadActions.handleDragEnter}
                  onDragLeave={uploadActions.handleDragLeave}
                  onDragOver={uploadActions.handleDragOver}
                  onDrop={uploadActions.handleDrop}
                >
                  <input {...uploadActions.getInputProps()} className="sr-only" aria-label="CSV file" />
                  <Upload className="size-6 text-muted-foreground" aria-hidden />
                  <p className="text-sm text-muted-foreground">Drop a CSV file here, or</p>
                  <Button type="button" variant="outline" onClick={uploadActions.openFileDialog} disabled={preview.isPending}>
                    Choose file
                  </Button>
                  {content && (
                    <div className="flex items-center gap-2 text-sm">
                      <FileSpreadsheet className="size-4" aria-hidden />
                      <span>{content.name}</span>
                      <span className="text-muted-foreground">{formatBytes(content.size)}</span>
                    </div>
                  )}
                  {preview.isPending && <p className="text-sm text-muted-foreground">Reading the file…</p>}
                </div>
                {upload.errors.map((e) => (
                  <p key={e} className="mt-2 text-sm text-destructive">
                    {e}
                  </p>
                ))}
                {preview.isError && (
                  <Alert variant="destructive" appearance="light" className="mt-3">
                    <AlertTitle>{errorMessage(preview.error, 'Could not read the CSV')}</AlertTitle>
                  </Alert>
                )}
              </StepperContent>

              <StepperContent value={2}>
                <div className="flex flex-col gap-3">
                  <h3 className="text-sm font-semibold text-mono">What is in each column?</h3>
                  <p className="text-sm text-muted-foreground">Check what ZTR found for each column, or skip the column.</p>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Column</TableHead>
                        <TableHead className="max-sm:hidden">Sample</TableHead>
                        <TableHead>What it is</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(preview.data?.columns ?? []).map((col, i) => (
                        <TableRow key={`${col}-${i}`}>
                          <TableCell className="font-medium wrap-anywhere">
                            {col}
                            {/* Phones: the sample under the name, so the choice beside it is not cut off. */}
                            <span className="line-clamp-1 font-normal text-muted-foreground sm:hidden">{preview.data?.sample[0]?.[i] ?? ''}</span>
                          </TableCell>
                          <TableCell className="max-w-40 truncate text-muted-foreground max-sm:hidden">
                            {preview.data?.sample[0]?.[i] ?? ''}
                          </TableCell>
                          <TableCell>
                            <Select value={mapping[col] ?? SKIP} onValueChange={(v) => setMapping((m) => ({ ...m, [col]: v }))}>
                              <SelectTrigger className="w-40 sm:w-44" aria-label={`Field for ${col}`}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value={SKIP}>Skip</SelectItem>
                                {FIELDS.map((f) => (
                                  <SelectItem key={f.value} value={f.value}>
                                    {f.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  {!mapsContact && <p className="text-sm text-destructive">At least one column must be an email address or a phone number.</p>}
                </div>
              </StepperContent>

              <StepperContent value={3}>
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="import-statement">Where do these people come from, and why may you write to them?</Label>
                    <Textarea
                      id="import-statement"
                      value={statement}
                      maxLength={2000}
                      placeholder="For example: visitors of our stand at a trade fair who gave us their card"
                      onChange={(e) => setStatement(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label id="import-basis">What allows you to write to them?</Label>
                    <RadioGroup aria-labelledby="import-basis" value={lawfulBasis} onValueChange={(v) => setLawfulBasis(v as LawfulBasis)} className="flex flex-col gap-2.5">
                      <div className="flex items-center gap-2">
                        <RadioGroupItem value="legitimate_interest" id="import-basis-li" />
                        <Label htmlFor="import-basis-li">My offer matters to their work (legitimate interest)</Label>
                      </div>
                      <div className="flex items-center gap-2">
                        <RadioGroupItem value="consent" id="import-basis-consent" />
                        <Label htmlFor="import-basis-consent">They said yes to hearing from me (consent)</Label>
                      </div>
                    </RadioGroup>
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label id="import-motion">Who are they?</Label>
                    <RadioGroup aria-labelledby="import-motion" value={motion} onValueChange={(v) => setMotion(v as Motion)} className="flex flex-col gap-2.5">
                      <div className="flex items-center gap-2">
                        <RadioGroupItem value="b2b_prospecting" id="import-motion-b2b" />
                        <Label htmlFor="import-motion-b2b">Business contacts</Label>
                      </div>
                      <div className="flex items-center gap-2">
                        <RadioGroupItem value="opt_in" id="import-motion-optin" />
                        <Label htmlFor="import-motion-optin">People who signed up or asked to hear from me</Label>
                      </div>
                    </RadioGroup>
                  </div>
                  {start.isError && (
                    <Alert variant="destructive" appearance="light">
                      <AlertTitle>{errorMessage(start.error, 'Could not start the import')}</AlertTitle>
                    </Alert>
                  )}
                </div>
              </StepperContent>

              <StepperContent value={4}>
                {job.isError ? (
                  <Alert variant="destructive" appearance="light">
                    <AlertTitle>{errorMessage(job.error, 'Could not load the import status')}</AlertTitle>
                  </Alert>
                ) : !job.data ? (
                  <p className="text-sm text-muted-foreground">Starting…</p>
                ) : (
                  <div className="flex flex-col gap-4">
                    <div className="flex items-center gap-2">
                      <Badge
                        variant={job.data.status === 'succeeded' ? 'success' : job.data.status === 'failed' ? 'destructive' : 'secondary'}
                        appearance="light"
                      >
                        {job.data.status}
                      </Badge>
                      <span className="text-sm text-muted-foreground">
                        {job.data.created} created, {job.data.updated} updated, {job.data.skipped} skipped of {job.data.total}
                      </span>
                    </div>
                    <Progress
                      value={
                        finished
                          ? 100
                          : job.data.total > 0
                            ? ((job.data.created + job.data.updated + job.data.skipped) / job.data.total) * 100
                            : 0
                      }
                    />
                    {job.data.suppressedCount > 0 && (
                      <p className="text-sm text-muted-foreground">
                        {job.data.suppressedCount} {job.data.suppressedCount === 1 ? 'row is' : 'rows are'} on your do-not-contact list. ZTR will not write to {job.data.suppressedCount === 1 ? 'that address' : 'those addresses'}.
                      </p>
                    )}
                    {job.data.errors.length > 0 && (
                      <Alert variant="warning" appearance="light">
                        <AlertTitle>
                          {job.data.errorCount} row {job.data.errorCount === 1 ? 'error' : 'errors'}
                        </AlertTitle>
                        <AlertDescription>
                          <ul className="mt-1 flex max-h-48 flex-col gap-1 overflow-y-auto" data-testid="import-errors">
                            {job.data.errors.map((e, i) => (
                              <li key={`${e.line}-${i}`} className="flex gap-2">
                                <span className="font-medium">{`Line ${e.line}`}</span>
                                <span>{e.message}</span>
                              </li>
                            ))}
                          </ul>
                        </AlertDescription>
                      </Alert>
                    )}
                  </div>
                )}
              </StepperContent>
            </StepperPanel>
          </Stepper>
        </DialogBody>
        <DialogFooter>
          {step === 2 && (
            <>
              <Button type="button" variant="outline" onClick={() => reset()}>
                Back
              </Button>
              <Button type="button" disabled={!mapsContact} onClick={() => setStep(3)}>
                Next
              </Button>
            </>
          )}
          {step === 3 && (
            <>
              <Button type="button" variant="outline" onClick={() => setStep(2)}>
                Back
              </Button>
              <Button type="button" disabled={!attested || start.isPending} onClick={() => start.mutate()}>
                Start import
              </Button>
            </>
          )}
          {(step === 1 || step === 4) && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                reset();
                onOpenChange(false);
              }}
            >
              {step === 4 && finished ? 'Done' : 'Close'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
