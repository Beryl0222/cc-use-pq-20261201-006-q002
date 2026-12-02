import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { layout, page, ref, request } from "../scenarios.js";
import { launch } from "../service.js";

function split(l: ReturnType<typeof layout>) {
  return [
    { id: "north", rect: { x0: 0, y0: 0, x1: l.width, y1: 4 } },
    { id: "south", rect: { x0: 0, y0: 4, x1: l.width, y1: l.height } },
  ];
}

test("工位按计划领取窗口、交证、合并并在重启后查回", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mark-station-http-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  let server = await launch(dir);
  t.after(() => server.close());
  let origin = server.origin;
  const l = layout();
  assert.equal((await request(origin, "/layouts", l)).status, 201);
  const plan = { id: "desk-plan", layout: ref(l), zones: split(l) };
  assert.equal((await request(origin, "/plans", plan)).status, 201);
  assert.equal((await request(origin, "/plans", plan)).status, 200);

  const frame = { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 };
  const started = await request(origin, "/assemblies", { id: "page-a", plan: "desk-plan", mode: "preview", page: frame });
  assert.equal(started.status, 201);
  assert.equal(started.value.data.committed, 0);
  assert.equal(started.value.data.pending, 2);

  const dispatch = await request(origin, "/stations", { layout: ref(l), plan: "desk-plan", page: frame });
  assert.equal(dispatch.status, 200);
  const north = dispatch.value.zones.find((zone: { zone: string }) => zone.zone === "north");
  assert.ok(north.windows.some((item: { question: string; choice: string }) => item.question === "q1" && item.choice === "A"));

  const p = page(l, "p", { marks: ["A", "D"] });
  const observed = await request(origin, "/observes", { layout: ref(l), plan: "desk-plan", zone: "north", page: p });
  assert.equal(observed.status, 200);
  assert.ok(observed.value.segments.every((segment: { zone: string }) => segment.zone === "north"));
  const northObs = await request(origin, "/observations", {
    id: "n1", assembly: "page-a", zone: "north", revision: 1, segments: observed.value.segments,
  });
  assert.equal(northObs.status, 201);
  assert.deepEqual(northObs.value.data.invalidated, []);
  const waiting = await request(origin, "/assemblies/page-a");
  assert.equal(waiting.value.pending, 2);
  assert.ok(waiting.value.missing.some((entry: { zone: string }) => entry.zone === "south"));

  const south = await request(origin, "/observes", { layout: ref(l), plan: "desk-plan", zone: "south", page: p });
  const southObs = await request(origin, "/observations", {
    id: "s1", assembly: "page-a", zone: "south", revision: 1, segments: south.value.segments,
  });
  assert.equal(southObs.status, 201);
  const merged = await request(origin, "/assemblies/page-a");
  assert.equal(merged.value.committed, 2);
  assert.deepEqual(merged.value.questions.map((question: { result: { marks: string[] } }) => question.result.marks),
    [["A"], ["D"]]);

  const compared = await request(origin, "/compares", { assembly: "page-a", page: p });
  assert.equal(compared.value.matches, true);

  await server.close();
  server = await launch(dir);
  origin = server.origin;
  const restored = await request(origin, "/assemblies/page-a");
  assert.equal(restored.value.committed, 2);
  const audit = await request(origin, "/recomputes", { assembly: "page-a", observation: "n1", page: p });
  assert.equal(audit.value.matches, true);
  assert.equal((await request(origin, "/plans/desk-plan")).status, 200);
  assert.equal((await request(origin, "/assemblies/missing")).status, 404);
});
