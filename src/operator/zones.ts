import { digest, id, integer, list, object, reject, unique } from "../contract.js";
import { decide } from "./decision.js";
import type { ChoiceEvidence, QuestionResult } from "./decision.js";
import { geometry } from "./geometry.js";
import type { Window } from "./geometry.js";
import { PROBABILITY_SCALE, sparsePool } from "./kernels.js";
import type { Pool } from "./kernels.js";
import { area, roundScoreValue } from "./layout.js";
import type { Layout, LayoutRef, Page, PageFrame, Rect } from "./layout.js";

/**
 * A scan plan cuts the reference page into exclusive rectangular zones. Each
 * station owns one zone and only reports aggregates for the part of a choice
 * window that lies inside that rectangle. The desk sums those pieces per
 * window, so a core or background ring may cross a seam without either station
 * borrowing pixels that belong to another zone.
 */
export interface Zone {
  id: string;
  rect: Rect;
}

export interface ZonePlan {
  layout: LayoutRef;
  zones: Zone[];
}

export interface Segment {
  zone: string;
  question: string;
  choice: string;
  coreValid: number;
  ringValid: number;
  coreSum: number;
  ringSum: number;
}

interface PreparedPart {
  core: Rect;
  ring: Rect[];
  coreArea: number;
  ringArea: number;
}

export interface PreparedWindow {
  question: string;
  choice: string;
  coreSize: number;
  ringSize: number;
  parts: Map<string, PreparedPart>;
  coreArea: number;
  ringArea: number;
}

export interface PreparedPage {
  frame: PageFrame;
  plan: ZonePlan;
  windows: PreparedWindow[];
}

/** One (question, choice, zone) piece may be reported once per zone revision. */
export interface HeldPiece {
  observation: string;
  segment: Segment;
}

export interface MissingPiece {
  choice: string;
  part: "core" | "ring";
  area: number;
  zones: string[];
}

export interface ChoiceAssembly {
  id: string;
  coreSize: number;
  ringSize: number;
  core: Pool;
  ring: Pool;
  coreDelivered: number;
  ringDelivered: number;
  coreComplete: boolean;
  ringComplete: boolean;
  pieceCount: number;
  zero: boolean;
  zones: string[];
  evidence: ChoiceEvidence | null;
}

export interface QuestionAssembly {
  id: string;
  choices: ChoiceAssembly[];
  complete: boolean;
  missing: MissingPiece[];
  decided: QuestionResult | null;
}

export function clip(rect: Rect, zone: Rect): Rect {
  const x0 = Math.max(rect.x0, zone.x0);
  const y0 = Math.max(rect.y0, zone.y0);
  const x1 = Math.max(x0, Math.min(rect.x1, zone.x1));
  const y1 = Math.max(y0, Math.min(rect.y1, zone.y1));
  return { x0, y0, x1, y1 };
}

function overlaps(a: Rect, b: Rect): boolean {
  return area(clip(a, b)) > 0;
}

export function planDigest(plan: ZonePlan): string {
  return digest(plan);
}

function readRect(value: unknown, path: string, width: number, height: number): Rect {
  const row = object(value, path, ["x0", "y0", "x1", "y1"]);
  const x0 = integer(row.x0, path + ".x0", 0, width - 1);
  const y0 = integer(row.y0, path + ".y0", 0, height - 1);
  return {
    x0,
    y0,
    x1: integer(row.x1, path + ".x1", x0 + 1, width),
    y1: integer(row.y1, path + ".y1", y0 + 1, height),
  };
}

export function readZonePlan(value: unknown, layout: Layout): ZonePlan {
  const row = object(value, "zonePlan", ["layout", "zones"]);
  const ref = object(row.layout, "zonePlan.layout", ["id", "revision"]);
  const revision = integer(ref.revision, "zonePlan.layout.revision", 1, 2_147_483_647);
  if (id(ref.id, "zonePlan.layout.id") !== layout.id || revision !== layout.revision) {
    reject("分区计划须引用本次使用的版式修订");
  }
  const zones = list(row.zones, "zonePlan.zones", 1, 64).map((entry, index) => {
    const path = `zonePlan.zones[${index}]`;
    const zone = object(entry, path, ["id", "rect"]);
    return {
      id: id(zone.id, path + ".id"),
      rect: readRect(zone.rect, path + ".rect", layout.width, layout.height),
    };
  });
  unique(zones, zone => zone.id, "zonePlan.zones");
  for (let i = 0; i < zones.length; i++) {
    for (let j = i + 1; j < zones.length; j++) {
      if (overlaps(zones[i].rect, zones[j].rect)) {
        reject(`分区 ${zones[i].id} 与 ${zones[j].id} 的归属区域相交`);
      }
    }
  }
  return { layout: { id: layout.id, revision: layout.revision }, zones };
}

export function readSegments(value: unknown): Segment[] {
  const segments = list(value, "segments", 0, 65_536).map((entry, index) => {
    const path = `segments[${index}]`;
    const row = object(entry, path, [
      "zone", "question", "choice", "coreValid", "ringValid", "coreSum", "ringSum",
    ]);
    const coreValid = integer(row.coreValid, path + ".coreValid", 0, 262_144);
    const ringValid = integer(row.ringValid, path + ".ringValid", 0, 262_144);
    return {
      zone: id(row.zone, path + ".zone"),
      question: id(row.question, path + ".question"),
      choice: id(row.choice, path + ".choice"),
      coreValid,
      ringValid,
      coreSum: integer(row.coreSum, path + ".coreSum", 0, coreValid * PROBABILITY_SCALE),
      ringSum: integer(row.ringSum, path + ".ringSum", 0, ringValid * PROBABILITY_SCALE),
    };
  });
  unique(segments, segment => `${segment.zone}|${segment.question}|${segment.choice}`, "segments");
  return segments;
}

function partOf(choiceWindow: Window, zone: Zone): PreparedPart {
  const core = clip(choiceWindow.core, zone.rect);
  const ring = choiceWindow.ring
    .map(rect => clip(rect, zone.rect))
    .filter(rect => area(rect) > 0);
  return {
    core,
    ring,
    coreArea: area(core),
    ringArea: ring.reduce((sum, rect) => sum + area(rect), 0),
  };
}

export function prepare(layout: Layout, frame: PageFrame, plan: ZonePlan): PreparedPage {
  const data = geometry(layout, frame);
  const windows: PreparedWindow[] = [];
  layout.questions.forEach((question, questionIndex) => {
    question.choices.forEach((choice, choiceIndex) => {
      const choiceWindow = data.windows[questionIndex][choiceIndex];
      const parts = new Map<string, PreparedPart>();
      let coreArea = 0;
      let ringArea = 0;
      for (const zone of plan.zones) {
        const part = partOf(choiceWindow, zone);
        if (part.coreArea + part.ringArea === 0) {
          continue;
        }
        parts.set(zone.id, part);
        coreArea += part.coreArea;
        ringArea += part.ringArea;
      }
      windows.push({
        question: question.id,
        choice: choice.id,
        coreSize: choiceWindow.coreSize,
        ringSize: choiceWindow.ringSize,
        parts,
        coreArea,
        ringArea,
      });
    });
  });
  return { frame, plan, windows };
}

export function windowOf(prepared: PreparedPage, question: string, choice: string): PreparedWindow {
  const window = prepared.windows.find(item => item.question === question && item.choice === choice);
  if (!window) {
    reject(`版式中不存在窗口 ${question}.${choice}`);
  }
  return window;
}

export function validateSegments(prepared: PreparedPage, segments: readonly Segment[]): void {
  for (const segment of segments) {
    if (!prepared.plan.zones.some(zone => zone.id === segment.zone)) {
      reject(`分段引用了计划之外的分区 ${segment.zone}`);
    }
    if (!prepared.windows.some(item => item.question === segment.question && item.choice === segment.choice)) {
      reject(`分段引用了版式中不存在的窗口 ${segment.question}.${segment.choice}`);
    }
    const window = windowOf(prepared, segment.question, segment.choice);
    const part = window.parts.get(segment.zone);
    if (!part) {
      reject(`分段 ${segment.zone}:${segment.question}.${segment.choice} 的窗口不落在该分区`);
    }
    if (segment.coreValid > part.coreArea || segment.ringValid > part.ringArea) {
      reject(`分段 ${segment.zone}:${segment.question}.${segment.choice} 的有效像素数超过分区内的窗口面积`);
    }
    const coreSum = segment.coreValid * PROBABILITY_SCALE;
    const ringSum = segment.ringValid * PROBABILITY_SCALE;
    if (segment.coreValid && segment.coreSum > coreSum) {
      reject(`分段 ${segment.zone}:${segment.question}.${segment.choice} 的 coreSum 大于有效像素可产生的上限`);
    }
    if (segment.ringValid && segment.ringSum > ringSum) {
      reject(`分段 ${segment.zone}:${segment.question}.${segment.choice} 的 ringSum 大于有效像素可产生的上限`);
    }
    if (segment.coreValid === 0 && segment.coreSum !== 0) {
      reject(`分段 ${segment.zone}:${segment.question}.${segment.choice} 没有有效核心像素却报告了 coreSum`);
    }
    if (segment.ringValid === 0 && segment.ringSum !== 0) {
      reject(`分段 ${segment.zone}:${segment.question}.${segment.choice} 没有有效背景像素却报告了 ringSum`);
    }
  }
}

function pieceWindow(part: PreparedPart): Window {
  const bounds = { x0: 0, y0: 0, x1: 1, y1: 1 };
  return { core: part.core, outer: bounds, ring: part.ring, coreSize: 0, ringSize: 0 };
}

/** Observation: aggregate every window piece that meets the station's zone. */
export function observe(layout: Layout, page: Page, plan: ZonePlan, zoneId: string): Segment[] {
  if (!plan.zones.some(zone => zone.id === zoneId)) {
    reject(`分区计划中没有分区 ${zoneId}`);
  }
  const prepared = prepare(layout, page, plan);
  const segments: Segment[] = [];
  for (const window of prepared.windows) {
    const part = window.parts.get(zoneId);
    if (!part) {
      continue;
    }
    const pool = sparsePool(page, pieceWindow(part));
    segments.push({
      zone: zoneId,
      question: window.question,
      choice: window.choice,
      coreValid: pool.core.count,
      ringValid: pool.ring.count,
      coreSum: pool.core.sum,
      ringSum: pool.ring.sum,
    });
  }
  return segments;
}

/** Work units a station spends for one zone: every window piece it must visit. */
export function zoneWork(prepared: PreparedPage, zoneId: string): number {
  let work = 0;
  for (const window of prepared.windows) {
    const part = window.parts.get(zoneId);
    if (part) {
      work += part.coreArea + part.ringArea + 8;
    }
  }
  return work;
}

function mean(count: number, sum: number): number | null {
  return count ? sum / count / PROBABILITY_SCALE : null;
}

function undelivered(
  window: PreparedWindow,
  part: "core" | "ring",
  delivered: ReadonlySet<string>,
): string[] {
  const zones: string[] = [];
  for (const [zoneId, prepared] of window.parts) {
    if (delivered.has(zoneId)) {
      continue;
    }
    if ((part === "core" ? prepared.coreArea : prepared.ringArea) > 0) {
      zones.push(zoneId);
    }
  }
  return zones;
}

/** Merge pieces per choice window and decide every question whose pieces all arrived. */
export function assemble(
  layout: Layout,
  prepared: PreparedPage,
  pieces: readonly Segment[],
): QuestionAssembly[] {
  const indexed = new Map<string, Segment>();
  for (const piece of pieces) {
    indexed.set(`${piece.question}|${piece.choice}|${piece.zone}`, piece);
  }
  // Each piece belongs to exactly one zone, so the key above is already unique.
  return layout.questions.map(question => {
    const choices: ChoiceAssembly[] = [];
    const missing: MissingPiece[] = [];
    let complete = true;
    for (const choice of question.choices) {
      const window = windowOf(prepared, question.id, choice.id);
      const core: Pool = { count: 0, sum: 0 };
      const ring: Pool = { count: 0, sum: 0 };
      let coreDelivered = 0;
      let ringDelivered = 0;
      const zones: string[] = [];
      for (const [zoneId, part] of window.parts) {
        const piece = indexed.get(`${question.id}|${choice.id}|${zoneId}`);
        if (!piece) {
          continue;
        }
        zones.push(zoneId);
        core.count += piece.coreValid;
        core.sum += piece.coreSum;
        ring.count += piece.ringValid;
        ring.sum += piece.ringSum;
        coreDelivered += part.coreArea;
        ringDelivered += part.ringArea;
      }
      const coreComplete = coreDelivered === window.coreArea;
      const ringComplete = ringDelivered === window.ringArea;
      if (!coreComplete) {
        missing.push({
          choice: choice.id,
          part: "core",
          area: window.coreArea - coreDelivered,
          zones: undelivered(window, "core", new Set(zones)),
        });
      }
      if (!ringComplete) {
        missing.push({
          choice: choice.id,
          part: "ring",
          area: window.ringArea - ringDelivered,
          zones: undelivered(window, "ring", new Set(zones)),
        });
      }
      complete = complete && coreComplete && ringComplete;
      const coreMean = mean(core.count, core.sum);
      const ringMean = mean(ring.count, ring.sum);
      const choiceEvidence: ChoiceEvidence = {
        id: choice.id,
        coreValid: core.count,
        coreSize: window.coreSize,
        ringValid: ring.count,
        ringSize: window.ringSize,
        coreMean,
        ringMean,
        score: coreMean === null || ringMean === null ? null : roundScoreValue(Math.max(0, coreMean - ringMean)),
      };
      choices.push({
        id: choice.id,
        coreSize: window.coreSize,
        ringSize: window.ringSize,
        core,
        ring,
        coreDelivered,
        ringDelivered,
        coreComplete,
        ringComplete,
        pieceCount: zones.length,
        zero: zones.length > 0 && core.count === 0 && ring.count === 0,
        zones,
        evidence: choiceEvidence,
      });
    }
    const decided = complete
      ? decide(question, layout.rule, choices.map(choice => choice.evidence!))
      : null;
    return { id: question.id, choices, complete, missing, decided };
  });
}

/** Validator view: the zones a choice window is split across. */
export function seams(prepared: PreparedPage, question: string, choice: string): string[] {
  return [...windowOf(prepared, question, choice).parts.keys()];
}
