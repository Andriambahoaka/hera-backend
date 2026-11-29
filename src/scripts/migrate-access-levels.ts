/**
 * One-off migration: legacy device accesses -> access levels.
 *
 * Before: { hasAccess?: boolean, access: number[] }   (1 notifications, 2 settings, 3 activity)
 * After:  { accessLevel: 0 | 1 | 2 | 3 }
 *
 * Mapping (validated for the data found in production, nothing else is guessed):
 *   access = {1, 2, 3} (any order) -> 3 (ADMIN)
 *   access = {1}                   -> 2 (STANDARD)
 *   any other combination          -> left untouched and reported
 *
 * The legacy `access` field is kept, so rolling back to the old code still works.
 * Documents that already have `accessLevel` are skipped (safe to run twice).
 *
 * Usage (inside the api container, uses its MONGO_URI):
 *   node dist/scripts/migrate-access-levels.js            # dry run: prints, writes nothing
 *   node dist/scripts/migrate-access-levels.js --apply    # writes
 */
import mongoose from "mongoose";
type Db = mongoose.mongo.Db;
import { AccessLevel } from "../modules/device/deviceAccess.model";

type LegacyAccess = {
  _id: unknown;
  userId?: unknown;
  device?: unknown;
  hasAccess?: boolean;
  access?: unknown;
};

const sameSet = (values: number[], expected: number[]) =>
  values.length === expected.length && expected.every((v) => values.includes(v));

/** New level for a legacy access, or null when the combination is not covered. */
export function levelFromLegacy(doc: LegacyAccess): AccessLevel | null {
  if (!Array.isArray(doc.access) || doc.hasAccess === false) return null;
  const values = [...new Set(doc.access as number[])];
  if (sameSet(values, [1, 2, 3])) return AccessLevel.ADMIN;
  if (sameSet(values, [1])) return AccessLevel.STANDARD;
  return null;
}

export type MigrationReport = {
  total: number;
  alreadyMigrated: number;
  converted: { id: string; access: unknown; level: AccessLevel }[];
  unmapped: { id: string; hasAccess?: boolean; access: unknown }[];
  duplicatePairs: number;
};

export async function migrateAccessLevels(db: Db, { apply }: { apply: boolean }): Promise<MigrationReport> {
  // Raw collection on purpose: the Mongoose model would apply the
  // accessLevel default (NONE) to legacy documents and hide the problem.
  const collection = db.collection("deviceaccesses");
  const docs = (await collection.find({}).toArray()) as LegacyAccess[];

  const report: MigrationReport = {
    total: docs.length,
    alreadyMigrated: 0,
    converted: [],
    unmapped: [],
    duplicatePairs: 0,
  };

  for (const doc of docs) {
    if ((doc as { accessLevel?: unknown }).accessLevel !== undefined) {
      report.alreadyMigrated += 1;
      continue;
    }
    const level = levelFromLegacy(doc);
    if (level === null) {
      report.unmapped.push({ id: String(doc._id), hasAccess: doc.hasAccess, access: doc.access });
      continue;
    }
    report.converted.push({ id: String(doc._id), access: doc.access, level });
    if (apply) {
      await collection.updateOne(
        { _id: doc._id as never, accessLevel: { $exists: false } },
        { $set: { accessLevel: level } }
      );
    }
  }

  // The new code has a unique index on (userId, device): duplicates would block it.
  const dups = await collection
    .aggregate([
      { $group: { _id: { u: "$userId", d: "$device" }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
      { $count: "n" },
    ])
    .toArray();
  report.duplicatePairs = (dups[0]?.n as number | undefined) ?? 0;

  return report;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not set.");

  await mongoose.connect(uri);
  try {
    const report = await migrateAccessLevels(mongoose.connection.db!, { apply });

    console.log(`Mode: ${apply ? "APPLY (writing)" : "DRY RUN (nothing written)"}`);
    console.log(`Database: ${mongoose.connection.name}`);
    console.log(`Accesses: ${report.total} | already migrated: ${report.alreadyMigrated}`);
    for (const c of report.converted) {
      console.log(`  ${apply ? "converted" : "would convert"} ${c.id}: access ${JSON.stringify(c.access)} -> level ${c.level}`);
    }
    for (const u of report.unmapped) {
      console.log(`  NOT CONVERTED ${u.id}: hasAccess ${u.hasAccess} access ${JSON.stringify(u.access)} (combination not covered)`);
    }
    if (report.duplicatePairs) {
      console.log(`  WARNING: ${report.duplicatePairs} user+device pair(s) have several accesses; clean them before deploying.`);
    }
    if (report.unmapped.length || report.duplicatePairs) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Migration failed:", err?.message ?? err);
    process.exit(1);
  });
}
