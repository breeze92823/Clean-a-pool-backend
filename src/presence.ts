import { AVATAR_MAX_LEN, BADGE_MAX_LEN, ID_PATTERN, POSE_BOUNDS } from "./constants.js";
import type { PlayerState } from "./rooms/schema/WorldState.js";

// Presence: what the other clients need to draw a player in the world (client remotePlayers.js).
// Relayed through the roster as sent, only bounded here -- like the rest of the game it is
// client-authoritative and purely cosmetic.

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const isId = (v: unknown): v is string => typeof v === "string" && ID_PATTERN.test(v);

// "tool|gesture|pitch|carry" (client level/index.js `action`), "" outside a job.
const ACT = /^[A-Za-z]{0,16}\|[a-z]{0,8}\|-?\d{1,2}\|[01]$/;

// `pose` { x, y, z, yaw, speed, act? }: feet position (m), heading (rad), ground speed (m/s) and
// what they are doing with their tool.
export function applyPose(p: PlayerState, msg: unknown): void {
  if (!msg || typeof msg !== "object") return;
  const m = msg as Record<string, unknown>;
  const b = POSE_BOUNDS;
  if (finite(m.x)) p.x = clamp(m.x, -b.xy, b.xy);
  if (finite(m.y)) p.y = clamp(m.y, -b.xy, b.xy);
  if (finite(m.z)) p.z = clamp(m.z, -b.xy, b.xy);
  if (finite(m.yaw)) p.yaw = Math.atan2(Math.sin(m.yaw), Math.cos(m.yaw));
  if (finite(m.speed)) p.speed = clamp(m.speed, 0, b.speed);
  if (typeof m.act === "string" && (m.act === "" || ACT.test(m.act))) p.act = m.act;
}

// `loadout` { pet, badge? }: the equipped robot's id ("" = none) and the name-tag badge (Franchise
// Level + title; control characters dropped, at most BADGE_MAX_LEN).
export function applyLoadout(p: PlayerState, msg: unknown): void {
  const m = msg as { pet?: unknown; badge?: unknown } | null | undefined;
  const pet = m?.pet;
  if (pet === "" || isId(pet)) p.pet = pet;
  if (typeof m?.badge === "string") p.badge = m.badge.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, BADGE_MAX_LEN);
}

// `setAvatar` { avatar }: the Bloxity look as an opaque JSON string ("" = default), length-capped.
export function applyAvatar(p: PlayerState, msg: unknown): void {
  const a = (msg as { avatar?: unknown })?.avatar;
  if (typeof a === "string" && a.length <= AVATAR_MAX_LEN) p.avatar = a;
}
