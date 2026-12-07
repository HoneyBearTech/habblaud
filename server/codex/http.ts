// Codex hook events (mod/habblaud-codex/hook.mjs, which npm run codex:install adds to
// <CODEX_HOME>/hooks.json): SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PermissionRequest, Stop,
// SubagentStart, SubagentStop and SessionEnd arrive here with the account and go to the Codex source (CodexLive),
// which updates the agent right away, without waiting for the conversation to reach the file. The events only
// observe (the answer never goes back to the session), but they only count when they come from the computer itself:
// local Host (http/app.ts) and the guard of verifyHookCall, below. The hook runs on the computer and talks to
// 127.0.0.1: outside Docker, through the loopback; in Docker, through the published port, and there every call needs
// the one-time number and the proof of the hook's local key (codex/key.ts). The guard (http/guard.ts) has already
// required JSON.
//
//   POST /api/codex/events   (hook)   {account?, codexHome?, event: <hook stdin, texts cut short>}: 200 {ok}
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import type { AccountEntry } from '../accounts/service';
import { HttpError, isLoopbackAddress, readJson, sendJson } from '../http/app';
import { errMsg, log } from '../log';
import type { CodexLive } from '../sources/codex/live';
import { tr } from '../../shared/i18n';
import { keyProof, NONCE_HEADER, PROOF_HEADER } from './key';

type Rec = Record<string, unknown>;

/** Guard of the Codex hook calls: one per process (http/app.ts creates it), the same on every route the hook uses. */
export interface CodexHookAuth {
  /** The hook's local key (codex/key.ts); undefined = missing or unreadable. */
  key: Buffer | undefined;
  /** createProofChecker(key): a single set of seen nonces, so a nonce can't count twice, not even on different routes. */
  check: (nonce: string | undefined, proof: string | undefined) => boolean;
  inDocker: boolean;
}

/**
 * Checks a call of the Codex hook (the route has already checked the local Host). It only reads headers and the
 * socket: the events route calls it before reading the body; a route that only knows from the body that the call is
 * from Codex may call it after readJson.
 * - 'proof': valid nonce and hook proof; the response already carries `x-habblaud-proof` = keyProof(key, 'server', nonce);
 * - 'loopback': no valid proof, but outside Docker and through the computer's own connection (accepted, without the
 *   server's proof: an older hook);
 * - 'denied': neither (the route answers 403).
 * Outside Docker, a connection from outside the loopback is always refused, with or without proof (the hook runs on the
 * same computer). In Docker every call needs the proof, also one through the container's loopback (the hook always runs
 * outside the container). The server's proof is only sent for a valid hook proof: never for just any nonce.
 */
export function verifyHookCall(req: IncomingMessage, res: ServerResponse, auth: CodexHookAuth): 'proof' | 'loopback' | 'denied' {
  const local = isLoopbackAddress(req.socket.remoteAddress);
  if (!local && !auth.inDocker) return 'denied';
  const nonce = req.headers[NONCE_HEADER];
  const proof = req.headers[PROOF_HEADER];
  if (auth.key && typeof nonce === 'string' && typeof proof === 'string' && auth.check(nonce, proof)) {
    res.setHeader(PROOF_HEADER, keyProof(auth.key, 'server', nonce));
    return 'proof';
  }
  return local && !auth.inDocker ? 'loopback' : 'denied';
}

export interface CodexHookEvent {
  /** Account computed by the hook (basename of CODEX_HOME). */
  account?: string;
  /** CODEX_HOME folder of the session, on the computer where the hook runs. */
  codexHome?: string;
  /** The hook's stdin (hook_event_name, session_id...). */
  event: Rec;
}

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

function shortStr(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined;
}

/** Body of POST /api/codex/events. Without `event` (an object with hook_event_name): 400. */
export function parseCodexEvent(raw: unknown): CodexHookEvent {
  const r = rec(raw);
  const event = rec(r?.event);
  if (!r || !event || typeof event.hook_event_name !== 'string') throw new HttpError(400, 'expected {account?, codexHome?, event: <JSON of the Codex hook>}');
  const out: CodexHookEvent = { event };
  const account = shortStr(r.account, 200);
  const codexHome = shortStr(r.codexHome, 4_096);
  if (account) out.account = account;
  if (codexHome) out.codexHome = codexHome;
  return out;
}

/**
 * Codex account of a hook event: the one of the CODEX_HOME folder it sent (by the host path, AccountInfo.configDir,
 * or by the one read by this process); otherwise the one it computed (the basename does not know about the
 * disambiguated ids, e.g. ".codex~2").
 */
export function codexAccountOf(entries: readonly AccountEntry[], account: string | undefined, codexHome: string | undefined): string | undefined {
  if (codexHome && isAbsolute(codexHome)) {
    const abs = resolve(codexHome);
    const e = entries.find((x) => resolve(x.detected.configDir) === abs || resolve(x.dir) === abs);
    if (e) return e.id;
  }
  return account;
}

/** Handles POST /api/codex/events (method, Host and verifyHookCall already checked). `ok` = the Codex source made use of the event. */
export async function handleCodexEvent(
  req: IncomingMessage,
  res: ServerResponse,
  deps: { live?: CodexLive; entries: () => readonly AccountEntry[] },
): Promise<void> {
  const body = parseCodexEvent(await readJson(req));
  let ok = false;
  if (deps.live) {
    try {
      ok = deps.live.applyHookEvent(codexAccountOf(deps.entries(), body.account, body.codexHome), body.event) === true;
    } catch (err) {
      log.warnOnce(`codex-event:${errMsg(err)}`, tr('Codex events: failed to apply an event ({0}).', [errMsg(err)]));
    }
  }
  sendJson(res, 200, { ok });
}
