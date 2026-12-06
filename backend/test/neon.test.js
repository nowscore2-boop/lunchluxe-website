import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import ExcelJS from "exceljs";
import { createApp } from "../app.js";
import { initialCatalog } from "./catalog-fixture.js";

test("review photos work with migrated temporary tables", { skip: !process.env.LUXE_TEST_DATABASE_URL }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.LUXE_TEST_DATABASE_URL });
  const client = await pool.connect();
  let server;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE TEMP TABLE luxe_reviews (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name text NOT NULL, rating smallint NOT NULL, comment text NOT NULL,
      photo bytea, created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    ) ON COMMIT DROP`);
    await client.query("INSERT INTO luxe_reviews (name,rating,comment) VALUES ('Existing review',5,'Keep this')");
    const schema = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
    const migration = schema.match(/ALTER TABLE luxe_reviews ADD COLUMN IF NOT EXISTS meal_photo bytea;/);
    assert.ok(migration);
    await client.query(migration[0]);
    await client.query(migration[0]);
    assert.equal((await client.query("SELECT name FROM luxe_reviews")).rows[0].name, "Existing review");
    await client.query("DELETE FROM luxe_reviews");
    await client.query("CREATE TEMP TABLE luxe_admin_sessions (token_hash text, expires_at timestamptz) ON COMMIT DROP");
    const token = "a".repeat(43);
    await client.query("INSERT INTO luxe_admin_sessions VALUES ($1, now() + interval '1 hour')", [createHash("sha256").update(token).digest("hex")]);
    const app = createApp(client, { publicOrigin: "http://localhost" });
    server = await new Promise((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
    const profile = Buffer.from([0xff, 0xd8, 0xff, 0, 0xff, 0xd9]);
    const meal = Buffer.from([0xff, 0xd8, 0xff, 1, 0xff, 0xd9]);
    const data = { name: "Sample", rating: 5, comment: "Sample review", photo: profile.toString("base64"), mealPhoto: meal.toString("base64") };
    const created = await fetch(`${base}/api/admin/reviews`, { method: "POST", headers, body: JSON.stringify(data) });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    const reviews = await (await fetch(`${base}/api/reviews`)).json();
    assert.equal(reviews.items[0].has_photo, true);
    assert.equal(reviews.items[0].has_meal_photo, true);
    const image = await fetch(`${base}/api/reviews/${id}/meal-photo`);
    assert.equal(image.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), meal);
    const updated = await fetch(`${base}/api/admin/reviews/${id}`, {
      method: "PUT", headers, body: JSON.stringify({ name: "Sample", rating: 5, comment: "Sample review", mealPhoto: null }),
    });
    assert.equal(updated.status, 200);
    const photos = await client.query("SELECT photo, meal_photo FROM luxe_reviews WHERE id=$1", [id]);
    assert.deepEqual(photos.rows[0].photo, profile);
    assert.equal(photos.rows[0].meal_photo, null);
    assert.equal((await fetch(`${base}/api/reviews/${id}/meal-photo`)).status, 404);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});

test("API isolates private records and saves catalog, orders, finance and employee records", { skip: !process.env.LUXE_TEST_DATABASE_URL }, async () => {
  const pool = new pg.Pool({ connectionString: process.env.LUXE_TEST_DATABASE_URL });
  const client = await pool.connect();
  const schema = `luxe_test_${randomBytes(8).toString("hex")}`;
  let server;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query(`CREATE TABLE luxe_reviews (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name text NOT NULL,
      rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment text NOT NULL,
      photo bytea,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await client.query("INSERT INTO luxe_reviews (name,rating,comment) VALUES ('Existing review',5,'Keep this')");
    await client.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    await client.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    assert.equal((await client.query("SELECT name FROM luxe_reviews")).rows[0].name, "Existing review");
    await client.query("DELETE FROM luxe_reviews");
    await client.query("INSERT INTO luxe_catalog (id, data) VALUES (1, $1)", [JSON.stringify(await initialCatalog())]);
    const salt = randomBytes(16).toString("hex");
    const password = "test password only";
    const hash = `scrypt$${salt}$${scryptSync(password, salt, 64).toString("hex")}`;
    const app = createApp(client, { adminUsername: "test-admin", adminPasswordHash: hash, publicOrigin: "http://localhost" });
    server = await new Promise((resolve) => {
      const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    let token = "";
    async function request(path, method = "GET", data, authenticated = true) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { ...(data ? { "Content-Type": "application/json" } : {}), ...(authenticated && token ? { Authorization: `Bearer ${token}` } : {}) },
        body: data ? JSON.stringify(data) : undefined,
      });
      return { status: response.status, data: response.status === 204 ? null : await response.json() };
    }

    assert.equal((await request("/api/admin/orders")).status, 401);
    assert.equal((await request("/api/admin/login", "POST", { username: "test-admin", password: "wrong" })).status, 401);
    const login = await request("/api/admin/login", "POST", { username: "test-admin", password });
    assert.equal(login.status, 200);
    token = login.data.token;
    assert.equal((await request("/api/admin/reviews", "GET", undefined, false)).status, 401);
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]);
    const mealPhoto = Buffer.from([0xff, 0xd8, 0xff, 0x01, 0xff, 0xd9]);
    const review = await request("/api/admin/reviews", "POST", { name: "Test customer", rating: 5, comment: "A real review", photo: photo.toString("base64"), mealPhoto: mealPhoto.toString("base64") });
    assert.equal(review.status, 201);
    const reviewId = review.data.id;
    const publicReviews = await request("/api/reviews");
    assert.equal(publicReviews.data.items[0].name, "Test customer");
    assert.equal(publicReviews.data.items[0].has_photo, true);
    assert.equal(publicReviews.data.items[0].has_meal_photo, true);
    assert.equal((await request("/api/admin/reviews")).data.items[0].has_meal_photo, true);
    const image = await fetch(`${base}/api/reviews/${reviewId}/photo`);
    assert.equal(image.headers.get("content-type"), "image/jpeg");
    assert.equal(image.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), photo);
    const mealImage = await fetch(`${base}/api/reviews/${reviewId}/meal-photo`);
    assert.equal(mealImage.headers.get("content-type"), "image/jpeg");
    assert.equal(mealImage.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.deepEqual(Buffer.from(await mealImage.arrayBuffer()), mealPhoto);
    assert.equal((await request(`/api/admin/reviews/${reviewId}`, "PUT", { name: "Updated", rating: 4, comment: "Updated review" })).status, 200);
    assert.equal((await request("/api/reviews")).data.items[0].has_photo, true);
    assert.equal((await request("/api/reviews")).data.items[0].has_meal_photo, true);
    assert.equal((await request(`/api/admin/reviews/${reviewId}`, "PUT", { name: "Updated", rating: 4, comment: "Updated review", photo: null })).status, 200);
    assert.equal((await fetch(`${base}/api/reviews/${reviewId}/photo`)).status, 404);
    assert.equal((await request("/api/reviews")).data.items[0].has_meal_photo, true);
    assert.equal((await request(`/api/admin/reviews/${reviewId}`, "PUT", { name: "Updated", rating: 4, comment: "Updated review", photo: photo.toString("base64"), mealPhoto: null })).status, 200);
    assert.equal((await request("/api/reviews")).data.items[0].has_photo, true);
    assert.equal((await fetch(`${base}/api/reviews/${reviewId}/meal-photo`)).status, 404);
    assert.equal((await request("/api/admin/reviews", "POST", { name: "Invalid", rating: 6, comment: "No" })).status, 400);
    assert.equal((await request("/api/admin/reviews", "POST", { name: "Invalid", rating: 5, comment: "No", photo: "not-an-image" })).status, 400);
    assert.equal((await request("/api/admin/reviews", "POST", { name: "Invalid", rating: 5, comment: "No", mealPhoto: "not-an-image" })).status, 400);
    const largePhoto = Buffer.alloc(150000);
    photo.copy(largePhoto, 0, 0, 3);
    photo.copy(largePhoto, largePhoto.length - 2, photo.length - 2);
    const largeReview = await request("/api/admin/reviews", "POST", { name: "Large photos", rating: 5, comment: "Two photos", photo: largePhoto.toString("base64"), mealPhoto: largePhoto.toString("base64") });
    assert.equal(largeReview.status, 201);
    assert.equal((await request(`/api/admin/reviews/${largeReview.data.id}`, "DELETE")).status, 204);
    await client.query("INSERT INTO luxe_reviews (name,rating,comment) SELECT 'Page test',5,'Review' FROM generate_series(1,6)");
    assert.equal((await request("/api/reviews")).data.hasMore, true);
    assert.equal((await request("/api/reviews?offset=6")).data.items.length, 1);
    assert.equal((await request(`/api/admin/reviews/${reviewId}`, "DELETE")).status, 204);
    assert.equal((await request(`/api/admin/reviews/${reviewId}`, "DELETE")).status, 404);
    await client.query("INSERT INTO luxe_reviews (name,rating,comment) SELECT 'Admin page test',4,'Review' FROM generate_series(1,50)");
    const adminReviews = await request("/api/admin/reviews");
    assert.equal(adminReviews.data.items.length, 50);
    assert.equal(adminReviews.data.hasMore, true);
    assert.equal((await request("/api/admin/reviews?offset=50")).data.items.length, 6);
    const catalog = await request("/api/catalog");
    assert.equal(catalog.status, 200);
    const updated = structuredClone(catalog.data.data);
    updated.plans.regular.meals[0].price = 60;
    updated.plans.regular.price = 6600;
    updated.weeklyMenu[0].breakfast[0] = "Test dish";
    updated.addons[0].price = 30;
    assert.equal((await request("/api/admin/catalog", "PUT", { version: catalog.data.version, data: updated })).status, 200);
    assert.equal((await request("/api/admin/catalog", "PUT", { version: catalog.data.version, data: updated })).status, 409);
    const refreshedCatalog = await request("/api/catalog");
    assert.equal(refreshedCatalog.data.data.weeklyMenu[0].breakfast[0], "Test dish");
    assert.equal(refreshedCatalog.data.data.addons[0].price, 30);

    const order = { customerName: "Test customer", phone: "9999999999", email: "test@example.com", address: "Test address", pin: "751001", startDate: "2030-01-01", plan: "regular", catalogVersion: 1 };
    assert.equal((await request("/api/orders", "POST", order, false)).status, 409);
    order.catalogVersion = 2;
    const created = await request("/api/orders", "POST", order, false);
    assert.equal(created.status, 201);
    const orders = await request("/api/admin/orders");
    assert.equal(orders.data.items[0].amount_paise, 660000);
    assert.equal(orders.data.items[0].status, "pending");
    assert.equal(orders.data.items[0].start_date, "2030-01-01");
    await client.query(
      `INSERT INTO luxe_orders (customer_name, phone, email, address, pin, start_date, plan_key, plan_name, amount_paise)
       SELECT 'Page test', '9999999999', 'test@example.com', 'Test address', '751001', '2030-01-01', 'regular', 'Regular Plan', 630000 FROM generate_series(1, 50)`,
    );
    const firstPage = await request("/api/admin/orders?offset=0");
    const secondPage = await request("/api/admin/orders?offset=50");
    assert.equal(firstPage.data.items.length, 50);
    assert.equal(firstPage.data.hasMore, true);
    assert.equal(secondPage.data.items.length, 1);
    assert.equal(secondPage.data.hasMore, false);
    assert.equal((await request(`/api/admin/orders/${created.data.id}`, "PATCH", { status: "approved" })).status, 200);
    const filtered = await request("/api/admin/orders?status=approved&q=Test%20customer");
    assert.equal(filtered.data.items.length, 1);
    const customers = await request("/api/admin/customers");
    assert.equal(customers.data.items[0].order_count, 51);
    assert.equal((await request("/api/admin/finance", "POST", { entryDate: "2030-01-01", kind: "income", category: "Plan", amountPaise: 660000, description: "", orderId: created.data.id })).status, 201);
    const finance = await request("/api/admin/finance");
    assert.equal(finance.data.totals[0].total_paise, "660000");
    assert.equal(finance.data.entries[0].entry_date, "2030-01-01");
    const employee = await request("/api/admin/employees", "POST", { name: "Test employee", role: "Cook", phone: "", monthlySalaryPaise: 1000000, status: "active" });
    assert.equal(employee.status, 201);
    assert.equal((await request("/api/admin/employee-records", "POST", { employeeId: employee.data.id, recordDate: "2030-01-01", kind: "salary_payment", details: "January", amountPaise: 1000000 })).status, 201);
    const records = await request("/api/admin/employee-records");
    assert.equal(records.data.items[0].employee_name, "Test employee");
    assert.equal(records.data.items[0].record_date, "2030-01-01");
    const supplier = await request("/api/admin/suppliers", "POST", { name: "Test supplier", phone: "", email: "", notes: "" });
    assert.equal(supplier.status, 201);
    assert.equal((await request("/api/admin/inventory/RICE", "PUT", { name: "Rice", unit: "kg", quantity: "10.5", reorderLevel: "12", supplierId: supplier.data.id })).status, 200);
    assert.equal((await request("/api/admin/overview")).data.low_stock, 1);
    const exported = await fetch(`${base}/api/admin/inventory.xlsx`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(exported.status, 200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await exported.arrayBuffer());
    const sheet = workbook.getWorksheet("Inventory");
    assert.equal(sheet.getCell("A2").value, "RICE");
    sheet.getCell("D2").value = 15;
    sheet.addRow(["DAL", "Dal", "kg", 8, 3, ""]);
    const imported = await fetch(`${base}/api/admin/inventory/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      body: await workbook.xlsx.writeBuffer(),
    });
    assert.equal(imported.status, 200);
    assert.equal((await imported.json()).imported, 2);
    const stock = await request("/api/admin/inventory");
    assert.equal(stock.data.length, 2);
    assert.equal(stock.data.find((item) => item.code === "RICE").quantity, "15.000");
    const invalid = new ExcelJS.Workbook();
    await invalid.xlsx.load(await workbook.xlsx.writeBuffer());
    invalid.getWorksheet("Inventory").getCell("D2").value = -1;
    const rejected = await fetch(`${base}/api/admin/inventory/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      body: await invalid.xlsx.writeBuffer(),
    });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /Row 2/);
    assert.equal((await request("/api/admin/inventory")).data.find((item) => item.code === "RICE").quantity, "15.000");
    assert.equal((await request("/api/admin/logout", "POST")).status, 204);
    assert.equal((await request("/api/admin/employees")).status, 401);
  } finally {
    if (server) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});
