import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_BUDGET } from "../../src/operator/execute.js";
import { Workbench } from "../../src/workbench/workbench.js";
import { observe } from "../../src/operator/zones.js";
import { layout, page, ref, sampleSet } from "../scenarios.js";
function directory(t) {
    const dir = mkdtempSync(join(tmpdir(), "mark-station-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
function split(l) {
    return {
        layout: ref(l),
        zones: [
            { id: "north", rect: { x0: 0, y0: 0, x1: l.width, y1: 4 } },
            { id: "south", rect: { x0: 0, y0: 4, x1: l.width, y1: l.height } },
        ],
    };
}
function assembleSetup(w, l, planId = "desk-plan") {
    w.registerLayout(l);
    w.registerPlan({ id: planId, layout: ref(l), zones: split(l).zones });
    return w.startAssembly({
        id: "page-a",
        plan: planId,
        mode: "preview",
        page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 },
    }).data;
}
function submit(w, zone, revision, p, l, planId = "desk-plan", id = `obs-${zone}-${revision}`, assembly = "page-a") {
    const plan = w.plan(planId).plan;
    const segments = observe(l, p, plan, zone);
    return w.submitObservation({ id, assembly, zone, revision, segments });
}
test("分区观测合并后与集中提交同一热图判读等价，并保留可查的承诺", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    assembleSetup(w, l);
    const p = page(l, "p", { marks: ["A", "D"] });
    const north = observe(l, p, w.plan("desk-plan").plan, "north");
    const south = observe(l, p, w.plan("desk-plan").plan, "south");
    assert.equal(w.submitObservation({ id: "n", assembly: "page-a", zone: "north", revision: 1, segments: north }).data.duplicate, false);
    const partial = w.assembly("page-a");
    assert.equal(partial.committed, 0);
    assert.ok(partial.missing.some(entry => entry.zone === "south"));
    const done = w.submitObservation({ id: "s", assembly: "page-a", zone: "south", revision: 1, segments: south });
    assert.deepEqual(done.data.invalidated, []);
    const view = w.assembly("page-a");
    assert.equal(view.committed, 2);
    assert.deepEqual(view.questions.map(question => question.state), ["committed", "committed"]);
    assert.deepEqual(view.questions[0].result.marks, ["A"]);
    assert.deepEqual(view.questions[1].result.marks, ["D"]);
    assert.deepEqual(view.questions[0].revisions, { north: 1, south: 1 });
    // 等价重送沿用原观测标识：不重复扣除工作量。
    const work = view.work;
    const replay = w.submitObservation({ id: "s", assembly: "page-a", zone: "south", revision: 1, segments: south });
    assert.equal(replay.replay, true);
    assert.equal(w.assembly("page-a").work, work);
});
test("未承诺证据允许更正，并明确列出会失去已有取证的未办题", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    assembleSetup(w, l);
    const clean = page(l, "p");
    submit(w, "north", 1, clean, l);
    // q1 与 q2 都只有北区，仍缺南区。
    const before = w.assembly("page-a");
    assert.equal(before.committed, 0);
    const marked = page(l, "p", { marks: ["A"] });
    const corrected = submit(w, "north", 2, marked, l);
    assert.equal(corrected.replay, false);
    assert.ok(corrected.data.invalidated.includes("q1"));
    assert.equal(corrected.data.record.revision, 2);
    const missing = w.assembly("page-a").missing;
    assert.equal(new Set(missing.map(entry => entry.zone)).size, 1);
    assert.equal(missing[0].zone, "south");
    assert.ok(missing.length >= 4);
});
test("缺件报告说明缺哪一分区的哪一窗，已办题目标出承诺修订", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    // 每个分区各覆盖 q1 与 q2 的一半，使 q1 先办结、q2 仍等待。
    w.registerLayout(l);
    w.registerPlan({
        id: "cols",
        layout: ref(l),
        zones: [
            { id: "left", rect: { x0: 0, y0: 0, x1: 8, y1: l.height } },
            { id: "right", rect: { x0: 8, y0: 0, x1: l.width, y1: l.height } },
        ],
    });
    w.startAssembly({ id: "page-a", plan: "cols", mode: "preview", page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 } });
    const p = page(l, "p", { marks: ["A", "C"] });
    const plan = w.plan("cols").plan;
    w.submitObservation({ id: "l", assembly: "page-a", zone: "left", revision: 1, segments: observe(l, p, plan, "left") });
    // 右侧补上 q1 所需的 B 背景环，但 q2 的 D 窗仍在右侧之外。
    const rightOnlyQ1 = observe(l, p, plan, "right").filter(segment => segment.question === "q1");
    w.submitObservation({ id: "r", assembly: "page-a", zone: "right", revision: 1, segments: rightOnlyQ1 });
    const view = w.assembly("page-a");
    assert.equal(view.questions[0].state, "committed");
    assert.equal(view.questions[1].state, "pending");
    assert.equal(view.questions[0].revisions && view.questions[0].revisions.left, 1);
    assert.ok(view.missing.every(entry => entry.question === "q2" && entry.zone === "right"));
    assert.ok(view.missing.some(entry => entry.choice === "D" && entry.part === "core"));
});
test("已承诺分区不得被后续修订覆盖，重新采集须作为新观测并保留原结论", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    assembleSetup(w, l);
    const p = page(l, "p", { marks: ["A"] });
    submit(w, "north", 1, p, l);
    submit(w, "south", 1, p, l);
    const committed = w.assembly("page-a");
    assert.equal(committed.committed, 2);
    const wrong = page(l, "p");
    assert.throws(() => submit(w, "north", 2, wrong, l), /沿用该修订/);
    assert.deepEqual(w.assembly("page-a").questions[0].result.marks, ["A"]);
    assert.equal(w.assembly("page-a").zones.find(zone => zone.zone === "north").pinned, 1);
});
test("按窗口分段送达；同一次观测承诺后，收下的修订对所有题都不得再改", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    w.registerLayout(l);
    w.registerPlan({ id: "one", layout: ref(l), zones: [{ id: "all", rect: { x0: 0, y0: 0, x1: l.width, y1: l.height } }] });
    w.startAssembly({ id: "page-a", plan: "one", mode: "preview", page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 } });
    const p = page(l, "p", { marks: ["A", "C"] });
    const plan = w.plan("one").plan;
    const all = observe(l, p, plan, "all");
    w.submitObservation({ id: "o1", assembly: "page-a", zone: "all", revision: 1, segments: all.filter(segment => segment.question === "q1") });
    const view = w.assembly("page-a");
    assert.equal(view.questions[0].state, "committed");
    assert.equal(view.questions[1].state, "pending");
    // 同一修订补齐 q2，q2 也以修订 1 承诺。
    const second = w.submitObservation({ id: "o2", assembly: "page-a", zone: "all", revision: 1, segments: all.filter(segment => segment.question === "q2") });
    assert.deepEqual(second.data.invalidated, []);
    const final = w.assembly("page-a");
    assert.equal(final.committed, 2);
    assert.equal(final.questions[0].revisions.all, 1);
    // 已承诺后再送同一修订的重叠窗口改写会被拒绝。
    assert.throws(() => w.submitObservation({
        id: "o3", assembly: "page-a", zone: "all", revision: 1,
        segments: all.filter(segment => segment.question === "q2"),
    }), /已由观测 o2 提供/);
});
test("整题承诺后，同页其它待办题也不能把该分区换成新修订", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    w.registerLayout(l);
    // 西区覆盖 A/C 核心与左侧背景环；东区补齐 B/D 的核心与背景环。
    w.registerPlan({
        id: "cols",
        layout: ref(l),
        zones: [
            { id: "west", rect: { x0: 0, y0: 0, x1: 8, y1: l.height } },
            { id: "east", rect: { x0: 8, y0: 0, x1: l.width, y1: l.height } },
        ],
    });
    w.startAssembly({ id: "page-a", plan: "cols", mode: "preview", page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 } });
    const plan = w.plan("cols").plan;
    const p = page(l, "p", { marks: ["A", "C"] });
    const west = observe(l, p, plan, "west");
    const east = observe(l, p, plan, "east");
    // 先只送 q1 的两侧，让 q1 承诺在修订 1。
    w.submitObservation({ id: "w-q1", assembly: "page-a", zone: "west", revision: 1, segments: west.filter(s => s.question === "q1") });
    w.submitObservation({ id: "e-q1", assembly: "page-a", zone: "east", revision: 1, segments: east.filter(s => s.question === "q1") });
    assert.equal(w.assembly("page-a").questions[0].state, "committed");
    // q2 仍待办；此时任何分区改版都会破坏同页已承诺题目的窗口。
    assert.throws(() => w.submitObservation({
        id: "w-q2", assembly: "page-a", zone: "west", revision: 2, segments: west.filter(s => s.question === "q2"),
    }), /沿用该修订/);
    // 同一修订补齐 q2 则合法，q2 也以修订 1 承诺。
    w.submitObservation({ id: "w-q2", assembly: "page-a", zone: "west", revision: 1, segments: west.filter(s => s.question === "q2") });
    w.submitObservation({ id: "e-q2", assembly: "page-a", zone: "east", revision: 1, segments: east.filter(s => s.question === "q2") });
    const view = w.assembly("page-a");
    assert.equal(view.committed, 2);
    assert.deepEqual(view.questions[1].result.marks, ["C"]);
});
test("在线会合锁定发布代，换版后旧会合仍按当时修订查回", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = layout();
    w.registerLayout(l);
    w.registerSuite(sampleSet(l, "live-suite"));
    const proof = w.verify({ suite: "live-suite", kernel: "auto" }).data;
    w.publish({ layout: ref(l), generation: 0, certificate: proof.certificate });
    w.registerPlan({ id: "live-plan", layout: ref(l), zones: split(l).zones });
    const started = w.startAssembly({
        id: "live-a", plan: "live-plan", mode: "live", generation: 1,
        page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 },
    });
    assert.equal(started.data.generation, 1);
    assert.equal(started.data.certificate, proof.certificate);
    assert.equal(w.startAssembly({
        id: "live-a", plan: "live-plan", mode: "live", generation: 1,
        page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 },
    }).replay, true);
    const p = page(l, "p", { marks: ["B"] });
    submit(w, "north", 1, p, l, "live-plan", "live-n", "live-a");
    submit(w, "south", 1, p, l, "live-plan", "live-s", "live-a");
    assert.equal(w.assembly("live-a").committed, 2);
    const restarted = new Workbench(dir);
    const view = restarted.assembly("live-a");
    assert.equal(view.generation, 1);
    assert.deepEqual(view.questions[0].result.marks, ["B"]);
    assert.deepEqual(view.questions[1].result.kind, "blank");
});
test("校验员可把分区合回整页并看到跨缝窗口、缺件与更正交错", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    assembleSetup(w, l);
    const p = page(l, "p", { marks: ["A", "B"] });
    submit(w, "north", 1, p, l);
    const partial = w.compare({ assembly: "page-a", page: p });
    assert.equal(partial.matches, false);
    assert.ok(partial.missing.length > 0);
    assert.ok(partial.seams.some(seam => seam.question === "q1" && seam.zones.length === 2));
    submit(w, "south", 1, p, l);
    const full = w.compare({ assembly: "page-a", page: p });
    assert.equal(full.matches, true);
    assert.ok(full.questions.every(question => question.matches));
});
test("审计可用工位保管的像素复算当时统计，重启后承诺与缺件仍可查", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = layout();
    assembleSetup(w, l);
    const p = page(l, "p", { marks: ["A"] });
    const plan = w.plan("desk-plan").plan;
    const north = observe(l, p, plan, "north");
    w.submitObservation({ id: "n", assembly: "page-a", zone: "north", revision: 1, segments: north });
    const audit = w.recompute({ assembly: "page-a", observation: "n", page: p });
    assert.equal(audit.matches, true);
    assert.deepEqual(audit.segments, north);
    const other = page(l, "p");
    assert.equal(w.recompute({ assembly: "page-a", observation: "n", page: other }).matches, false);
    const restarted = new Workbench(dir);
    const view = restarted.assembly("page-a");
    assert.equal(view.committed, 0);
    assert.equal(view.zones.find(zone => zone.zone === "north").current, 1);
    assert.ok(view.missing.some(entry => entry.zone === "south"));
});
test("观测须引用计划内分区，分段面积与总和受独立校验", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    assembleSetup(w, l);
    const p = page(l, "p");
    const plan = w.plan("desk-plan").plan;
    const north = observe(l, p, plan, "north");
    const a = north.filter(segment => segment.choice === "A");
    assert.throws(() => w.submitObservation({ id: "x", assembly: "page-a", zone: "south", revision: 1, segments: north }), /自身分区/);
    assert.throws(() => w.submitObservation({ id: "y", assembly: "page-a", zone: "outer", revision: 1, segments: [] }), /不在该页面/);
    const forged = structuredClone(a);
    forged[0].ringValid = 99;
    assert.throws(() => w.submitObservation({ id: "z", assembly: "page-a", zone: "north", revision: 1, segments: forged }), /超过分区内/);
    const badSum = structuredClone(a);
    badSum[0].coreSum = badSum[0].coreValid * 1_000_000_000 + 1;
    assert.throws(() => w.submitObservation({ id: "w", assembly: "page-a", zone: "north", revision: 1, segments: badSum }), /coreSum/);
    const overRing = structuredClone(a);
    overRing[0].ringSum = overRing[0].ringValid * 1_000_000_000 + 500;
    assert.throws(() => w.submitObservation({ id: "v", assembly: "page-a", zone: "north", revision: 1, segments: overRing }), /ringSum/);
    const zeroCount = structuredClone(a);
    zeroCount[0].coreValid = 0;
    assert.throws(() => w.submitObservation({ id: "u", assembly: "page-a", zone: "north", revision: 1, segments: zeroCount }), /coreSum/);
    // 合法分段进入后，同一修订的同一窗口片段不得由第二份观测重复提供。
    w.submitObservation({ id: "ok", assembly: "page-a", zone: "north", revision: 1, segments: a });
    assert.throws(() => w.submitObservation({ id: "dup", assembly: "page-a", zone: "north", revision: 1, segments: a }), /已由观测 ok/);
});
test("页面会合只接受匹配计划与版式的原始尺寸，发布代可锁定", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    w.registerLayout(l);
    w.registerPlan({ id: "p1", layout: ref(l), zones: split(l).zones });
    assert.throws(() => w.startAssembly({
        id: "bad", plan: "p1", mode: "preview", page: { id: "p", width: l.width, height: l.height, dx: 4, dy: 0 },
    }), /偏移量/);
    w.startAssembly({ id: "ok", plan: "p1", mode: "preview", page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 } });
    // 页面标识属于会合身份；同一标识不得改挂另一页。
    assert.throws(() => w.startAssembly({
        id: "ok", plan: "p1", mode: "preview", page: { id: "p2", width: l.width, height: l.height, dx: 0, dy: 0 },
    }), /其他计划或页面/);
    assert.throws(() => w.startAssembly({
        id: "live", plan: "p1", mode: "live", page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 },
    }), /没有已发布修订/);
    // 工位只拿到自己分区的窗口范围，不需要完整热图。
    const frame = w.stationFrame({ layout: ref(l), plan: "p1", page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 } });
    assert.equal(frame.zones.length, 2);
    assert.ok(frame.zones.every(zone => zone.windows.length > 0 && zone.windows.every(item => item.coreArea + item.ringArea > 0)));
    assert.ok(frame.zones.every(zone => "work" in zone && "rect" in zone));
});
test("分区计划拒绝跨版式修订与相交归属", t => {
    const w = new Workbench(directory(t));
    const l = layout();
    w.registerLayout(l);
    assert.throws(() => w.registerPlan({
        id: "bad",
        layout: ref(l),
        zones: [
            { id: "a", rect: { x0: 0, y0: 0, x1: 9, y1: l.height } },
            { id: "b", rect: { x0: 8, y0: 0, x1: l.width, y1: l.height } },
        ],
    }), /相交/);
    assert.throws(() => w.registerPlan({
        id: "wrong-rev", layout: { id: l.id, revision: 2 }, zones: split(l).zones,
    }), /未登记/);
});
test("工作量预算按页累计，等价重送不重复计入", t => {
    const dir = directory(t);
    const tiny = new Workbench(dir, { ...DEFAULT_BUDGET, visits: 20 });
    const l = layout();
    tiny.registerLayout(l);
    tiny.registerPlan({ id: "desk-plan", layout: ref(l), zones: split(l).zones });
    tiny.startAssembly({
        id: "page-a", plan: "desk-plan", mode: "preview", page: { id: "p", width: l.width, height: l.height, dx: 0, dy: 0 },
    });
    const p = page(l, "p");
    const north = observe(l, p, tiny.plan("desk-plan").plan, "north");
    // 单个 A 窗片段 4+8+8=20 恰好用完预算，第二个片段即超限。
    assert.equal(tiny.submitObservation({
        id: "n-a", assembly: "page-a", zone: "north", revision: 1,
        segments: north.filter(segment => segment.choice === "A"),
    }).data.duplicate, false);
    assert.throws(() => tiny.submitObservation({
        id: "n-b", assembly: "page-a", zone: "north", revision: 1,
        segments: north.filter(segment => segment.choice === "B"),
    }), /预算/);
    const restarted = new Workbench(dir, DEFAULT_BUDGET);
    assert.equal(restarted.startAssembly({
        id: "page-a", plan: "desk-plan", mode: "preview", page: { id: "p", width: 16, height: 12, dx: 0, dy: 0 },
    }).replay, true);
});
