import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL_MIGRATE ?? '' },
  schemaFilter: ['public'],
  // Roles are created by drizzle/0000_bootstrap.sql, not managed by drizzle-kit.
  entities: { roles: false },
  strict: true,
  verbose: true,
});
