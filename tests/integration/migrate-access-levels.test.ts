import mongoose from "mongoose";
import { AccessLevel } from "../../src/modules/device/deviceAccess.model";
import { getDeviceAccessLevel } from "../../src/modules/device/device.access";
import { levelFromLegacy, migrateAccessLevels } from "../../src/scripts/migrate-access-levels";
import { useTestDatabase } from "../helpers/db";

useTestDatabase();

const raw = () => mongoose.connection.db!.collection("deviceaccesses");
const oid = () => new mongoose.Types.ObjectId();

/** The four legacy documents found in production, same shapes. */
async function insertProductionShapes() {
  const owner = oid();
  const device = { _id: oid(), ownerId: owner };
  const docs = [
    { _id: oid(), userId: oid(), device: device._id, access: [3, 2, 1] },
    { _id: oid(), userId: oid(), device: device._id, access: [3, 2, 1] },
    { _id: oid(), userId: oid(), device: device._id, access: [1, 3, 2] },
    { _id: oid(), userId: oid(), device: device._id, access: [1] },
  ];
  await raw().insertMany(docs);
  return { device, docs };
}

describe("levelFromLegacy", () => {
  it.each([
    [[1, 2, 3], AccessLevel.ADMIN],
    [[3, 2, 1], AccessLevel.ADMIN],
    [[1, 3, 2], AccessLevel.ADMIN],
    [[1], AccessLevel.STANDARD],
  ])("%j -> %i", (access, level) => {
    expect(levelFromLegacy({ _id: 1, access })).toBe(level);
  });

  it.each([[[]], [[2]], [[3]], [[1, 2]], [[2, 3]]])("%j is not guessed", (access) => {
    expect(levelFromLegacy({ _id: 1, access })).toBeNull();
  });

  it("hasAccess false is not guessed", () => {
    expect(levelFromLegacy({ _id: 1, hasAccess: false, access: [1] })).toBeNull();
  });
});

describe("migrateAccessLevels", () => {
  it("dry run reports and writes nothing", async () => {
    await insertProductionShapes();
    const report = await migrateAccessLevels(mongoose.connection.db!, { apply: false });

    expect(report.converted.map((c) => c.level).sort()).toEqual([2, 3, 3, 3]);
    expect(await raw().countDocuments({ accessLevel: { $exists: true } })).toBe(0);
  });

  it("apply sets accessLevel, keeps the legacy field, and the new code reads it", async () => {
    const { device, docs } = await insertProductionShapes();
    await migrateAccessLevels(mongoose.connection.db!, { apply: true });

    expect(await raw().countDocuments({ accessLevel: AccessLevel.ADMIN })).toBe(3);
    expect(await raw().countDocuments({ accessLevel: AccessLevel.STANDARD })).toBe(1);
    expect(await raw().countDocuments({ access: { $exists: true } })).toBe(4);

    expect(await getDeviceAccessLevel(String(docs[0].userId), device)).toBe(AccessLevel.ADMIN);
    expect(await getDeviceAccessLevel(String(docs[3].userId), device)).toBe(AccessLevel.STANDARD);
  });

  it("is safe to run twice", async () => {
    await insertProductionShapes();
    await migrateAccessLevels(mongoose.connection.db!, { apply: true });
    const second = await migrateAccessLevels(mongoose.connection.db!, { apply: true });

    expect(second.converted).toHaveLength(0);
    expect(second.alreadyMigrated).toBe(4);
  });

  it("--drop-legacy removes access/hasAccess and the new code still reads the level", async () => {
    const { device, docs } = await insertProductionShapes();
    await raw().updateOne({ _id: docs[0]._id }, { $set: { hasAccess: true } });

    const dry = await migrateAccessLevels(mongoose.connection.db!, { apply: false, dropLegacy: true });
    expect(dry.legacyRemoved).toBe(4);
    expect(await raw().countDocuments({ access: { $exists: true } })).toBe(4);

    await migrateAccessLevels(mongoose.connection.db!, { apply: true, dropLegacy: true });
    expect(await raw().countDocuments({ access: { $exists: true } })).toBe(0);
    expect(await raw().countDocuments({ hasAccess: { $exists: true } })).toBe(0);
    expect(await raw().countDocuments({ accessLevel: { $exists: true } })).toBe(4);
    expect(await getDeviceAccessLevel(String(docs[0].userId), device)).toBe(AccessLevel.ADMIN);
    expect(await getDeviceAccessLevel(String(docs[3].userId), device)).toBe(AccessLevel.STANDARD);
  });

  it("--drop-legacy also cleans accesses converted by an earlier run", async () => {
    await insertProductionShapes();
    await migrateAccessLevels(mongoose.connection.db!, { apply: true });
    expect(await raw().countDocuments({ access: { $exists: true } })).toBe(4);

    const report = await migrateAccessLevels(mongoose.connection.db!, { apply: true, dropLegacy: true });
    expect(report.converted).toHaveLength(0);
    expect(report.legacyRemoved).toBe(4);
    expect(await raw().countDocuments({ access: { $exists: true } })).toBe(0);
  });

  it("--drop-legacy never touches an access it could not convert", async () => {
    await raw().insertOne({ _id: oid(), userId: oid(), device: oid(), access: [3] });
    await migrateAccessLevels(mongoose.connection.db!, { apply: true, dropLegacy: true });
    expect(await raw().countDocuments({ access: [3], accessLevel: { $exists: false } })).toBe(1);
  });

  it("leaves uncovered combinations untouched and reports them", async () => {
    await raw().insertOne({ _id: oid(), userId: oid(), device: oid(), access: [3] });
    const report = await migrateAccessLevels(mongoose.connection.db!, { apply: true });

    expect(report.unmapped).toHaveLength(1);
    expect(await raw().countDocuments({ accessLevel: { $exists: true } })).toBe(0);
  });
});
