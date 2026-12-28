// Duplicate candidates: same organization domain (active affiliation) and similar display name.
import { sql } from 'drizzle-orm';
import { type Tx } from '@ztr/db';

export const DUPLICATE_THRESHOLD = 0.6;

export interface DuplicateCandidate {
  personId: string;
  score: number;
  reason: string;
}

export interface DuplicatePair extends DuplicateCandidate {
  /** The person the candidate duplicates (the lower id when listing the whole queue). */
  subjectId: string;
}

interface Row extends Record<string, unknown> {
  subject_id: string;
  other_id: string;
  score: number;
  domain: string;
}

const LIVE = (alias: string) => sql.raw(`${alias}.erased_at is null and not exists (
  select 1 from entity_redirect r where r.entity_type = 'person' and r.from_id = ${alias}.id and r.undone_at is null)`);

function toPair(r: Row): DuplicatePair {
  const score = Math.round(Number(r.score) * 1000) / 1000;
  return {
    subjectId: r.subject_id,
    personId: r.other_id,
    score,
    reason: `same organization domain ${r.domain}; display name similarity ${score.toFixed(2)}`,
  };
}

/** Candidates for one person, best first. Requires a shared org domain and similarity ≥ 0.6. */
export async function findDuplicateCandidates(tx: Tx, personId: string, limit = 50): Promise<DuplicateCandidate[]> {
  const res = await tx.execute<Row>(sql`
    select distinct on (b.id) a.id as subject_id, b.id as other_id, similarity(a.display_name, b.display_name) as score, oa.domain as domain
    from person a
    join affiliation fa on fa.person_id = a.id and fa.ended_at is null
    join organization_record oa on oa.id = fa.organization_id and oa.domain is not null
    join organization_record ob on ob.domain = oa.domain
    join affiliation fb on fb.organization_id = ob.id and fb.ended_at is null
    join person b on b.id = fb.person_id and b.id <> a.id
    where a.id = ${personId}::uuid
      and a.display_name is not null and b.display_name is not null
      and similarity(a.display_name, b.display_name) >= ${DUPLICATE_THRESHOLD}
      and ${LIVE('b')}
    order by b.id, score desc
  `);
  return res.rows
    .map(toPair)
    .sort((x, y) => y.score - x.score || x.personId.localeCompare(y.personId))
    .slice(0, limit)
    .map(({ personId: id, score, reason }) => ({ personId: id, score, reason }));
}

/** The whole queue: each unordered pair once, best first. */
export async function findDuplicatePairs(tx: Tx, limit = 50): Promise<DuplicatePair[]> {
  const res = await tx.execute<Row>(sql`
    select distinct on (a.id, b.id) a.id as subject_id, b.id as other_id, similarity(a.display_name, b.display_name) as score, oa.domain as domain
    from person a
    join affiliation fa on fa.person_id = a.id and fa.ended_at is null
    join organization_record oa on oa.id = fa.organization_id and oa.domain is not null
    join organization_record ob on ob.domain = oa.domain
    join affiliation fb on fb.organization_id = ob.id and fb.ended_at is null
    join person b on b.id = fb.person_id and b.id > a.id
    where a.display_name is not null and b.display_name is not null
      and similarity(a.display_name, b.display_name) >= ${DUPLICATE_THRESHOLD}
      and ${LIVE('a')} and ${LIVE('b')}
    order by a.id, b.id
  `);
  return res.rows
    .map(toPair)
    .sort((x, y) => y.score - x.score || x.subjectId.localeCompare(y.subjectId))
    .slice(0, limit);
}
