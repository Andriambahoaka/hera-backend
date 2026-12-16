import request from "supertest";
import app from "../../src/app";
import User from "../../src/modules/user/user.model";
import { useTestDatabase } from "../helpers/db";
import { bearer, createUser } from "../helpers/factories";

useTestDatabase();

const tokensOf = async (user: { _id: unknown }) =>
  (await User.findById(user._id).select("devicesToken").lean())!.devicesToken;

describe("push tokens", () => {
  it("logout removes the device token", async () => {
    const user = await createUser({ devicesToken: ["phone-1", "phone-2"] });

    const res = await request(app)
      .post("/api/users/logout")
      .set("Authorization", bearer(user))
      .send({ deviceToken: "phone-1" });

    expect(res.status).toBe(200);
    expect(await tokensOf(user)).toEqual(["phone-2"]);
  });

  it("registering a token on a new account detaches it from the previous account", async () => {
    const previous = await createUser({ devicesToken: ["shared-phone", "other-phone"] });
    const next = await createUser();

    const res = await request(app)
      .post("/api/users/device-token")
      .set("Authorization", bearer(next))
      .send({ deviceToken: "shared-phone" });

    expect(res.status).toBe(200);
    expect(await tokensOf(next)).toEqual(["shared-phone"]);
    expect(await tokensOf(previous)).toEqual(["other-phone"]);
  });

  it("re-registering a token on the same account keeps it once", async () => {
    const user = await createUser({ devicesToken: ["phone-1"] });

    await request(app).post("/api/users/device-token").set("Authorization", bearer(user)).send({ deviceToken: "phone-1" });

    expect(await tokensOf(user)).toEqual(["phone-1"]);
  });
});
