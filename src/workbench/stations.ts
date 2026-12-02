import { choose, digest, id, integer, object } from "../contract.js";
import { checkAlignment } from "../operator/layout.js";
import type { Budget } from "../operator/execute.js";
import type { QuestionResult } from "../operator/decision.js";
import type { Layout, LayoutRef, Page, PageFrame } from "../operator/layout.js";
import {
  assemble,
  observe,
  prepare,
  readSegments,
  readZonePlan,
  seams,
  windowOf,
} from "../operator/zones.js";
import type {
  PreparedPage,
  QuestionAssembly,
  Segment,
  ZonePlan,
} from "../operator/zones.js";

export const ASSEMBLY_MODES = ["preview", "live"] as const;
export type AssemblyMode = typeof ASSEMBLY_MODES[number];

export interface PlanRecord {
  id: string;
  layout: LayoutRef;
  layoutDigest: string;
  plan: ZonePlan;
}

export interface AssemblySeed {
  id: string;
  mode: AssemblyMode;
  plan: string;
  planDigest: string;
  layout: LayoutRef;
  layoutDigest: string;
  page: PageFrame;
  pageId: string;
  generation: number | null;
  certificate: string | null;
  budget: Budget;
}

export interface ObservationRecord {
  id: string;
  assembly: string;
  zone: string;
  revision: number;
  replaces: number | null;
  segments: Segment[];
  inputDigest: string;
  work: number;
}

export interface CommittedQuestion {
  id: string;
  revisions: Record<string, number>;
  observations: string[];
  result: QuestionResult;
  digest: string;
}

interface RevisionState {
  segments: Map<string, Segment>;
  owners: Map<string, string>;
  observations: Set<string>;
}

interface ZoneState {
  current: number;
  revisions: Map<number, RevisionState>;
  pinned: number | null;
}

export interface AssemblyState extends AssemblySeed {
  work: number;
  zones: Map<string, ZoneState>;
  committed: Map<string, CommittedQuestion>;
  observations: Map<string, ObservationRecord>;
}

export interface MissingEntry {
  zone: string;
  revision: number;
  question: string;
  choice: string;
  part: "core" | "ring";
  area: number;
}

export interface QuestionView {
  id: string;
  state: "committed" | "ready" | "pending";
  revisions: Record<string, number> | null;
  result: QuestionResult | null;
  missing: MissingEntry[];
}

export interface AssemblyView {
  id: string;
  mode: AssemblyMode;
  plan: string;
  layout: LayoutRef;
  page: PageFrame & { id: string };
  generation: number | null;
  certificate: string | null;
  budget: Budget;
  work: number;
  committed: number;
  pending: number;
  zones: {
    zone: string;
    current: number;
    pinned: number | null;
    revisions: { revision: number; segments: number; observations: string[] }[];
  }[];
  questions: QuestionView[];
  missing: MissingEntry[];
}

export function readFrame(value: unknown, path: string): PageFrame & { id: string } {
  const row = object(value, path, ["id", "width", "height", "dx", "dy"]);
  return {
    id: id(row.id, path + ".id"),
    width: integer(row.width, path + ".width", 1, 1024),
    height: integer(row.height, path + ".height", 1, 1024),
    dx: integer(row.dx, path + ".dx", -32, 32),
    dy: integer(row.dy, path + ".dy", -32, 32),
  };
}

export function readPlanInput(value: unknown, layout: Layout): { id: string; plan: ZonePlan } {
  const row = object(value, "plan", ["id", "layout", "zones"]);
  return {
    id: id(row.id, "plan.id"),
    plan: readZonePlan({ layout: row.layout, zones: row.zones }, layout),
  };
}

export function readAssemblyInput(value: unknown): {
  id: string;
  plan: string;
  mode: AssemblyMode;
  page: PageFrame & { id: string };
  generation: number | null;
} {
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

export function readObservationInput(value: unknown): {
  id: string;
  assembly: string;
  zone: string;
  revision: number;
  replaces: number | null;
  segments: Segment[];
} {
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

export function sameFrame(a: PageFrame, b: PageFrame): boolean {
  return a.width === b.width && a.height === b.height && a.dx === b.dx && a.dy === b.dy;
}

export function newAssembly(seed: AssemblySeed): AssemblyState {
  return { ...seed, work: 0, zones: new Map(), committed: new Map(), observations: new Map() };
}

function zoneState(assembly: AssemblyState, zoneId: string): ZoneState {
  let state = assembly.zones.get(zoneId);
  if (!state) {
    state = { current: 0, revisions: new Map(), pinned: null };
    assembly.zones.set(zoneId, state);
  }
  return state;
}

/** Who first reported each piece of the revision now in force for `zoneId`. */
export function heldBy(assembly: AssemblyState, zoneId: string): Map<string, string> {
  const state = assembly.zones.get(zoneId);
  if (!state?.current) {
    return new Map();
  }
  return new Map(state.revisions.get(state.current)?.owners ?? []);
}

export function zoneRevision(assembly: AssemblyState, zoneId: string): number {
  return assembly.zones.get(zoneId)?.current ?? 1;
}

/**
 * Uncommitted questions that had already merged evidence from this zone and
 * therefore lose that partial evidence when the zone moves to a new revision.
 */
export function invalidatedBy(
  assembly: AssemblyState,
  zoneId: string,
  prepared: PreparedPage,
): string[] {
  const state = assembly.zones.get(zoneId);
  if (!state?.current || !state.revisions.get(state.current)) {
    return [];
  }
  const affected = new Set<string>();
  for (const window of prepared.windows) {
    const held = state.revisions.get(state.current)!.segments.get(`${window.question}|${window.choice}`);
    if (!held || !window.parts.has(zoneId) || assembly.committed.has(window.question)) {
      continue;
    }
    affected.add(window.question);
  }
  return [...affected].sort();
}

/** The segment set the desk would now merge: the latest revision of every zone. */
export function currentPieces(assembly: AssemblyState, plan: ZonePlan): Segment[] {
  const pieces: Segment[] = [];
  for (const zone of plan.zones) {
    const state = assembly.zones.get(zone.id);
    if (!state?.current) {
      continue;
    }
    pieces.push(...(state.revisions.get(state.current)?.segments.values() ?? []));
  }
  return pieces;
}

export function preparedFor(layout: Layout, assembly: AssemblySeed, plan: ZonePlan): PreparedPage {
  return prepare(layout, assembly.page, plan);
}

export function mergeFor(
  layout: Layout,
  assembly: AssemblyState,
  plan: ZonePlan,
  prepared = preparedFor(layout, assembly, plan),
): QuestionAssembly[] {
  return assemble(layout, prepared, currentPieces(assembly, plan));
}

function missingOf(
  assembly: AssemblyState,
  prepared: PreparedPage,
  merged: readonly QuestionAssembly[],
): MissingEntry[] {
  const entries: MissingEntry[] = [];
  for (const question of merged) {
    if (question.complete) {
      continue;
    }
    for (const entry of question.missing) {
      const window = windowOf(prepared, question.id, entry.choice);
      for (const zoneId of entry.zones) {
        const part = window.parts.get(zoneId)!;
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

export function view(layout: Layout, assembly: AssemblyState, plan: ZonePlan): AssemblyView {
  const prepared = preparedFor(layout, assembly, plan);
  const merged = mergeFor(layout, assembly, plan, prepared);
  const missing = missingOf(assembly, prepared, merged);
  const questions: QuestionView[] = merged.map(question => {
    const committed = assembly.committed.get(question.id);
    if (committed) {
      return {
        id: question.id,
        state: "committed" as const,
        revisions: committed.revisions,
        result: committed.result,
        missing: [],
      };
    }
    return {
      id: question.id,
      state: question.complete ? "ready" as const : "pending" as const,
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

export function applyObservation(assembly: AssemblyState, record: ObservationRecord): void {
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

export function applyCommit(assembly: AssemblyState, commits: readonly CommittedQuestion[]): void {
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
export function planCommit(
  layout: Layout,
  assembly: AssemblyState,
  plan: ZonePlan,
  prepared = preparedFor(layout, assembly, plan),
): CommittedQuestion[] {
  const merged = mergeFor(layout, assembly, plan, prepared);
  const commits: CommittedQuestion[] = [];
  for (const question of merged) {
    if (!question.complete || !question.decided || assembly.committed.has(question.id)) {
      continue;
    }
    const revisions: Record<string, number> = {};
    const observations = new Set<string>();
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
export function frozenBy(
  assembly: AssemblyState,
  zoneId: string,
  prepared: PreparedPage,
  revision: number,
): { question: string; revision: number }[] {
  const frozen: { question: string; revision: number }[] = [];
  const seen = new Set<string>();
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
export function displacedBy(assembly: AssemblyState, zoneId: string, revision: number): string[] {
  const state = assembly.zones.get(zoneId);
  if (!state || revision <= state.current) {
    return [];
  }
  return [...assembly.committed]
    .filter(([, commit]) => commit.revisions[zoneId] !== undefined && commit.revisions[zoneId] < revision)
    .map(([questionId]) => questionId)
    .sort();
}

export interface CompareQuestion {
  id: string;
  reference: QuestionResult | null;
  merged: QuestionResult | null;
  matches: boolean;
  missing: MissingEntry[];
}

export interface CompareView {
  assembly: string;
  matches: boolean;
  questions: CompareQuestion[];
  seams: { question: string; choice: string; zones: string[] }[];
  missing: MissingEntry[];
}

export function compareView(
  layout: Layout,
  assembly: AssemblyState,
  plan: ZonePlan,
  reference: readonly QuestionResult[],
): CompareView {
  const prepared = preparedFor(layout, assembly, plan);
  const merged = mergeFor(layout, assembly, plan, prepared);
  const missing = missingOf(assembly, prepared, merged);
  const byId = new Map(reference.map(result => [result.id, result]));
  const questions: CompareQuestion[] = merged.map((question, position) => {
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
export function recomputeObservation(
  layout: Layout,
  plan: ZonePlan,
  record: ObservationRecord,
  page: Page,
): Segment[] {
  const wanted = new Set(record.segments.map(segment => `${segment.question}|${segment.choice}`));
  return observe(layout, page, plan, record.zone)
    .filter(segment => wanted.has(`${segment.question}|${segment.choice}`));
}

export function checkAssemblyAlignment(layout: Layout, frame: PageFrame & { id: string }): void {
  checkAlignment(layout, frame);
}

export interface ObservationOutcome {
  record: ObservationRecord;
  invalidated: string[];
  duplicate: boolean;
}
