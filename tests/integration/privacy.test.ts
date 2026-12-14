import request from "supertest";
import app from "../../src/app";

describe("Privacy policy page", () => {
  it("GET /privacy serves the HTML policy", async () => {
    const res = await request(app).get("/privacy");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.text).toContain("Alarme HERA");
  });

  it("loads its language toggle from a same-origin script (no inline script, CSP-safe)", async () => {
    const page = await request(app).get("/privacy");
    expect(page.text).not.toMatch(/<script>/);
    expect(page.text).toContain('<script src="/public/privacy_policy.js"></script>');

    const js = await request(app).get("/public/privacy_policy.js");
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toMatch(/javascript/);
  });
});
