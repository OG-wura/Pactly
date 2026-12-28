import "./testConfigEnv.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createTestApp } from "./appHelper.js";
import { closeDatabase, openTestDatabase } from "./helpers.js";

const readOpenApi = () => readFileSync(new URL("../../docs/openapi.json", import.meta.url), "utf8");

test("committed specification and generated frontend types are current", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/generateOpenApi.ts", "--check"], {
    cwd: new URL("../", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("every live Hono operation is covered, including files and the error envelope", async () => {
  const { db, ...database } = openTestDatabase();
  try {
    const app = createTestApp(db);
    const openapi = JSON.parse(readOpenApi());
    const missing = app.routes.filter(({ path, method }) => method !== "ALL"
      && !path.includes("*")
      && !openapi.paths[path.replace(/:(\w+)/g, "{$1}")]?.[method.toLowerCase()]);
    assert.deepEqual(missing, []);
    assert.ok(openapi.paths["/bookings/{id}/ics"].get.responses["200"].content["text/calendar"]);
    assert.ok(openapi.paths["/me/provider/bookings/export"].get.responses["200"].content["text/csv"]);
    assert.ok(openapi.paths["/bookings/{id}/release"].post.responses["403"]);
  } finally {
    closeDatabase({ db, ...database });
  }
});
