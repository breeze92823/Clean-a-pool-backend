import { COOP_DATA_MAX, COOP_EVENTS, COOP_JOB_MS, COOP_NUM_MAX } from "./constants.js";

// Co-op scrubbing: every member of a launched party (party.ts `partyLaunch`) plays the same pool,
// seeded from the jobId on each client. The server only knows who is in which job and relays each
// member's events (brush stamps, picked trash, phase changes, found treasures) to the others;
// clients apply them to their own copy of the pool. Client-authoritative like the rest of the game.
//
//   launch  -> the job exists with its launched members (none active yet)
//   coopJoin { jobId }  (a launched member who started the level) -> active; everyone active gets
//                        `coopRoster` { jobId, active: [sessionId], names: [username] }
//   coopEvent { jobId, t, d } -> the other active members get `coopEvent` { from, t, d }
//   coopLeave / disconnect -> inactive; roster re-sent; the job ends when nobody is left

export type CoopEventType = (typeof COOP_EVENTS)[number];

export interface CoopJob {
  jobId: string;
  location: string;
  members: string[]; // launched session ids
  active: Set<string>; // members currently in the level
  launchedAt: number;
  // What has been done to the pool so far, for a member who (re)joins: finished sections, picked
  // litter, whether the drain is open.
  cleared: Set<number>;
  trash: Set<number>;
  drained: boolean;
}

export class CoopJobs {
  jobs = new Map<string, CoopJob>();

  launch(jobId: string, location: string, members: string[], now: number) {
    if (members.length < 2) return; // solo jobs need no relay
    this.jobs.set(jobId, { jobId, location, members: [...members], active: new Set(), launchedAt: now, cleared: new Set(), trash: new Set(), drained: false });
  }

  // The sender joins its job's relay. Null when it is not a launched member of a live job.
  join(jobId: unknown, sid: string, now: number): CoopJob | null {
    this.prune(now);
    const job = typeof jobId === "string" ? this.jobs.get(jobId) : undefined;
    if (!job || !job.members.includes(sid)) return null;
    for (const other of this.jobs.values()) if (other !== job) other.active.delete(sid);
    job.active.add(sid);
    return job;
  }

  // `sid` left the level (gone = false) or the room for good (gone = true). Returns the jobs whose
  // active roster changed; a job is dropped once none of its launched members is in the room.
  leave(sid: string, gone: boolean): CoopJob[] {
    const changed: CoopJob[] = [];
    for (const [id, job] of this.jobs) {
      const was = job.active.delete(sid);
      if (gone) job.members = job.members.filter((m) => m !== sid);
      if (job.members.length === 0) this.jobs.delete(id);
      else if (was) changed.push(job);
    }
    return changed;
  }

  // Remembers a relayed event that changes the pool for good.
  record(job: CoopJob, t: CoopEventType, d: number[]) {
    if (t === "phase" && d[0] === 1) job.drained = true;
    const set = t === "clear" ? job.cleared : t === "trash" ? job.trash : null;
    if (set) for (const i of d) if (set.size < COOP_DATA_MAX) set.add(i);
  }

  // The events that bring a newly joined member's pool up to date.
  history(job: CoopJob): { t: CoopEventType; d: number[] }[] {
    const out: { t: CoopEventType; d: number[] }[] = [];
    if (job.trash.size) out.push({ t: "trash", d: [...job.trash] });
    if (job.drained) out.push({ t: "phase", d: [1] });
    if (job.cleared.size) out.push({ t: "clear", d: [...job.cleared] });
    return out;
  }

  // The job `sid` is active in, if `jobId` names it.
  activeJob(jobId: unknown, sid: string): CoopJob | null {
    const job = typeof jobId === "string" ? this.jobs.get(jobId) : undefined;
    return job && job.active.has(sid) ? job : null;
  }

  prune(now: number) {
    for (const [id, job] of this.jobs) if (now - job.launchedAt > COOP_JOB_MS) this.jobs.delete(id);
  }
}

// A relayed event's data: a short array of finite, bounded numbers, or null when malformed.
export function sanitizeCoopEvent(t: unknown, d: unknown): { t: CoopEventType; d: number[] } | null {
  if (typeof t !== "string" || !(COOP_EVENTS as readonly string[]).includes(t)) return null;
  if (!Array.isArray(d) || d.length === 0 || d.length > COOP_DATA_MAX) return null;
  const out: number[] = [];
  for (const v of d) {
    if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > COOP_NUM_MAX) return null;
    out.push(v);
  }
  return { t: t as CoopEventType, d: out };
}
