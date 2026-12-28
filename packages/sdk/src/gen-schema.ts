import { writeFileSync } from 'node:fs';
import { manifestJsonSchema } from './manifest.js';

writeFileSync(
  new URL('../tool.schema.json', import.meta.url),
  `${JSON.stringify(manifestJsonSchema(), null, 2)}\n`,
);
