// A 場面檔: one 場面 at one revision, with every clip and picture it uses. The
// apps read it whole, so it lists each file by name and by the sha256 its bytes
// must have (docs/adr/0006 in the parent repo).

import { createHash } from "node:crypto";
import type { LocalizedText } from "../scene-walk/content";

export interface RawReply {
  text: string;
  meaning?: LocalizedText;
  fits?: boolean;
  /** false: the reply is done, not said, so it has no clip. */
  says?: boolean;
  show?: string[];
}

export interface RawStep {
  background: string;
  props?: string[];
  replies?: RawReply[];
}

/** A 場面 as tuji-ios writes it. Only what the server reads is named here; the rest is carried through as it is. */
export interface RawScene {
  schemaVersion: number;
  id: string;
  revision: number;
  destination: string;
  access: "free" | "lifetime";
  title: LocalizedText;
  summary: LocalizedText;
  questions: {
    id: string;
    kind: string;
    goal: LocalizedText;
    phrasings: { speaker: string; text?: string | null; audio?: string | null }[];
    response?: { text: string; audio?: string | null } | null;
  }[];
  stage?: {
    routes?: { id: string; title: LocalizedText; intent: LocalizedText; questions: string[] }[];
    steps: Record<string, RawStep>;
  } | null;
}

/** Where things are in one background photo, as fractions of its size (tuji-ios `StageBackdrop`). */
export interface Backdrop {
  focus: [number, number];
  spots: [number, number][];
  propWidth: number;
  cardSpot?: [number, number];
  counterEdge?: number;
}

export interface SceneMediaFile {
  /** A clip's file name ("konbini-checkout.bag.p1.mp3"), or a picture's asset name ("bg-konbini-register"). */
  name: string;
  /** "<sha256>.<ext>", which is also its name in storage. */
  file: string;
  bytes: number;
  /** Only a background the apps were not built with. */
  backdrop?: Backdrop;
  /** Only a prop the apps were not built with; read by VoiceOver and TalkBack. */
  label?: LocalizedText;
}

export interface ScenePackage {
  packageVersion: 1;
  scene: RawScene;
  media: SceneMediaFile[];
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const sorted = (names: Set<string>) => [...names].sort();

/** A staged reply's clip is named by its words, so the same line shares one clip (tuji-ios `StageReply.clip`). */
const replyClip = (text: string) => `reply-${sha256(text).slice(0, 12)}.mp3`;

export function mediaNamesOf(scene: RawScene): { audio: string[]; images: string[] } {
  const audio = new Set<string>();
  const images = new Set<string>();
  for (const question of scene.questions) {
    for (const phrasing of question.phrasings) if (phrasing.audio) audio.add(phrasing.audio);
    if (question.response?.audio) audio.add(question.response.audio);
  }
  for (const step of Object.values(scene.stage?.steps ?? {})) {
    images.add(step.background);
    for (const prop of step.props ?? []) images.add(prop);
    for (const reply of step.replies ?? []) {
      if (reply.says !== false) audio.add(replyClip(reply.text));
      for (const prop of reply.show ?? []) images.add(prop);
    }
  }
  return { audio: sorted(audio), images: sorted(images) };
}

export function contentFile(bytes: Buffer, ext: string): string {
  return `${sha256(bytes)}.${ext}`;
}

export function encodePackage(pkg: ScenePackage): { file: string; body: Buffer } {
  const body = Buffer.from(JSON.stringify(pkg));
  return { file: contentFile(body, "json"), body };
}

export function withRevision(pkg: ScenePackage, revision: number): ScenePackage {
  return { ...pkg, scene: { ...pkg.scene, revision } };
}

/** What a person reads off the Debug app and types back to publish exactly that draft. */
export function shortCode(packageFile: string): string {
  return packageFile.slice(0, 8);
}
