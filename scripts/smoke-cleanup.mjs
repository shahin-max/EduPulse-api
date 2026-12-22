#!/usr/bin/env node
/**
 * Removes the rows that scripts/phase1-smoke.mjs leaves behind (tagged "SMOKE <run id>").
 *
 *   node scripts/smoke-cleanup.mjs            # dry run: lists what would go, changes nothing
 *   node scripts/smoke-cleanup.mjs --delete   # deletes it, in one transaction
 *
 * Uses DATABASE_URL from .env (or the environment). It starts from the tagged rows (smoke users,
 * the SMK-… batch, chapters, questions, exams, fee plans, announcements, the enquiry) and follows the
 * database's own foreign keys to everything that hangs off them, children first. Two kinds of
 * reference are kept rather than deleted, and only their link to a smoke row is cleared:
 * audit_logs (the history stays; the actor becomes unknown) and KEEP_ROW below, for rows owned by
 * real staff that merely point at a smoke user.
 */
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import mariadb from 'mariadb';

const DELETE = process.argv.includes('--delete');
const envPath = new URL('../.env', import.meta.url);
const dotenv = existsSync(envPath) ? parse(readFileSync(envPath)) : {};
const databaseUrl = process.env.DATABASE_URL ?? dotenv.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is not set');
const url = new URL(databaseUrl);
const database = url.pathname.replace(/^\//, '');

/** Where the smoke run's own rows start: table → SQL condition. */
const ROOTS = {
  users: "email LIKE 'smoke.%@example.com' OR full_name LIKE 'SMOKE %'",
  batches: "code LIKE 'SMK-%' OR name LIKE 'SMOKE %'",
  chapters: "title LIKE 'SMOKE %'",
  questions: "question_text LIKE 'SMOKE %'",
  exams: "title LIKE 'SMOKE %'",
  assignments: "title LIKE 'SMOKE %'",
  class_sessions: "title LIKE 'SMOKE %'",
  study_materials: "title LIKE 'SMOKE %'",
  fee_plans: "title LIKE 'SMOKE %'",
  announcements: "title LIKE 'SMOKE %'",
  admission_enquiries:
    "email LIKE 'smoke.%@example.com' OR student_name LIKE 'SMOKE %'",
};

/** Nullable references that are cleared instead of deleting the referencing row. */
const KEEP_ROW = new Set([
  'audit_logs.actor_user_id',
  'website_content.updated_by',
  'courses.created_by',
  'admission_enquiries.assigned_to',
  'enquiry_notes.author_id',
  'scholarship_tests.created_by',
]);

const conn = await mariadb.createConnection({
  host: url.hostname,
  port: url.port ? Number(url.port) : 3306,
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  database,
  allowPublicKeyRetrieval: true,
  bigIntAsNumber: true,
});
const q = (sql, params = []) => conn.query(sql, params);
const ident = (name) => `\`${name.replace(/`/g, '``')}\``;

try {
  // Foreign keys, whole: child (c1, c2…) → parent (r1, r2…). A key over several columns (e.g.
  // fee_plans (batch_id, branch_id) → batches) only matches when every column does.
  const fkColumns = await q(
    `SELECT CONSTRAINT_NAME n, TABLE_NAME t, COLUMN_NAME c, REFERENCED_TABLE_NAME rt, REFERENCED_COLUMN_NAME rc
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
    [database],
  );
  const fkMap = new Map();
  for (const r of fkColumns) {
    const id = `${r.t}.${r.n}`;
    if (!fkMap.has(id)) fkMap.set(id, { t: r.t, rt: r.rt, cols: [], refs: [] });
    fkMap.get(id).cols.push(r.c);
    fkMap.get(id).refs.push(r.rc);
  }
  const fks = [...fkMap.values()];
  const points = (fk, child, parent) =>
    fk.cols.every(
      (c, i) => child[c] != null && child[c] === parent[fk.refs[i]],
    );
  const pk = new Map(
    (
      await q(
        `SELECT TABLE_NAME t, GROUP_CONCAT(COLUMN_NAME ORDER BY ORDINAL_POSITION) cols
           FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = ? AND CONSTRAINT_NAME = 'PRIMARY' GROUP BY TABLE_NAME`,
        [database],
      )
    ).map((r) => [r.t, r.cols.split(',')]),
  );

  /** table → Map(key string → row) of rows to delete. */
  const doomed = new Map();
  /** "table.column" → Set of row keys whose link gets cleared. */
  const cleared = new Map();
  const keyOf = (table, row) =>
    pk
      .get(table)
      .map((c) => String(row[c]))
      .join('|');
  const queue = [];
  const add = (table, rows) => {
    if (!doomed.has(table)) doomed.set(table, new Map());
    const set = doomed.get(table);
    for (const row of rows) {
      const k = keyOf(table, row);
      if (!set.has(k)) {
        set.set(k, row);
        queue.push([table, row]);
      }
    }
  };

  for (const [table, where] of Object.entries(ROOTS))
    add(table, await q(`SELECT * FROM ${ident(table)} WHERE ${where}`));

  // Follow references from every doomed row to the rows that point at it.
  while (queue.length) {
    const [table, row] = queue.shift();
    for (const fk of fks.filter((f) => f.rt === table)) {
      const values = fk.refs.map((rc) => row[rc]);
      if (values.some((v) => v === null || v === undefined)) continue;
      const children = await q(
        `SELECT * FROM ${ident(fk.t)} WHERE ${fk.cols.map((c) => `${ident(c)} = ?`).join(' AND ')}`,
        values,
      );
      if (!children.length) continue;
      const ref = `${fk.t}.${fk.cols.join('+')}`;
      if (KEEP_ROW.has(ref)) {
        const kept = children.filter(
          (r) => !doomed.get(fk.t)?.has(keyOf(fk.t, r)),
        );
        if (kept.length) {
          if (!cleared.has(ref)) cleared.set(ref, new Set());
          for (const r of kept) cleared.get(ref).add(keyOf(fk.t, r));
        }
        continue;
      }
      add(fk.t, children);
    }
  }
  // A row cleared above may later turn out to be doomed itself; then it is simply deleted.
  for (const [ref, keys] of cleared) {
    const table = ref.split('.')[0];
    for (const k of keys) if (doomed.get(table)?.has(k)) keys.delete(k);
  }

  const label = (table, row) =>
    row.full_name ??
    row.name ??
    row.title ??
    row.question_text ??
    row.student_name ??
    row.description ??
    row.code ??
    '';
  console.log(
    `Database ${url.hostname}/${database}: ${DELETE ? 'DELETING' : 'dry run (add --delete to remove)'}\n`,
  );
  let total = 0;
  for (const [table, rows] of [...doomed].sort()) {
    if (!rows.size) continue;
    total += rows.size;
    const samples = [
      ...new Set(
        [...rows.values()]
          .map((r) => String(label(table, r)).slice(0, 50))
          .filter(Boolean),
      ),
    ].slice(0, 3);
    console.log(
      `  delete ${String(rows.size).padStart(4)}  ${table}${samples.length ? `  (e.g. ${samples.join('; ')})` : ''}`,
    );
  }
  for (const [ref, keys] of cleared)
    if (keys.size)
      console.log(
        `  unlink ${String(keys.size).padStart(4)}  ${ref} → NULL (row kept)`,
      );
  console.log(`\n  ${total} rows to delete.`);
  if (!total || !DELETE) process.exit(0);

  // Delete children before parents: repeat over the tables until nothing is left.
  await conn.beginTransaction();
  for (const [ref, keys] of cleared) {
    const [table, column] = ref.split('.');
    const cols = pk.get(table);
    for (const k of keys) {
      const values = k.split('|');
      await q(
        `UPDATE ${ident(table)} SET ${ident(column)} = NULL WHERE ${cols.map((c) => `${ident(c)} = ?`).join(' AND ')}`,
        values,
      );
    }
  }
  const remaining = new Map([...doomed].map(([t, rows]) => [t, new Map(rows)]));
  for (let pass = 0; [...remaining.values()].some((r) => r.size); pass++) {
    if (pass > 50)
      throw new Error('Could not order the deletes (a reference cycle?)');
    for (const [table, rows] of remaining) {
      // Wait while another doomed row still points at one of these.
      const blocked = fks.some(
        (f) =>
          f.rt === table &&
          f.t !== table &&
          remaining.get(f.t)?.size &&
          [...remaining.get(f.t).values()].some((child) =>
            [...rows.values()].some((row) => points(f, child, row)),
          ),
      );
      if (blocked) continue;
      const cols = pk.get(table);
      for (const [k, row] of rows) {
        await q(
          `DELETE FROM ${ident(table)} WHERE ${cols.map((c) => `${ident(c)} = ?`).join(' AND ')}`,
          cols.map((c) => row[c]),
        );
        rows.delete(k);
      }
    }
  }
  await conn.commit();
  console.log('  Done.');
} catch (error) {
  await conn.rollback().catch(() => {});
  throw error;
} finally {
  await conn.end();
}
