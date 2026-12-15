import request from "supertest";
import app from "../../src/app";

describe.each([
  ["/privacy", "Politique de confidentialité"],
  ["/delete-account", "Supprimer votre compte"],
])("public page %s", (url, heading) => {
  it("is served as HTML", async () => {
    const res = await request(app).get(url);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.text).toContain(heading);
  });

  it("loads its language toggle from a same-origin script (no inline script, CSP-safe)", async () => {
    const page = await request(app).get(url);
    expect(page.text).not.toMatch(/<script>/);
    expect(page.text).toContain('<script src="/public/lang-toggle.js"></script>');
  });
});

it("serves the shared language toggle", async () => {
  const js = await request(app).get("/public/lang-toggle.js");
  expect(js.status).toBe(200);
  expect(js.headers["content-type"]).toMatch(/javascript/);
});
