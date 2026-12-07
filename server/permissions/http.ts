// /api/permissions routes (answering from the office). The lock (local bind + local Host) was already checked
// in http/app.ts; the guard (http/guard.ts) already required JSON and local Origin on the POSTs (against CSRF).
//
//   POST /api/permissions                 (hook)    registers the request: 201 {id, expiresAt} or 200 {skip}
//                                                   (the Codex hook also sends provider: "codex", account and codexHome)
//   GET  /api/permissions/:id/wait        (hook)    long-poll: {status: pending | decided | released}
//   GET  /api/permissions/:id             (page)    detail with the arguments (command, diff...)
//   POST /api/permissions/:id/decision    (page)    {behavior: allow | deny | terminal | answer, message?, answers?, ...}
//
// The Codex hook's calls (registering with provider "codex" and waiting for the requests it registered) go through the
// hook's guard (verifyHookCall, codex/http.ts): outside Docker through the loopback, and in Docker always with the
// nonce and the proof of the hook's local key (otherwise 403, with no effect at all); with the proof, the answer
// carries the server's, without which the hook decides nothing. The Claude hook's calls never: they keep the usual lock.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type CodexHookAuth, verifyHookCall } from '../codex/http';
import { HttpError, readJson, sendJson } from '../http/app';
import { InvalidRequest, parseDecision, WAIT_MAX_MS, type PermissionRegistry } from './registry';
import { tr } from '../../shared/i18n';

const ITEM = /^\/api\/permissions\/([^/]+)(?:\/(wait|decision))?$/;
/** Without the process's guard: only the loopback outside Docker (no key, no proof counts). */
const LOOPBACK_ONLY: CodexHookAuth = { key: undefined, check: () => false, inDocker: false };
/** Ids of the Codex hook remembered, well above MAX_PENDING: the oldest that leaves no longer waits for anything. */
const CODEX_IDS_MAX = 1_024;

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('Allow', allow);
  sendJson(res, 405, { error: tr('method not allowed') });
}

function fail(res: ServerResponse, err: unknown): void {
  if (res.headersSent) return void res.destroy();
  if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
  else if (err instanceof InvalidRequest) sendJson(res, 400, { error: err.message });
  else sendJson(res, 500, { error: tr('internal error') });
}

/** Wait time requested in `?timeout=` (seconds), capped at WAIT_MAX_MS. */
export function waitMs(url: URL): number {
  const raw = Number(url.searchParams.get('timeout'));
  if (!Number.isFinite(raw) || raw <= 0) return WAIT_MAX_MS;
  return Math.min(WAIT_MAX_MS, Math.max(50, raw * 1_000));
}

export function createPermissionRoutes(
  registry: PermissionRegistry,
): (req: IncomingMessage, res: ServerResponse, path: string, codexHook?: CodexHookAuth) => void {
  /**
   * Requests the Codex hook registered: waiting for them goes through the same guard. The registry can't tell: the
   * detail is gone as soon as there is a decision, precisely the answer that needs the proof.
   */
  const codexIds = new Set<string>();

  /** A Codex hook call: false = refused (already answered 403). With the proof, the answer already carries the server's. */
  const codexAllowed = (req: IncomingMessage, res: ServerResponse, codexHook: CodexHookAuth | undefined): boolean => {
    if (verifyHookCall(req, res, codexHook ?? LOOPBACK_ONLY) !== 'denied') return true;
    sendJson(res, 403, { error: tr("Codex hook requests are only accepted from the computer running Habblaud (in Docker, with the hook key's proof)") });
    return false;
  };

  const register = async (req: IncomingMessage, res: ServerResponse, codexHook: CodexHookAuth | undefined) => {
    const body = await readJson(req);
    const codex = !!body && typeof body === 'object' && (body as { provider?: unknown }).provider === 'codex';
    if (codex && !codexAllowed(req, res, codexHook)) return;
    const r = registry.register(body);
    if ('skip' in r) return sendJson(res, 200, { skip: r.skip });
    if (codex) {
      codexIds.add(r.id);
      if (codexIds.size > CODEX_IDS_MAX) codexIds.delete(codexIds.values().next().value!);
    }
    sendJson(res, 201, r);
  };

  const wait = (req: IncomingMessage, res: ServerResponse, id: string, codexHook: CodexHookAuth | undefined) => {
    if (codexIds.has(id) && !codexAllowed(req, res, codexHook)) return;
    const w = registry.wait(id, waitMs(new URL(req.url ?? '/', 'http://localhost')));
    if (!w) {
      codexIds.delete(id);
      return sendJson(res, 404, { error: tr('unknown request') });
    }
    req.socket.setTimeout(0);
    // Connection closed before the answer (the hook died or gave up): drops the wait.
    res.on('close', () => {
      if (!res.writableEnded) w.cancel();
    });
    w.result.then(
      (result) => {
        if (result.status !== 'pending') codexIds.delete(id);
        if (!res.destroyed && !res.writableEnded) sendJson(res, 200, result);
      },
      (err) => fail(res, err),
    );
  };

  const decide = async (req: IncomingMessage, res: ServerResponse, id: string) => {
    const d = parseDecision(await readJson(req));
    if (!d) {
      throw new HttpError(400, 'expected {behavior: "allow" | "deny" | "terminal", message?, interrupt?, suggestion?} or {behavior: "answer", answers: [{question, options?, other?}]}');
    }
    switch (registry.decide(id, d)) {
      case 'ok':
        return sendJson(res, 200, { ok: true });
      case 'not-found':
        return sendJson(res, 404, { error: tr('unknown request: already answered, expired, or answered in the terminal') });
      case 'conflict':
        return sendJson(res, 409, { error: tr('this request has already been answered') });
      case 'invalid':
        return sendJson(res, 400, { error: tr('unknown rule suggestion for this request') });
      case 'invalid-answer':
        return sendJson(res, 400, { error: tr('response doesn\'t fit this request: questions are answered with "answer" (each question once, with its own options); other requests, with "allow" or "deny"') });
      case 'unsupported':
        return sendJson(res, 400, { error: tr('Codex doesn\'t accept interrupting or "always allow" from Habblaud: approve, deny (with a reason, if you want) or answer in the terminal') });
    }
  };

  return (req, res, path, codexHook) => {
    const method = req.method ?? 'GET';
    if (path === '/api/permissions') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      register(req, res, codexHook).catch((err) => fail(res, err));
      return;
    }
    const m = ITEM.exec(path);
    if (!m) return sendJson(res, 404, { error: tr('unknown route') });
    let id: string;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      return sendJson(res, 400, { error: tr('invalid id') });
    }
    if (m[2] === 'wait') {
      if (method !== 'GET') return methodNotAllowed(res, 'GET');
      return wait(req, res, id, codexHook);
    }
    if (m[2] === 'decision') {
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      decide(req, res, id).catch((err) => fail(res, err));
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET');
    const detail = registry.detail(id);
    if (detail) sendJson(res, 200, detail);
    else sendJson(res, 404, { error: tr('unknown request') });
  };
}
