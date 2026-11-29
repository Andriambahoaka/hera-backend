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
 * By default the legacy fields (`access`, `hasAccess`) are kept, so rolling back to the
 * old code still works. With --drop-legacy they are removed from every converted
 * (or already converted) access: run it only once the NEW code is live, since the old
 * code reads `access` only. Unconverted accesses always keep their legacy fields.
 * Safe to run twice.
 *
 * Usage (inside the api container, uses its MONGO_URI):
 *   node dist/scripts/migrate-access-levels.js                          # dry run, writes nothing
 *   node dist/scripts/migrate-access-levels.js --apply                  # adds accessLevel
 *   node dist/scripts/migrate-access-levels.js --drop-legacy            # dry run incl. removal
 *   node dist/scripts/migrate-access-levels.js --apply --drop-legacy    # adds accessLevel, removes access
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
  /** Accesses whose legacy fields are (or would be) removed. */
  legacyRemoved: number;
};

const LEGACY_UNSET = { access: "", hasAccess: "" } as const;
const hasLegacy = (doc: LegacyAccess) => doc.access !== undefined || doc.hasAccess !== undefined;

export async function migrateAccessLevels(
  db: Db,
  { apply, dropLegacy = false }: { apply: boolean; dropLegacy?: boolean }
): Promise<MigrationReport> {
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
    legacyRemoved: 0,
  };

  for (const doc of docs) {
    if ((doc as { accessLevel?: unknown }).accessLevel !== undefined) {
      report.alreadyMigrated += 1;
      if (dropLegacy && hasLegacy(doc)) {
        report.legacyRemoved += 1;
        if (apply) {
          await collection.updateOne(
            { _id: doc._id as never, accessLevel: { $exists: true } },
            { $unset: LEGACY_UNSET }
          );
        }
      }
      continue;
    }
    const level = levelFromLegacy(doc);
    if (level === null) {
      report.unmapped.push({ id: String(doc._id), hasAccess: doc.hasAccess, access: doc.access });
      continue;
    }
    report.converted.push({ id: String(doc._id), access: doc.access, level });
    if (dropLegacy) report.legacyRemoved += 1;
    if (apply) {
      await collection.updateOne(
        { _id: doc._id as never, accessLevel: { $exists: false } },
        dropLegacy ? { $set: { accessLevel: level }, $unset: LEGACY_UNSET } : { $set: { accessLevel: level } }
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
  const dropLegacy = process.argv.includes("--drop-legacy");
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not set.");

  await mongoose.connect(uri);
  try {
    const report = await migrateAccessLevels(mongoose.connection.db!, { apply, dropLegacy });

    console.log(`Mode: ${apply ? "APPLY (writing)" : "DRY RUN (nothing written)"}`);
    console.log(`Database: ${mongoose.connection.name}`);
    console.log(`Legacy fields: ${dropLegacy ? "REMOVED (access, hasAccess)" : "kept"}`);
    console.log(`Accesses: ${report.total} | already migrated: ${report.alreadyMigrated}`);
    for (const c of report.converted) {
      console.log(`  ${apply ? "converted" : "would convert"} ${c.id}: access ${JSON.stringify(c.access)} -> level ${c.level}`);
    }
    for (const u of report.unmapped) {
      console.log(`  NOT CONVERTED ${u.id}: hasAccess ${u.hasAccess} access ${JSON.stringify(u.access)} (combination not covered)`);
    }
    if (dropLegacy) {
      console.log(`  legacy fields ${apply ? "removed from" : "would be removed from"} ${report.legacyRemoved} access(es)`);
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
