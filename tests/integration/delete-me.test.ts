import request from "supertest";
import app from "../../src/app";
import User from "../../src/modules/user/user.model";
import Device from "../../src/modules/device/device.model";
import DeviceAccess, { AccessLevel } from "../../src/modules/device/deviceAccess.model";
import Notification from "../../src/modules/notification/notification.model";
import Activity, { ActivityType } from "../../src/modules/activity/activity.model";
import { USER_TYPE } from "../../src/modules/user/enums/userType.enum";
import cloudinary from "../../src/core/config/cloudinary";
import { mockSendEachForMulticast } from "../setup/mocks";
import { useTestDatabase } from "../helpers/db";
import { bearer, createDevice, createMember, createUser, DEFAULT_PASSWORD, grantAccess } from "../helpers/factories";

useTestDatabase();

const deleteMe = (user: Parameters<typeof bearer>[0], body: object = { password: DEFAULT_PASSWORD }) =>
  request(app).delete("/api/users/me").set("Authorization", bearer(user)).send(body);

const notificationFor = (device: { _id: unknown; deviceName: string; ownerId: unknown }, userId?: unknown) =>
  Notification.create({ device: { _id: device._id, deviceName: device.deviceName, ownerId: device.ownerId }, msgType: "alarm", userId });

describe("DELETE /api/users/me", () => {
  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it("requires authentication", async () => {
    const res = await request(app).delete("/api/users/me").send({ password: DEFAULT_PASSWORD });
    expect(res.status).toBe(401);
  });

  it("requires the password and rejects a wrong one, deleting nothing", async () => {
    const owner = await createUser();

    expect((await deleteMe(owner, {})).body.code).toBe("PASSWORD_REQUIRED");
    const wrong = await deleteMe(owner, { password: "nope" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe("PASSWORD_INCORRECT");
    expect(await User.exists({ _id: owner._id })).toBeTruthy();
  });

  it("member: deletes only their account and accesses, keeps the household log anonymised", async () => {
    const owner = await createUser();
    const member = await createMember(owner, USER_TYPE.MEMBER, { devicesToken: ["member-fcm"] });
    const device = await createDevice(owner);
    await grantAccess(owner, device, AccessLevel.ADMIN);
    await grantAccess(member, device, AccessLevel.BASIC);
    const notif = await notificationFor(device, member._id);
    await User.updateOne({ _id: member._id }, { imagePublicId: "member-pic" });

    const res = await deleteMe(member);

    expect(res.status).toBe(200);
    expect(await User.exists({ _id: member._id })).toBeNull();
    expect(await User.exists({ _id: owner._id })).toBeTruthy();
    expect(await Device.exists({ _id: device._id })).toBeTruthy();
    expect(await DeviceAccess.countDocuments({ userId: member._id })).toBe(0);
    expect(await DeviceAccess.countDocuments({ userId: owner._id })).toBe(1);

    const kept = await Notification.findById(notif._id).lean();
    expect(kept).not.toBeNull();
    expect(kept!.userId).toBeUndefined();

    expect(await Activity.exists({ ownerId: owner._id, type: ActivityType.DELETE_MEMBER })).toBeTruthy();
    expect(cloudinary.uploader.destroy).toHaveBeenCalledWith("member-pic");
    // The member's app is told it lost access before the tokens disappear.
    expect(mockSendEachForMulticast).toHaveBeenCalledWith(expect.objectContaining({ tokens: ["member-fcm"] }));
  });

  it("owner: deletes the whole household and nothing from other households", async () => {
    const owner = await createUser();
    const admin = await createMember(owner, USER_TYPE.ADMIN);
    const member = await createMember(owner, USER_TYPE.MEMBER, { devicesToken: ["member-fcm"] });
    const device = await createDevice(owner);
    await grantAccess(owner, device, AccessLevel.ADMIN);
    await grantAccess(admin, device, AccessLevel.ADMIN);
    await grantAccess(member, device, AccessLevel.BASIC);
    await notificationFor(device, member._id);
    await Activity.create({ ownerId: owner._id, type: ActivityType.ARMED, actor: { _id: member._id, name: member.name } });

    const other = await createUser();
    const otherDevice = await createDevice(other);
    await grantAccess(other, otherDevice, AccessLevel.ADMIN);
    await notificationFor(otherDevice);
    await Activity.create({ ownerId: other._id, type: ActivityType.ARMED, actor: { _id: other._id, name: other.name } });

    const res = await deleteMe(owner);

    expect(res.status).toBe(200);
    expect(await User.countDocuments({ _id: { $in: [owner._id, admin._id, member._id] } })).toBe(0);
    expect(await Device.exists({ _id: device._id })).toBeNull();
    expect(await DeviceAccess.countDocuments({ device: device._id })).toBe(0);
    expect(await Notification.countDocuments({ "device.ownerId": owner._id })).toBe(0);
    expect(await Activity.countDocuments({ ownerId: owner._id })).toBe(0);
    expect(mockSendEachForMulticast).toHaveBeenCalledWith(expect.objectContaining({ tokens: ["member-fcm"] }));

    expect(await User.exists({ _id: other._id })).toBeTruthy();
    expect(await Device.exists({ _id: otherDevice._id })).toBeTruthy();
    expect(await DeviceAccess.countDocuments({ device: otherDevice._id })).toBe(1);
    expect(await Notification.countDocuments({ "device.ownerId": other._id })).toBe(1);
    expect(await Activity.countDocuments({ ownerId: other._id })).toBe(1);
  });

  it("still deletes the account when Cloudinary fails", async () => {
    const owner = await createUser();
    await User.updateOne({ _id: owner._id }, { imagePublicId: "pic" });
    (cloudinary.uploader.destroy as jest.Mock).mockRejectedValueOnce(new Error("down"));

    expect((await deleteMe(owner)).status).toBe(200);
    expect(await User.exists({ _id: owner._id })).toBeNull();
  });

  it("DELETE /api/users/:id still works for other ids (route order)", async () => {
    const owner = await createUser();
    const member = await createMember(owner);
    const res = await request(app).delete(`/api/users/${member._id}`).set("Authorization", bearer(owner));
    expect(res.status).toBe(200);
  });
});
