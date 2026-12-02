import { choose, digest, id, integer, object } from "../contract.js";
import { checkAlignment } from "../operator/layout.js";
import { assemble, observe, prepare, readSegments, readZonePlan, seams, windowOf, } from "../operator/zones.js";
export const ASSEMBLY_MODES = ["preview", "live"];
export function readFrame(value, path) {
    const row = object(value, path, ["id", "width", "height", "dx", "dy"]);
    return {
        id: id(row.id, path + ".id"),
        width: integer(row.width, path + ".width", 1, 1024),
        height: integer(row.height, path + ".height", 1, 1024),
        dx: integer(row.dx, path + ".dx", -32, 32),
        dy: integer(row.dy, path + ".dy", -32, 32),
    };
}
export function readPlanInput(value, layout) {
    const row = object(value, "plan", ["id", "layout", "zones"]);
    return {
        id: id(row.id, "plan.id"),
        plan: readZonePlan({ layout: row.layout, zones: row.zones }, layout),
    };
}
export function readAssemblyInput(value) {
    const row = object(value, "assembly", ["id", "plan", "mode", "page", "generation"]);
    return {
        id: id(row.id, "assembly.id"),
        plan: id(row.plan, "assembly.plan"),
        mode: choose(row.mode === undefined ? "live" : row.mode, "assembly.mode", ASSEMBLY_MODES),
        page: readFrame(row.page, "assembly.page"),
        generation: row.generation === undefined
            ? null
            : integer(row.generation, "assembly.generation", 1, Number.MAX_SAFE_INTEGER),
    };
}
export function readObservationInput(value) {
    const row = object(value, "observation", [
        "id", "assembly", "zone", "revision", "replaces", "segments",
    ]);
    return {
        id: id(row.id, "observation.id"),
        assembly: id(row.assembly, "observation.assembly"),
        zone: id(row.zone, "observation.zone"),
        revision: integer(row.revision, "observation.revision", 1, 2_147_483_647),
        replaces: row.replaces === undefined
            ? null
            : integer(row.replaces, "observation.replaces", 1, 2_147_483_647),
        segments: readSegments(row.segments),
    };
}
export function sameFrame(a, b) {
    return a.width === b.width && a.height === b.height && a.dx === b.dx && a.dy === b.dy;
}
export function newAssembly(seed) {
    return { ...seed, work: 0, zones: new Map(), committed: new Map(), observations: new Map() };
}
function zoneState(assembly, zoneId) {
    let state = assembly.zones.get(zoneId);
    if (!state) {
        state = { current: 0, revisions: new Map(), pinned: null };
        assembly.zones.set(zoneId, state);
    }
    return state;
}
/** Who first reported each piece of the revision now in force for `zoneId`. */
export function heldBy(assembly, zoneId) {
    const state = assembly.zones.get(zoneId);
    if (!state?.current) {
        return new Map();
    }
    return new Map(state.revisions.get(state.current)?.owners ?? []);
}
export function zoneRevision(assembly, zoneId) {
    return assembly.zones.get(zoneId)?.current ?? 1;
}
/**
 * Uncommitted questions that had already merged evidence from this zone and
 * therefore lose that partial evidence when the zone moves to a new revision.
 */
export function invalidatedBy(assembly, zoneId, prepared) {
    const state = assembly.zones.get(zoneId);
    if (!state?.current || !state.revisions.get(state.current)) {
        return [];
    }
    const affected = new Set();
    for (const window of prepared.windows) {
        const held = state.revisions.get(state.current).segments.get(`${window.question}|${window.choice}`);
        if (!held || !window.parts.has(zoneId) || assembly.committed.has(window.question)) {
            continue;
        }
        affected.add(window.question);
    }
    return [...affected].sort();
}
/** The segment set the desk would now merge: the latest revision of every zone. */
export function currentPieces(assembly, plan) {
    const pieces = [];
    for (const zone of plan.zones) {
        const state = assembly.zones.get(zone.id);
        if (!state?.current) {
            continue;
        }
        pieces.push(...(state.revisions.get(state.current)?.segments.values() ?? []));
    }
    return pieces;
}
export function preparedFor(layout, assembly, plan) {
    return prepare(layout, assembly.page, plan);
}
export function mergeFor(layout, assembly, plan, prepared = preparedFor(layout, assembly, plan)) {
    return assemble(layout, prepared, currentPieces(assembly, plan));
}
function missingOf(assembly, prepared, merged) {
    const entries = [];
    for (const question of merged) {
        if (question.complete) {
            continue;
        }
        for (const entry of question.missing) {
            const window = windowOf(prepared, question.id, entry.choice);
            for (const zoneId of entry.zones) {
                const part = window.parts.get(zoneId);
                entries.push({
                    zone: zoneId,
                    revision: zoneRevision(assembly, zoneId),
                    question: question.id,
                    choice: entry.choice,
                    part: entry.part,
                    area: entry.part === "core" ? part.coreArea : part.ringArea,
                });
            }
        }
    }
    return entries;
}
export function view(layout, assembly, plan) {
    const prepared = preparedFor(layout, assembly, plan);
    const merged = mergeFor(layout, assembly, plan, prepared);
    const missing = missingOf(assembly, prepared, merged);
    const questions = merged.map(question => {
        const committed = assembly.committed.get(question.id);
        if (committed) {
            return {
                id: question.id,
                state: "committed",
                revisions: committed.revisions,
                result: committed.result,
                missing: [],
            };
        }
        return {
            id: question.id,
            state: question.complete ? "ready" : "pending",
            revisions: null,
            result: question.decided,
            missing: missing.filter(entry => entry.question === question.id),
        };
    });
    return {
        id: assembly.id,
        mode: assembly.mode,
        plan: assembly.plan,
        layout: assembly.layout,
        page: { ...assembly.page, id: assembly.pageId },
        generation: assembly.generation,
        certificate: assembly.certificate,
        budget: { ...assembly.budget },
        work: assembly.work,
        committed: assembly.committed.size,
        pending: questions.filter(question => question.state !== "committed").length,
        zones: plan.zones.map(zone => {
            const state = assembly.zones.get(zone.id);
            return {
                zone: zone.id,
                current: state?.current ?? 0,
                pinned: state?.pinned ?? null,
                revisions: state
                    ? [...state.revisions.entries()]
                        .sort(([a], [b]) => a - b)
                        .map(([revision, entry]) => ({
                        revision,
                        segments: entry.segments.size,
                        observations: [...entry.observations].sort(),
                    }))
                    : [],
            };
        }),
        questions,
        missing,
    };
}
export function applyObservation(assembly, record) {
    assembly.observations.set(record.id, record);
    const state = zoneState(assembly, record.zone);
    state.current = Math.max(state.current, record.revision);
    let entry = state.revisions.get(record.revision);
    if (!entry) {
        entry = { segments: new Map(), owners: new Map(), observations: new Set() };
        state.revisions.set(record.revision, entry);
    }
    entry.observations.add(record.id);
    for (const segment of record.segments) {
        const key = `${segment.question}|${segment.choice}`;
        entry.segments.set(key, segment);
        entry.owners.set(key, record.id);
    }
    assembly.work += record.work;
}
export function applyCommit(assembly, commits) {
    for (const commit of commits) {
        assembly.committed.set(commit.id, commit);
        for (const [zoneId, revision] of Object.entries(commit.revisions)) {
            const state = zoneState(assembly, zoneId);
            if (state.pinned === null) {
                state.pinned = revision;
            }
        }
    }
}
/** Newly committable questions under the revisions currently in force. */
export function planCommit(layout, assembly, plan, prepared = preparedFor(layout, assembly, plan)) {
    const merged = mergeFor(layout, assembly, plan, prepared);
    const commits = [];
    for (const question of merged) {
        if (!question.complete || !question.decided || assembly.committed.has(question.id)) {
            continue;
        }
        const revisions = {};
        const observations = new Set();
        for (const choice of question.choices) {
            const window = windowOf(prepared, question.id, choice.id);
            for (const zoneId of window.parts.keys()) {
                const state = assembly.zones.get(zoneId);
                if (!state?.current) {
                    continue;
                }
                revisions[zoneId] = state.current;
                for (const observation of state.revisions.get(state.current)?.observations ?? []) {
                    observations.add(observation);
                }
            }
        }
        commits.push({
            id: question.id,
            revisions,
            observations: [...observations].sort(),
            result: question.decided,
            digest: digest(question.decided),
        });
    }
    return commits;
}
/**
 * Committed questions whose windows already rely on this zone at a different
 * revision. Once a question is formally decided, every zone its windows cross
 * has to stay at the revision that decision used.
 */
export function frozenBy(assembly, zoneId, prepared, revision) {
    const frozen = [];
    const seen = new Set();
    for (const window of prepared.windows) {
        const commit = assembly.committed.get(window.question);
        if (!commit || !window.parts.has(zoneId) || seen.has(window.question)) {
            continue;
        }
        const used = commit.revisions[zoneId];
        if (used !== undefined && used !== revision) {
            seen.add(window.question);
            frozen.push({ question: window.question, revision: used });
        }
    }
    return frozen.sort((a, b) => a.question < b.question ? -1 : 1);
}
/** Questions already committed at revisions that a new observation would displace. */
export function displacedBy(assembly, zoneId, revision) {
    const state = assembly.zones.get(zoneId);
    if (!state || revision <= state.current) {
        return [];
    }
    return [...assembly.committed]
        .filter(([, commit]) => commit.revisions[zoneId] !== undefined && commit.revisions[zoneId] < revision)
        .map(([questionId]) => questionId)
        .sort();
}
export function compareView(layout, assembly, plan, reference) {
    const prepared = preparedFor(layout, assembly, plan);
    const merged = mergeFor(layout, assembly, plan, prepared);
    const missing = missingOf(assembly, prepared, merged);
    const byId = new Map(reference.map(result => [result.id, result]));
    const questions = merged.map((question, position) => {
        const direct = byId.get(question.id) ?? reference[position] ?? null;
        const result = assembly.committed.get(question.id)?.result ?? question.decided;
        return {
            id: question.id,
            reference: direct,
            merged: result,
            matches: Boolean(direct && result && digest(direct) === digest(result)),
            missing: missing.filter(entry => entry.question === question.id),
        };
    });
    return {
        assembly: assembly.id,
        matches: questions.every(question => question.matches),
        questions,
        seams: layout.questions.flatMap(question => question.choices.map(choice => ({
            question: question.id,
            choice: choice.id,
            zones: seams(prepared, question.id, choice.id),
        }))),
        missing,
    };
}
/** Audit: the station rebuilds the same aggregates from the pixels it keeps. */
export function recomputeObservation(layout, plan, record, page) {
    const wanted = new Set(record.segments.map(segment => `${segment.question}|${segment.choice}`));
    return observe(layout, page, plan, record.zone)
        .filter(segment => wanted.has(`${segment.question}|${segment.choice}`));
}
export function checkAssemblyAlignment(layout, frame) {
    checkAlignment(layout, frame);
}
