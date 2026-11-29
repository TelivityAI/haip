/**
 * audit_logs.user_id holds the token subject of whoever acted. A generic OIDC
 * subject (Zitadel: numeric string) is not a UUID, so the column is text
 * (migration 0035), like users.keycloak_sub (0032). Static guardrail: no
 * Postgres needed.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { actorFields } from '@telivityhaip/shared';
import { auditLogs } from './schema/audit.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('audit_logs.user_id accepts any OIDC subject', () => {
  it('is text in the Drizzle schema', () => {
    const col = getTableConfig(auditLogs).columns.find((c) => c.name === 'user_id');
    expect(col?.getSQLType()).toBe('text');
  });

  it('is widened to text by migration 0035', () => {
    const sql = readFileSync(join(here, 'migrations', '0035_audit_logs_user_id_text.sql'), 'utf-8');
    const body = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join(' ');
    expect(body).toMatch(/ALTER TABLE audit_logs\s+ALTER COLUMN user_id TYPE text;/);
  });

  it('carries a numeric (non-UUID) subject through actorFields unchanged', () => {
    expect(actorFields({ userId: '401673580208717829', userEmail: 'a@b.c', ipAddress: null }))
      .toMatchObject({ userId: '401673580208717829' });
  });
});
