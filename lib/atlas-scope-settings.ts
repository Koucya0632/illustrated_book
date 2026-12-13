import { isDestinationId, type DestinationId } from "./destinations";
import type { LearningDirection } from "./settings";

/** Explicit, versioned scope; deliberately separate from legacy UserSettings. */
export interface AtlasScopeSettings {
  destination: DestinationId;
  learningDirection: LearningDirection;
  revision: string;
}

export interface AtlasScopeWrite {
  destination: DestinationId;
  learningDirection: LearningDirection;
  expectedRevision: string | null;
}

/** Client intent is only a consistency check, never an authorization source. */
export interface AtlasScopeBoundWrite extends AtlasScopeWrite {
  intendedSubject: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The two dimensions are independent; reject missing/extra fields and stale tokens. */
export function parseAtlasScopeWrite(value: unknown): AtlasScopeBoundWrite | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw).sort();
  if (keys.join(",") !== "destination,expectedRevision,intendedSubject,learningDirection") return null;
  if (!isDestinationId(raw.destination)) return null;
  if (raw.learningDirection !== "zh-en" && raw.learningDirection !== "zh-ja") return null;
  if (raw.expectedRevision !== null && (typeof raw.expectedRevision !== "string" || !UUID.test(raw.expectedRevision))) return null;
  if (typeof raw.intendedSubject !== "string" || !UUID.test(raw.intendedSubject)) return null;
  return { destination: raw.destination, learningDirection: raw.learningDirection, expectedRevision: raw.expectedRevision, intendedSubject: raw.intendedSubject };
}
