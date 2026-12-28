// `guide { topic? }`: the eight short topics of guide/*.md, for every caller. Read-only, and all of it is
// our own text, so nothing in it is marked as text from outside.
import { fromJsonSchema, type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { GUIDE_TOPICS, guidePage } from '../guide/index.js';
import { asTool, withoutMarks } from './format.js';
import { READS } from './tool-hints.js';
import { passThrough } from './tools-workflow.js';

export const GUIDE_TOOL = 'guide';

export const GuideOutput = z.object({
  topic: z.enum(GUIDE_TOPICS),
  title: z.string(),
  text: z.string(),
  topics: z.array(z.object({ topic: z.enum(GUIDE_TOPICS), title: z.string() })),
});

export function registerGuideTool(server: McpServer): void {
  server.registerTool(
    GUIDE_TOOL,
    {
      title: 'Guide',
      description:
        'Short help in everyday words, free to call, for when you or the person are stuck or they ask how something works. ' +
        `{ topic? } with one of ${GUIDE_TOPICS.join(', ')}; without a topic you get start. ` +
        'Returns { topic, title, text, topics }. Tell the person what answers their question in your own words, not the whole text. It does not know the state of the workspace: for what to do now, call next.',
      inputSchema: fromJsonSchema<Record<string, unknown>>(
        { type: 'object', properties: { topic: { type: 'string', enum: [...GUIDE_TOPICS] } }, additionalProperties: false },
        passThrough,
      ),
      annotations: READS,
    },
    async (args) =>
      asTool(async () => {
        const { topic } = withoutMarks((args ?? {}) as Record<string, unknown>);
        return guidePage(topic === undefined || topic === null ? undefined : String(topic));
      }),
  );
}
