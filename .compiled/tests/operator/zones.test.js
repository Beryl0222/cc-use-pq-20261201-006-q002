import assert from "node:assert/strict";
import test from "node:test";
import { readLayout } from "../../src/operator/layout.js";
import { planPages, runPage } from "../../src/operator/execute.js";
import { assemble, observe, prepare, readZonePlan, readSegments, validateSegments, } from "../../src/operator/zones.js";
import { DEFAULT_BUDGET } from "../../src/operator/execute.js";
import { layout, page, ref } from "../scenarios.js";
function split(l) {
    return {
        layout: { id: l.id, revision: l.revision },
        zones: [
            { id: "north", rect: { x0: 0, y0: 0, x1: l.width, y1: 4 } },
            { id: "south", rect: { x0: 0, y0: 4, x1: l.width, y1: l.height } },
        ],
    };
}
function direct(l, p, kernel = "sparse") {
    return runPage(l, planPages(l, [p], kernel, DEFAULT_BUDGET)[0]);
}
test("分区观测合并后与集中提交逐窗口一致，跨缝核心与背景环互不借像素", () => {
    const l = layout();
    const plan = split(l);
    for (const options of [{}, { marks: ["A", "D"] }, { masks: ["B"] }, { dx: -1, dy: 1 }]) {
        const p = page(l, "p", options);
        const north = observe(l, p, plan, "north");
        const south = observe(l, p, plan, "south");
        const prepared = prepare(l, p, plan);
        validateSegments(prepared, [...north, ...south]);
        const merged = assemble(l, prepared, [...north, ...south]);
        const central = direct(l, p);
        assert.deepEqual(merged.map(question => question.decided), central.questions);
        for (const [index, question] of merged.entries()) {
            assert.equal(question.complete, true);
            assert.equal(question.choices[0].coreSize, central.questions[index].choices[0].coreSize);
        }
    }
    // A 的核心完全在北区，背景环跨到南区；两边分别只报告自己矩形内的有效像素。
    const north = observe(l, page(l, "p", {}), plan, "north");
    const a = north.find(segment => segment.choice === "A");
    assert.equal(a.coreValid, 4);
    assert.equal(a.ringValid, 8);
});
test("只交付部分分区时题目保持未完成，并给出缺哪一分区的哪一窗", () => {
    const l = layout();
    const plan = split(l);
    const p = page(l, "p", { marks: ["A"] });
    const prepared = prepare(l, p, plan);
    const north = observe(l, p, plan, "north");
    const merged = assemble(l, prepared, north);
    assert.equal(merged[0].complete, false);
    assert.equal(merged[0].decided, null);
    assert.ok(merged[0].missing.some(entry => entry.choice === "A" && entry.zones.includes("south")));
    const south = observe(l, p, plan, "south");
    const full = assemble(l, prepared, [...north, ...south]);
    assert.equal(full[0].complete, true);
    assert.deepEqual(full[0].decided.marks, ["A"]);
});
test("工位确认全区无观测与尚未交付可以区分", () => {
    const l = layout();
    const plan = {
        layout: ref(l),
        zones: [
            { id: "east", rect: { x0: 12, y0: 0, x1: l.width, y1: l.height } },
            { id: "west", rect: { x0: 0, y0: 0, x1: 12, y1: l.height } },
        ],
    };
    const blank = page(l, "blank");
    // 东区只覆盖 B、D 背景环的外沿，工位确认这些像素缺测，本区没有有效像素。
    for (const y of [1, 2, 3, 4, 7, 8, 9, 10]) {
        blank.logits[y * blank.width + 12] = null;
    }
    const east = observe(l, blank, plan, "east");
    assert.ok(east.length > 0);
    assert.ok(east.every(segment => segment.coreValid === 0 && segment.ringValid === 0));
    const prepared = prepare(l, blank, plan);
    const partial = assemble(l, prepared, east);
    assert.equal(partial[0].complete, false);
    assert.ok(partial[0].missing.some(entry => entry.zones.includes("west")));
    const west = observe(l, blank, plan, "west");
    const both = assemble(l, prepared, [...east, ...west]);
    assert.equal(both[0].complete, true);
    assert.deepEqual(both[0].missing, []);
    // 东区的缺测让 B 的背景环覆盖不足，但那是已交付证据的判读，而不是缺件。
    assert.equal(both[0].decided.kind, "review");
});
test("分区计划拒绝重叠归属、越界窗口与超面积分段", () => {
    const l = layout();
    const overlapping = {
        layout: ref(l),
        zones: [
            { id: "a", rect: { x0: 0, y0: 0, x1: 8, y1: 12 } },
            { id: "b", rect: { x0: 7, y0: 0, x1: 16, y1: 12 } },
        ],
    };
    assert.throws(() => readZonePlan(overlapping, l), /相交/);
    const plan = split(l);
    const p = page(l, "p");
    const prepared = prepare(l, p, plan);
    const north = observe(l, p, plan, "north");
    const forged = structuredClone(north);
    forged[0].coreValid += 1;
    assert.throws(() => validateSegments(prepared, forged), /超过分区内/);
    const stray = { ...north[0], choice: "Z" };
    assert.throws(() => validateSegments(prepared, [stray]), /不存在/);
    const misZoned = readSegments([{ ...north[0], zone: "south" }]);
    assert.throws(() => validateSegments(prepared, misZoned), /超过分区内/);
});
test("三种集中路径与分区合并结果一致，围栏像素只计入一个分区", () => {
    const l = readLayout({ ...layout(), revision: 3 });
    const plan = split(l);
    const p = page(l, "p", { marks: ["C"], masks: ["A"] });
    const prepared = prepare(l, p, plan);
    const pieces = [...observe(l, p, plan, "north"), ...observe(l, p, plan, "south")];
    const merged = assemble(l, prepared, pieces);
    for (const kernel of ["integral", "striped"]) {
        assert.deepEqual(direct(l, p, kernel).questions, merged.map(question => question.decided));
    }
});
test("相交窗口的边界矩形按半开语义切分恰好一次", () => {
    const l = layout();
    const plan = split(l);
    const p = page(l, "p");
    const segments = [...observe(l, p, plan, "north"), ...observe(l, p, plan, "south")];
    for (const question of l.questions) {
        for (const choice of question.choices) {
            const own = segments.filter(segment => segment.question === question.id && segment.choice === choice.id);
            const areas = own.map(segment => segment.coreValid);
            const total = areas.reduce((sum, value) => sum + value, 0);
            const coreArea = (choice.core.x1 - choice.core.x0) * (choice.core.y1 - choice.core.y0);
            assert.equal(total, coreArea);
        }
    }
});
function ringArea(core, border) {
    return ((core.x1 - core.x0 + 2 * border) * (core.y1 - core.y0 + 2 * border))
        - ((core.x1 - core.x0) * (core.y1 - core.y0));
}
test("背景环跨缝时不借用邻区核心，环总面积等于参考背景环", () => {
    const l = layout();
    const plan = split(l);
    const p = page(l, "p", { marks: ["A"] });
    const prepared = prepare(l, p, plan);
    const merged = assemble(l, prepared, [...observe(l, p, plan, "north"), ...observe(l, p, plan, "south")]);
    for (const [index, question] of merged.entries()) {
        for (const [position, choice] of question.choices.entries()) {
            const geometry = l.questions[index].choices[position];
            assert.equal(choice.coreSize, (geometry.core.x1 - geometry.core.x0) * (geometry.core.y1 - geometry.core.y0));
            assert.equal(choice.ringSize, ringArea(geometry.core, geometry.border));
        }
    }
    void p;
});
