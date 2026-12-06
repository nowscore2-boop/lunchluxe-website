import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createApp, verifyPassword } from "../app.js";
import { date, InputError, reviewPhoto, validateCatalog } from "../validation.js";
import { initialCatalog } from "./catalog-fixture.js";

test("API configuration enables the live site and local development only", () => {
  const source = readFileSync(new URL("../../api-config.js", import.meta.url), "utf8");
  for (const [origin, expected] of [
    ["https://lunchluxe.com", "https://lunchluxe.com"],
    ["https://www.lunchluxe.com", "https://www.lunchluxe.com"],
    ["http://localhost:8000", "http://localhost:3000"],
    ["https://preview.example.com", ""],
  ]) {
    const context = { window: {}, location: { origin } };
    vm.runInNewContext(source, context);
    assert.equal(context.window.LUNCHLUXE_API_URL, expected);
  }
});

test("server can be loaded by CommonJS hosts without top-level await", { skip: !process.features.require_module }, () => {
  const server = fileURLToPath(new URL("../server.js", import.meta.url));
  const result = spawnSync(process.execPath, ["-e", "require(process.argv[1])", server], {
    env: { ...process.env, DATABASE_URL: "", ADMIN_USERNAME: "", ADMIN_PASSWORD_HASH: "", PUBLIC_ORIGIN: "" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DATABASE_URL, ADMIN_USERNAME, ADMIN_PASSWORD_HASH and PUBLIC_ORIGIN are required/);
});

test("existing catalog is valid and rejects inconsistent prices and duplicate add-ons", async () => {
  const catalog = await initialCatalog();
  assert.equal(validateCatalog(catalog), catalog);
  const invalidPrice = structuredClone(catalog);
  invalidPrice.plans.regular.price += 1;
  assert.throws(() => validateCatalog(invalidPrice), /monthly price/);
  const duplicate = structuredClone(catalog);
  duplicate.addons.push(duplicate.addons[0]);
  assert.throws(() => validateCatalog(duplicate), /unique/);
  const invalidDay = structuredClone(catalog);
  invalidDay.weeklyMenu.pop();
  assert.throws(() => validateCatalog(invalidDay), /seven days/);
});

test("date validation rejects impossible dates", () => {
  assert.equal(date("2028-02-29", "Date"), "2028-02-29");
  assert.throws(() => date("2027-02-29", "Date"), InputError);
});

test("review photos reject invalid or oversized uploads", () => {
  const image = Buffer.from([0xff, 0xd8, 0xff, 0, 0xff, 0xd9]);
  assert.deepEqual(reviewPhoto(image.toString("base64")), image);
  assert.equal(reviewPhoto(null), null);
  assert.throws(() => reviewPhoto("bm90IGEganBlZw=="), InputError);
  assert.throws(() => reviewPhoto(Buffer.alloc(150001).toString("base64")), InputError);
});

test("review API accepts two photos and removes the meal photo independently", async () => {
  let review;
  const pool = {
    async query(sql, params) {
      if (sql.startsWith("SELECT 1 FROM luxe_admin_sessions")) return { rowCount: 1 };
      if (sql.startsWith("INSERT INTO luxe_reviews")) {
        review = { id: "1", name: params[0], rating: params[1], comment: params[2], photo: params[3], meal_photo: params[4] };
        return { rowCount: 1, rows: [{ id: review.id }] };
      }
      if (sql.startsWith("UPDATE luxe_reviews")) {
        if (params[3]) review.photo = params[4];
        if (params[5]) review.meal_photo = params[6];
        return { rowCount: 1, rows: [{ id: review.id }] };
      }
      if (sql.startsWith("SELECT meal_photo FROM luxe_reviews")) {
        return review?.meal_photo ? { rowCount: 1, rows: [{ meal_photo: review.meal_photo }] } : { rowCount: 0, rows: [] };
      }
      if (sql.startsWith("SELECT id, name, rating, comment")) {
        return { rows: review ? [{ id: review.id, name: review.name, rating: review.rating, comment: review.comment, has_photo: !!review.photo, has_meal_photo: !!review.meal_photo }] : [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  const app = createApp(pool, { publicOrigin: "http://localhost" });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${"a".repeat(43)}` };
  const photo = Buffer.alloc(150000);
  photo.set([0xff, 0xd8, 0xff], 0);
  photo.set([0xff, 0xd9], photo.length - 2);
  const data = { name: "Sample", rating: 5, comment: "Sample review", photo: photo.toString("base64"), mealPhoto: photo.toString("base64") };
  try {
    const created = await fetch(`${base}/api/admin/reviews`, { method: "POST", headers, body: JSON.stringify(data) });
    assert.equal(created.status, 201);
    const list = await (await fetch(`${base}/api/reviews`)).json();
    assert.equal(list.items[0].has_photo, true);
    assert.equal(list.items[0].has_meal_photo, true);
    const image = await fetch(`${base}/api/reviews/1/meal-photo`);
    assert.equal(image.headers.get("content-type"), "image/jpeg");
    assert.equal(image.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), photo);
    const updated = await fetch(`${base}/api/admin/reviews/1`, { method: "PUT", headers, body: JSON.stringify({ name: "Sample", rating: 5, comment: "Sample review", mealPhoto: null }) });
    assert.equal(updated.status, 200);
    assert.deepEqual(review.photo, photo);
    assert.equal((await fetch(`${base}/api/reviews/1/meal-photo`)).status, 404);
    const invalid = await fetch(`${base}/api/admin/reviews`, { method: "POST", headers, body: JSON.stringify({ ...data, mealPhoto: "not-an-image" }) });
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("admin passwords use salted scrypt", async () => {
  const salt = randomBytes(16).toString("hex");
  const hash = `scrypt$${salt}$${scryptSync("long secure password", salt, 64).toString("hex")}`;
  assert.equal(await verifyPassword("long secure password", hash), true);
  assert.equal(await verifyPassword("wrong", hash), false);
  assert.equal(await verifyPassword("anything", "invalid"), false);
});
