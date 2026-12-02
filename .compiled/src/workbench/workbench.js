import { ContractError, conflict, digest, id, missing, object, reject } from "../contract.js";
import { DEFAULT_BUDGET, planPages, readKernel, runPage } from "../operator/execute.js";
import { layoutKey, readLayout, readPage, readRef } from "../operator/layout.js";
import { profile } from "../operator/profile.js";
import { activate, getLayout, readActivation, readCertificate, releaseUsable } from "../release/catalog.js";
import { characterize, readSuite } from "../release/suite.js";
import { qualify } from "../release/verify.js";
import { executeBatch, readPages, readRun, runHeader } from "./batch.js";
import { replayRun } from "./replay.js";
import { checkReview, readReview, reviewKey, reviewQueue } from "./review.js";
import { GENESIS, Journal } from "./journal.js";
import { applyCommit, applyObservation, checkAssemblyAlignment, compareView, displacedBy, frozenBy, heldBy, invalidatedBy, newAssembly, planCommit, preparedFor, readAssemblyInput, readObservationInput, readPlanInput, recomputeObservation, readFrame, sameFrame, view, } from "./stations.js";
import { observe, prepare, validateSegments, windowOf, zoneWork } from "../operator/zones.js";
function segmentKey(segment) {
    return `${segment.zone}|${segment.question}|${segment.choice}`;
}
export class Workbench {
    layouts = new Map();
    suites = new Map();
    reports = new Map();
    releases = new Map();
    runs = new Map();
    reviews = new Map();
    plans = new Map();
    assemblies = new Map();
    journal;
    budget;
    index = 0;
    previous = GENESIS;
    constructor(directory, budget = DEFAULT_BUDGET) {
        this.budget = { ...budget };
        this.journal = new Journal(directory);
        this.refresh();
    }
    refresh() {
        const last = this.journal.lastIndex();
        if (last < this.index) {
            this.broken("已加载的记录尾部消失");
        }
        if (this.index < last) {
            // 另一进程的硬链接可能刚可见。应在返回读取或重试结果前确保目录已同步。
            this.journal.ensureDurable();
        }
        while (this.index < last) {
            const entry = this.journal.read(this.index + 1, this.previous);
            if (!entry) {
                this.broken(`记录序列缺少第 ${this.index + 1} 项`);
            }
            this.apply(entry.event);
            this.index = entry.index;
            this.previous = entry.hash;
        }
    }
    broken(message) {
        throw new ContractError("ledger_damaged", message, 503);
    }
    apply(event) {
        switch (event.type) {
            case "layout": {
                const key = layoutKey(event.layout);
                if (this.layouts.has(key)) {
                    this.broken("版式修订重复入账");
                }
                this.layouts.set(key, event.layout);
                return;
            }
            case "suite": {
                const { registered } = event;
                if (this.suites.has(registered.suite.id) || !this.layouts.has(layoutKey(registered.suite.layout))) {
                    this.broken("校验集重复或缺少版式");
                }
                this.suites.set(registered.suite.id, registered);
                return;
            }
            case "qualification": {
                const { report } = event;
                const suite = this.suites.get(report.suite.id);
                if (this.reports.has(report.certificate) || !suite || suite.summary.fingerprint !== report.suite.fingerprint) {
                    this.broken("校验证明重复或校验集引用无效");
                }
                this.reports.set(report.certificate, report);
                return;
            }
            case "release": {
                const { release } = event;
                const history = this.releases.get(release.layout.id) ?? [];
                const report = this.reports.get(release.certificate);
                if (release.generation !== history.length + 1 || !report?.passed
                    || layoutKey(report.layout) !== layoutKey(release.layout)) {
                    this.broken("发布记录缺代或未引用有效证明");
                }
                history.push(release);
                this.releases.set(release.layout.id, history);
                return;
            }
            case "run": {
                const { run } = event;
                if (this.runs.has(run.id) || !this.layouts.has(layoutKey(run.layout))) {
                    this.broken("批次重复或引用缺失版式");
                }
                if (run.generation !== null) {
                    const source = this.releases.get(run.layout.id)?.[run.generation - 1];
                    if (!source || source.certificate !== run.certificate || source.layout.revision !== run.layout.revision) {
                        this.broken("批次引用的发布代与证据不一致");
                    }
                }
                this.runs.set(run.id, run);
                return;
            }
            case "review": {
                const { review } = event;
                const run = this.runs.get(review.run);
                const entries = this.reviews.get(review.run) ?? new Map();
                const key = reviewKey(review);
                if (!run || entries.has(key)) {
                    this.broken("人工确认重复或缺少在线批次");
                }
                checkReview(run, getLayout(this.layouts, run.layout), review);
                entries.set(key, review);
                this.reviews.set(review.run, entries);
                return;
            }
            case "plan": {
                const { record } = event;
                if (this.plans.has(record.id) || !this.layouts.has(layoutKey(record.layout))) {
                    this.broken("分区计划重复或缺少版式");
                }
                this.plans.set(record.id, record);
                return;
            }
            case "assembly": {
                const { seed } = event;
                const plan = this.plans.get(seed.plan);
                if (this.assemblies.has(seed.id)) {
                    this.broken("页面会合重复入账");
                }
                if (!plan || plan.layoutDigest !== seed.layoutDigest
                    || layoutKey(seed.layout) !== layoutKey(plan.layout)) {
                    this.broken("页面会合缺少匹配的分区计划");
                }
                this.assemblies.set(seed.id, newAssembly(seed));
                return;
            }
            case "observation": {
                const { record, commits } = event;
                const assembly = this.assemblies.get(record.assembly);
                if (!assembly || assembly.observations.has(record.id)) {
                    this.broken("观测重复或缺少页面会合");
                }
                applyObservation(assembly, record);
                applyCommit(assembly, commits);
                return;
            }
            case "commit": {
                const { assembly: assemblyId, commits } = event;
                const assembly = this.assemblies.get(assemblyId);
                if (!assembly || commits.some(commit => assembly.committed.has(commit.id))) {
                    this.broken("会合承诺缺少页面会合或重复");
                }
                applyCommit(assembly, commits);
                return;
            }
            default:
                this.broken("无法识别记录类型");
        }
    }
    transact(decide) {
        for (let attempt = 0; attempt < 8; attempt++) {
            this.refresh();
            const { result, event } = decide();
            if (!event) {
                return structuredClone(result);
            }
            const written = this.journal.append(this.index + 1, this.previous, event);
            if (written) {
                this.apply(written.event);
                this.index = written.index;
                this.previous = written.hash;
                return structuredClone(result);
            }
        }
        throw new ContractError("ledger_busy", "记录争用，请用同一输入重试", 503);
    }
    registerLayout(value) {
        const layout = readLayout(value);
        return this.transact(() => {
            const current = this.layouts.get(layoutKey(layout));
            if (current && digest(current) !== digest(layout)) {
                conflict("已登记版式修订内容不同");
            }
            return {
                result: { data: current ?? layout, replay: Boolean(current) },
                event: current ? undefined : { type: "layout", layout },
            };
        });
    }
    layout(idValue, revision) {
        this.refresh();
        return structuredClone(getLayout(this.layouts, readRef({ id: idValue, revision })));
    }
    registerSuite(value) {
        const suite = readSuite(value);
        return this.transact(() => {
            const current = this.suites.get(suite.id);
            const summary = characterize(suite, getLayout(this.layouts, suite.layout));
            if (current && current.summary.fingerprint !== summary.fingerprint) {
                conflict("校验集标识已经指向其他内容");
            }
            return {
                result: { data: current?.summary ?? summary, replay: Boolean(current) },
                event: current ? undefined : { type: "suite", registered: { suite, summary } },
            };
        });
    }
    suite(suiteId) {
        this.refresh();
        const registered = this.suites.get(id(suiteId, "suite"));
        if (!registered) {
            missing("未登记该校验集");
        }
        return structuredClone(registered.summary);
    }
    verify(value) {
        const row = object(value, "qualification", ["suite", "kernel"]);
        const suiteId = id(row.suite, "suite");
        const kernel = readKernel(row.kernel);
        return this.transact(() => {
            const registered = this.suites.get(suiteId);
            if (!registered) {
                missing("未登记该校验集");
            }
            const layout = getLayout(this.layouts, registered.suite.layout);
            const report = qualify(registered.suite, registered.summary, layout, kernel, this.budget);
            const current = this.reports.get(report.certificate);
            return {
                result: { data: current ?? report, replay: Boolean(current) },
                event: current ? undefined : { type: "qualification", report },
            };
        });
    }
    qualification(certificate) {
        this.refresh();
        const value = this.reports.get(readCertificate(certificate));
        if (!value) {
            missing("未登记该校验证明");
        }
        return structuredClone(value);
    }
    publish(value) {
        const input = readActivation(value);
        return this.transact(() => {
            const history = this.releases.get(input.layout.id) ?? [];
            const prior = history[input.generation];
            if (prior && prior.certificate === input.certificate && layoutKey(prior.layout) === layoutKey(input.layout)) {
                return { result: { data: prior, replay: true } };
            }
            getLayout(this.layouts, input.layout);
            const report = this.reports.get(input.certificate);
            const release = activate(history.at(-1), input, report, this.budget);
            return { result: { data: release, replay: false }, event: { type: "release", release } };
        });
    }
    releaseHistory(layoutId, limit, before) {
        this.refresh();
        const entries = this.releases.get(id(layoutId, "layout")) ?? [];
        const end = before === null ? entries.length : Math.min(before - 1, entries.length);
        return structuredClone(entries.slice(Math.max(0, end - limit), end).reverse());
    }
    profile(value) {
        const request = object(value, "profile", ["layout", "pages"]);
        const layout = readRef(request.layout);
        const pages = readPages(request.pages);
        this.refresh();
        return profile(getLayout(this.layouts, layout), pages, this.budget);
    }
    submit(value) {
        const request = readRun(value);
        const fingerprint = digest(request);
        return this.transact(() => {
            const prior = this.runs.get(request.id);
            if (prior) {
                if (prior.inputDigest !== fingerprint) {
                    conflict("批次标识已经绑定其他输入");
                }
                return { result: { data: runHeader(prior), replay: true } };
            }
            let kernel = request.kernel;
            let release = null;
            let layout;
            if (typeof request.target === "string") {
                release = this.releases.get(request.target)?.at(-1) ?? null;
                if (!release) {
                    missing("该版式没有已发布修订");
                }
                if (request.requestedGeneration !== null && request.requestedGeneration !== release.generation) {
                    conflict("在线批次引用的发布代已切换");
                }
                releaseUsable(release, this.budget);
                layout = getLayout(this.layouts, release.layout);
                kernel = release.kernel;
            }
            else {
                layout = getLayout(this.layouts, request.target);
            }
            const run = executeBatch(request, layout, kernel, release, this.budget);
            return { result: { data: runHeader(run), replay: false }, event: { type: "run", run } };
        });
    }
    replay(value) {
        const request = readRun(value);
        this.refresh();
        const run = this.requireRun(request.id);
        return replayRun(run, request, getLayout(this.layouts, run.layout), this.budget);
    }
    submitReview(value) {
        const input = readReview(value);
        return this.transact(() => {
            const run = this.requireRun(input.run);
            const prior = this.reviews.get(run.id)?.get(reviewKey(input));
            if (prior && digest(prior) !== digest(input)) {
                conflict("该题已有人工确认");
            }
            if (!prior) {
                checkReview(run, getLayout(this.layouts, run.layout), input);
            }
            return {
                result: { data: prior ?? input, replay: Boolean(prior) },
                event: prior ? undefined : { type: "review", review: input },
            };
        });
    }
    queue(runId, offset, limit, pendingOnly) {
        this.refresh();
        const run = this.requireRun(runId);
        return structuredClone(reviewQueue(run, this.reviews.get(run.id) ?? new Map(), offset, limit, pendingOnly));
    }
    requireAssembly(assemblyId) {
        const assembly = this.assemblies.get(id(assemblyId, "assembly"));
        if (!assembly) {
            missing("未找到该页面会合");
        }
        return assembly;
    }
    requirePlan(planId) {
        const record = this.plans.get(id(planId, "plan"));
        if (!record) {
            missing("未找到该分区计划");
        }
        return record;
    }
    registerPlan(value) {
        const row = object(value, "plan", ["id", "layout", "layoutDigest", "zones"]);
        const planId = id(row.id, "plan.id");
        return this.transact(() => {
            const ref = readRef(row.layout);
            const layout = getLayout(this.layouts, ref);
            if (row.layoutDigest !== undefined && row.layoutDigest !== digest(layout)) {
                reject("分区计划声明的版式指纹与登记版式不一致");
            }
            const input = readPlanInput({ id: planId, layout: row.layout, zones: row.zones }, layout);
            const record = {
                id: input.id,
                layout: { id: layout.id, revision: layout.revision },
                layoutDigest: digest(layout),
                plan: input.plan,
            };
            const existing = this.plans.get(record.id);
            if (existing) {
                if (digest(existing) !== digest(record)) {
                    conflict("分区计划标识已经绑定其他内容");
                }
                return { result: { data: structuredClone(existing), replay: true } };
            }
            return { result: { data: structuredClone(record), replay: false }, event: { type: "plan", record } };
        });
    }
    plan(planId) {
        this.refresh();
        return structuredClone(this.requirePlan(planId));
    }
    startAssembly(value) {
        const input = readAssemblyInput(value);
        return this.transact(() => {
            const prior = this.assemblies.get(input.id);
            if (prior) {
                if (prior.plan !== input.plan || prior.pageId !== input.page.id || !sameFrame(prior.page, input.page)
                    || prior.mode !== input.mode || prior.generation !== input.generation) {
                    conflict("页面会合标识已经绑定其他计划或页面");
                }
                return { result: { data: this.assemblyView(prior), replay: true } };
            }
            const record = this.requirePlan(input.plan);
            const layout = getLayout(this.layouts, record.layout);
            checkAssemblyAlignment(layout, input.page);
            let generation = null;
            let certificate = null;
            if (input.mode === "live") {
                const release = input.generation === null
                    ? this.releases.get(layout.id)?.at(-1) ?? null
                    : this.releases.get(layout.id)?.[input.generation - 1] ?? null;
                if (!release) {
                    missing("该版式没有已发布修订");
                }
                if (release.layout.revision !== layout.revision) {
                    conflict("页面会合引用的发布代不属于该版式修订");
                }
                releaseUsable(release, this.budget);
                generation = release.generation;
                certificate = release.certificate;
            }
            const seed = {
                id: input.id,
                mode: input.mode,
                plan: record.id,
                planDigest: digest(record.plan),
                layout: { id: layout.id, revision: layout.revision },
                layoutDigest: digest(layout),
                page: {
                    width: input.page.width,
                    height: input.page.height,
                    dx: input.page.dx,
                    dy: input.page.dy,
                },
                pageId: input.page.id,
                generation,
                certificate,
                budget: { ...this.budget },
            };
            return {
                result: { data: structuredClone(view(layout, newAssembly(seed), record.plan)), replay: false },
                event: { type: "assembly", seed },
            };
        });
    }
    assemblyView(assembly) {
        const record = this.requirePlan(assembly.plan);
        return view(getLayout(this.layouts, record.layout), assembly, record.plan);
    }
    assembly(assemblyId) {
        this.refresh();
        return structuredClone(this.assemblyView(this.requireAssembly(assemblyId)));
    }
    submitObservation(value) {
        const input = readObservationInput(value);
        return this.transact(() => {
            const assembly = this.requireAssembly(input.assembly);
            const record = this.requirePlan(assembly.plan);
            const layout = getLayout(this.layouts, assembly.layout);
            const prepared = preparedFor(layout, assembly, record.plan);
            const segments = [...input.segments].sort((a, b) => segmentKey(a) < segmentKey(b) ? -1 : 1);
            const inputDigest = digest({
                assembly: input.assembly,
                zone: input.zone,
                revision: input.revision,
                segments,
            });
            if (!record.plan.zones.some(zone => zone.id === input.zone)) {
                reject("观测的分区不在该页面的分区计划中");
            }
            if (input.segments.some(segment => segment.zone !== input.zone)) {
                reject("观测只能报告其自身分区内的分段");
            }
            validateSegments(prepared, input.segments);
            const prior = assembly.observations.get(input.id);
            if (prior) {
                if (prior.zone !== input.zone || prior.revision !== input.revision || prior.inputDigest !== inputDigest) {
                    conflict("观测标识已经绑定其他取证");
                }
                return {
                    result: {
                        data: { record: structuredClone(prior), invalidated: [], duplicate: true },
                        replay: true,
                    },
                };
            }
            if (input.replaces !== null && input.replaces >= input.revision) {
                reject("替换关系须指向更早的修订");
            }
            const state = assembly.zones.get(input.zone);
            const current = state?.current ?? 0;
            if (input.revision < current) {
                conflict("该分区已有更新的修订，不能补交旧修订");
            }
            const frozen = frozenBy(assembly, input.zone, prepared, input.revision);
            if (frozen.length) {
                conflict(`分区 ${input.zone} 已按修订 ${frozen[0].revision} 参与题目 ${frozen.map(item => item.question).join("、")} 的承诺；`
                    + "同一页上这些题的窗口只能沿用该修订，不能中途换版");
            }
            const merge = input.revision === current;
            if (merge) {
                // 同一修订的分段可以分批送达；但同一窗口片段只由一份观测提供，
                // 否则重复报告会让重叠区域被算两次。更正须用新修订并说明失效范围。
                const owners = heldBy(assembly, input.zone);
                for (const segment of input.segments) {
                    const owner = owners.get(`${segment.question}|${segment.choice}`);
                    if (owner !== undefined) {
                        conflict(`修订 ${input.revision} 中窗口 ${segment.question}.${segment.choice} 已由观测 ${owner} 提供；`
                            + "更正请用新修订");
                    }
                }
            }
            const displaced = displacedBy(assembly, input.zone, input.revision);
            if (displaced.length) {
                conflict(`该分区的修订 ${input.revision} 会使已承诺题目 ${displaced.join("、")} 失去依据；`
                    + "如需重新采集，请作为新观测办理并保留原结论");
            }
            const invalidated = merge ? [] : invalidatedBy(assembly, input.zone, prepared);
            let work = 0;
            for (const segment of input.segments) {
                const saved = state?.revisions.get(input.revision)?.segments.get(`${segment.question}|${segment.choice}`);
                if (saved) {
                    continue;
                }
                const window = windowOf(prepared, segment.question, segment.choice);
                const part = window.parts.get(input.zone);
                work += part.coreArea + part.ringArea + 8;
            }
            if (assembly.work + work > this.budget.visits) {
                throw new ContractError("operator_budget", `页面会合 ${assembly.id} 的观测归约超过批次工作量预算`);
            }
            const stored = {
                id: input.id,
                assembly: input.assembly,
                zone: input.zone,
                revision: input.revision,
                replaces: input.replaces,
                segments,
                inputDigest,
                work,
            };
            const trial = structuredClone(assembly);
            applyObservation(trial, stored);
            const commits = planCommit(layout, trial, record.plan, prepared);
            return {
                result: {
                    data: { record: structuredClone(stored), invalidated, duplicate: false },
                    replay: false,
                },
                event: { type: "observation", record: stored, commits },
            };
        });
    }
    observe(value) {
        const row = object(value, "observe", ["layout", "plan", "zone", "page"]);
        const layout = getLayout(this.layouts, readRef(row.layout));
        const record = this.requirePlan(id(row.plan, "plan"));
        if (record.layoutDigest !== digest(layout)) {
            conflict("观测使用的版式与分区计划不一致");
        }
        const zone = id(row.zone, "zone");
        const result = readPage(row.page, "page");
        if (!record.plan.zones.some(item => item.id === zone)) {
            reject("分区计划中没有该分区");
        }
        return { zone, segments: observe(layout, result, record.plan, zone) };
    }
    compare(value) {
        const row = object(value, "compare", ["assembly", "page"]);
        const assembly = this.requireAssembly(id(row.assembly, "assembly"));
        const record = this.requirePlan(assembly.plan);
        const layout = getLayout(this.layouts, assembly.layout);
        const page = readPage(row.page, "page");
        checkAssemblyAlignment(layout, page);
        if (!sameFrame(page, assembly.page)) {
            reject("比较页面的尺寸或偏移与该页面会合不一致");
        }
        const direct = runPage(layout, planPages(layout, [page], "sparse", this.budget)[0]);
        return structuredClone(compareView(layout, assembly, record.plan, direct.questions));
    }
    stationFrame(value) {
        const row = object(value, "station", ["layout", "plan", "page"]);
        const layout = getLayout(this.layouts, readRef(row.layout));
        const record = this.requirePlan(id(row.plan, "plan"));
        if (record.layoutDigest !== digest(layout)) {
            conflict("工位引用基础版式与分区计划不一致");
        }
        const page = readFrame(row.page, "page");
        checkAssemblyAlignment(layout, page);
        const prepared = prepare(layout, page, record.plan);
        return {
            plan: structuredClone(record.plan),
            layout: { id: layout.id, revision: layout.revision },
            page,
            zones: record.plan.zones.map(zone => {
                const windows = [];
                for (const window of prepared.windows) {
                    const part = window.parts.get(zone.id);
                    if (part) {
                        windows.push({
                            question: window.question,
                            choice: window.choice,
                            coreArea: part.coreArea,
                            ringArea: part.ringArea,
                        });
                    }
                }
                return {
                    zone: zone.id,
                    rect: zone.rect,
                    work: zoneWork(prepared, zone.id),
                    windows,
                };
            }),
        };
    }
    recompute(value) {
        const row = object(value, "recompute", ["assembly", "observation", "page"]);
        const assembly = this.requireAssembly(id(row.assembly, "assembly"));
        const observationId = id(row.observation, "observation");
        const stored = assembly.observations.get(observationId);
        if (!stored) {
            missing("未找到该观测");
        }
        const record = this.requirePlan(assembly.plan);
        const layout = getLayout(this.layouts, assembly.layout);
        const page = readPage(row.page, "page");
        const segments = recomputeObservation(layout, record.plan, stored, page);
        return {
            observation: structuredClone(stored),
            page: page.id,
            matches: digest(segments) === digest(stored.segments),
            segments,
        };
    }
    requireRun(runId) {
        const result = this.runs.get(id(runId, "run"));
        if (!result) {
            missing("未找到该批次");
        }
        return result;
    }
    run(runId) {
        this.refresh();
        return structuredClone(runHeader(this.requireRun(runId)));
    }
    page(runId, pageId) {
        this.refresh();
        const safePageId = id(pageId, "page");
        const result = this.runs.get(id(runId, "run"))?.pages.find(page => page.id === safePageId);
        if (!result) {
            missing("未找到该批次的页面证据");
        }
        return structuredClone(result);
    }
}
