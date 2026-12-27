// Bring-your-own matching endpoints: a Gradio app (a Space, or a notebook's share link)
// or any HTTP server that takes two images and answers with point correspondences
// (the contract below, implemented by server/minima). Plain fetch, so it runs in
// the align worker.
//
// The user's token goes only to the endpoint they configured (and, for a Space, to
// huggingface.co to look the Space up). It is never logged or stored by this module.
//
// Contract, version 1
//   Request: `source` (the map image) and `target` (reference imagery) as image files,
//   plus `options`, a JSON string: { "version": 1, "maxMatches": number }.
//     HTTP: POST multipart/form-data with those three fields; GET answers a health check.
//     Gradio (a Space, a share link or any Gradio server): endpoint "/match" with inputs
//     (source image, target image, options).
//   Response JSON:
//     { "version": 1, "provider": string,
//       "sourceSize": [w, h], "targetSize": [w, h],   // of the images as the server read them
//       "matches": [{ "source": [x, y], "target": [x, y], "confidence"?: 0..1 }] }
//   Coordinates are pixels of those images, pixel centers at integers (the top-left
//   pixel's center is (0, 0)), y down. Errors: HTTP status + { "error": message };
//   a Gradio app raises gr.Error(message).

import type { Correspondence } from './matching';

export type Transport = 'space' | 'http';

export interface RemoteConfig {
  transport: Transport;
  /** A Gradio app's URL (share link, Space) or a Space id ("owner/name"), or the HTTP endpoint's URL. */
  address: string;
  /** Hugging Face token or the endpoint's bearer token, if needed. */
  token?: string;
}

/** A failure explained for the user; anything else is turned into one by asRemoteError. */
class RemoteError extends Error {}

const CONTRACT_VERSION = 1;
const GRADIO_API = '/match';
/** Ceiling for one matching call, including a Space waking up and queueing. */
const CALL_TIMEOUT_MS = 6 * 60_000;
const WAKE_TIMEOUT_MS = 5 * 60_000;
const MAX_MATCHES = 20_000;
const SPACE_ID = /^[\w.-]+\/[\w.-]+$/;

export interface MatchCall {
  source: Blob;
  sourceSize: [number, number];
  target: Blob;
  targetSize: [number, number];
  maxMatches: number;
  onStage?: (stage: string) => void;
}

/** Send one image pair to the endpoint; matches in the coordinates of the images sent. */
export async function callRemote(config: RemoteConfig, call: MatchCall): Promise<Correspondence[]> {
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  try {
    const raw = config.transport === 'space' ? await callSpace(config, call, signal) : await callHttp(config, call, signal);
    return parseResponse(raw, call.sourceSize, call.targetSize);
  } catch (err) {
    throw asRemoteError(err, signal);
  }
}

/** Check that the endpoint is reachable and speaks the contract; returns a short description. */
export async function testRemote(config: RemoteConfig): Promise<string> {
  const signal = AbortSignal.timeout(WAKE_TIMEOUT_MS);
  try {
    if (config.transport === 'space') {
      const root = await spaceRoot(config, signal, () => {});
      const info = await getJson(`${root}/gradio_api/info`, headers(config.token), signal);
      const named = (info as { named_endpoints?: Record<string, unknown> }).named_endpoints ?? {};
      if (!(GRADIO_API in named)) throw new RemoteError(`This Gradio app has no “${GRADIO_API}” API, so it isn’t a LAP matcher.`);
      return `Connected to ${new URL(root).host}.`;
    }
    const body = (await getJson(httpUrl(config), headers(config.token), signal)) as { version?: number; provider?: string };
    if (body.version !== CONTRACT_VERSION) throw new RemoteError('The endpoint answered, but not with the LAP matching contract (version 1).');
    return `Connected: ${body.provider ?? 'unnamed matcher'}.`;
  } catch (err) {
    throw asRemoteError(err, signal);
  }
}

/** Where requests go, for telling the user what is uploaded where. */
export function remoteHost(config: RemoteConfig): string {
  const a = config.address.trim();
  if (config.transport === 'space' && SPACE_ID.test(a)) return `the Hugging Face Space ${a}`;
  try {
    return new URL(a).host;
  } catch {
    return a || 'the endpoint';
  }
}

// ---------- HTTP ----------

function httpUrl(config: RemoteConfig) {
  let url: URL;
  try {
    url = new URL(config.address.trim());
  } catch {
    throw new RemoteError('The endpoint address isn’t a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RemoteError('The endpoint must be an http(s) URL.');
  return url.toString();
}

async function callHttp(config: RemoteConfig, call: MatchCall, signal: AbortSignal): Promise<unknown> {
  const form = new FormData();
  form.append('source', call.source, 'source.jpg');
  form.append('target', call.target, 'target.jpg');
  form.append('options', JSON.stringify({ version: CONTRACT_VERSION, maxMatches: call.maxMatches }));
  call.onStage?.('Matching on the endpoint…');
  const res = await fetch(httpUrl(config), { method: 'POST', body: form, headers: headers(config.token), signal });
  return readJson(res);
}

// ---------- Gradio app: Space, share link or self-hosted (Gradio's HTTP API) ----------

async function callSpace(config: RemoteConfig, call: MatchCall, signal: AbortSignal): Promise<unknown> {
  const root = await spaceRoot(config, signal, call.onStage);
  const auth = headers(config.token);

  call.onStage?.('Uploading…');
  const form = new FormData();
  form.append('files', call.source, 'source.jpg');
  form.append('files', call.target, 'target.jpg');
  const paths = await readJson(await fetch(`${root}/gradio_api/upload`, { method: 'POST', body: form, headers: auth, signal }));
  if (!Array.isArray(paths) || paths.length !== 2 || !paths.every((p) => typeof p === 'string')) {
    throw new RemoteError('The matcher didn’t accept the upload.');
  }
  const file = (path: string) => ({ path, meta: { _type: 'gradio.FileData' } });

  // Gradio's queue protocol, as @gradio/client uses: unlike /call, it reports gr.Error
  // messages (such as ZeroGPU's quota errors) and the queue position.
  const app = (await getJson(`${root}/config`, auth, signal)) as { dependencies?: { id?: number; api_name?: string | null }[] };
  const deps = app.dependencies ?? [];
  const at = deps.findIndex((d) => d.api_name === GRADIO_API.slice(1));
  if (at < 0) throw new RemoteError(`This Gradio app has no “${GRADIO_API}” API, so it isn’t a LAP matcher.`);
  // Not crypto.randomUUID(): that exists only on secure pages (https or localhost).
  const session = Math.random().toString(36).slice(2, 14);
  await readJson(
    await fetch(`${root}/gradio_api/queue/join`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: [file(paths[0]), file(paths[1]), JSON.stringify({ version: CONTRACT_VERSION, maxMatches: call.maxMatches })],
        fn_index: deps[at].id ?? at,
        event_data: null,
        trigger_id: null,
        session_hash: session,
      }),
      signal,
    }),
  );

  const res = await fetch(`${root}/gradio_api/queue/data?session_hash=${session}`, { headers: auth, signal });
  if (!res.ok) await readJson(res); // throws with the status's meaning
  if (!res.body) throw new RemoteError('The matcher sent no result stream.');
  call.onStage?.('Waiting for the matcher…');
  for await (const data of serverEvents(res.body)) {
    let m: QueueMessage;
    try {
      m = JSON.parse(data);
    } catch {
      continue;
    }
    switch (m.msg) {
      case 'estimation':
        call.onStage?.(m.rank ? `In the matcher’s queue (${m.rank} ahead)…` : 'Waiting for the matcher…');
        break;
      case 'process_starts':
        call.onStage?.('Matching…');
        break;
      case 'process_completed': {
        if (!m.success || m.output?.error !== undefined) throw gradioError(m.output?.error ?? null);
        // One output: the response JSON, as a JSON component value or a string.
        const value = m.output?.data?.[0];
        return typeof value === 'string' ? JSON.parse(value) : value;
      }
      case 'unexpected_error':
        throw gradioError(m.message ?? null);
      case 'close_stream':
        throw new RemoteError('The matcher closed the connection before answering.');
    }
  }
  throw new RemoteError('The connection to the matcher closed before it answered.');
}

interface QueueMessage {
  msg: string;
  rank?: number;
  success?: boolean;
  message?: string;
  output?: { data?: unknown[]; error?: string | null };
}

/** The Space's server URL, waking the Space if it is asleep. */
async function spaceRoot(config: RemoteConfig, signal: AbortSignal, onStage?: (s: string) => void): Promise<string> {
  const a = config.address.trim().replace(/\/+$/, '');
  if (!a) throw new RemoteError('Enter the share link, or a Space as owner/name.');
  const auth = headers(config.token);
  let id: string | undefined;
  let root: string;
  if (SPACE_ID.test(a)) {
    id = a;
    const res = await fetch(`https://huggingface.co/api/spaces/${a}/host`, { headers: auth, signal });
    if (res.status === 401 || res.status === 404) {
      throw new RemoteError(
        config.token ? `Space “${a}” wasn’t found, or this token can’t see it.` : `Space “${a}” wasn’t found. If it’s private, add a token.`,
      );
    }
    const host = ((await readJson(res)) as { host?: string }).host;
    if (!host) throw new RemoteError('Hugging Face didn’t return the Space’s address.');
    root = host.replace(/\/+$/, '');
  } else {
    let url: URL;
    try {
      url = new URL(a);
    } catch {
      throw new RemoteError('Enter a share link or Gradio app URL, or a Space as owner/name.');
    }
    // huggingface.co/spaces/owner/name → the Space id, so it can be looked up and woken.
    const m = url.hostname === 'huggingface.co' && url.pathname.match(/^\/spaces\/([\w.-]+\/[\w.-]+)/);
    if (m) return spaceRoot({ ...config, address: m[1] }, signal, onStage);
    root = url.origin;
  }
  if (id) await wake(id, root, auth, signal, onStage);
  return root;
}

/** Wait for a sleeping or building Space; fail fast on paused or broken ones. */
async function wake(id: string, root: string, auth: Record<string, string>, signal: AbortSignal, onStage?: (s: string) => void) {
  const deadline = Date.now() + WAKE_TIMEOUT_MS;
  let poked = false;
  while (Date.now() < deadline) {
    const res = await fetch(`https://huggingface.co/api/spaces/${id}/runtime`, { headers: auth, signal });
    if (!res.ok) return; // status unknown: just try the call
    const stage = ((await res.json()) as { stage?: string }).stage ?? '';
    // RUNNING_BUILDING / RUNNING_APP_STARTING: the old version still serves.
    if (stage.startsWith('RUNNING')) return;
    switch (stage) {
      case 'PAUSED':
        throw new RemoteError('This Space is paused by its owner. Restart it on Hugging Face.');
      case 'RUNTIME_ERROR':
      case 'BUILD_ERROR':
      case 'CONFIG_ERROR':
        throw new RemoteError(`The Space has a ${stage.toLowerCase().replace('_', ' ')}. Check its logs on Hugging Face.`);
      case 'NO_APP_FILE':
        throw new RemoteError('The Space has no app yet.');
    }
    onStage?.(stage === 'BUILDING' || stage === 'APP_STARTING' ? 'Space is starting…' : 'Waking the Space…');
    if (!poked) {
      // Any request to the Space wakes it.
      poked = true;
      fetch(`${root}/gradio_api/info`, { headers: auth, signal }).catch(() => {});
    }
    await sleep(3000, signal);
  }
  throw new RemoteError('The Space took too long to wake up. Try again in a minute.');
}

/** The data of each event in a server-sent event stream. */
async function* serverEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, end);
      buf = buf.slice(end).replace(/^\r?\n\r?\n/, '');
      const data: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      yield data.join('\n');
    }
  }
}

function gradioError(error: string | null): RemoteError {
  const message = (error ?? '').trim();
  if (/quota|exceeded.*gpu|gpu.*limit/i.test(message)) {
    return new RemoteError(`The Space is out of GPU quota: ${message}`);
  }
  if (/token is required|unauthori[sz]ed/i.test(message)) return new RemoteError('The matcher wants a token: copy it from where you started the matcher.');
  if (/queue is full|too many/i.test(message)) return new RemoteError('The matcher is busy. Try again shortly.');
  return new RemoteError(message ? `The matcher reported: ${message}` : 'The matcher failed. Its log (the notebook’s output, or the Space’s logs) may say why.');
}

// ---------- shared ----------

function headers(token?: string): Record<string, string> {
  const t = token?.trim();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

async function getJson(url: string, h: Record<string, string>, signal: AbortSignal) {
  return readJson(await fetch(url, { headers: h, signal }));
}

/** The body as JSON, or a RemoteError explaining the status. */
async function readJson(res: Response): Promise<unknown> {
  if (res.ok) {
    try {
      return await res.json();
    } catch {
      throw new RemoteError('The endpoint answered with something other than JSON.');
    }
  }
  let detail = '';
  try {
    const body = await res.text();
    detail = (JSON.parse(body) as { error?: string; detail?: string }).error ?? '';
    if (!detail) detail = body.slice(0, 200);
  } catch {
    // keep the status alone
  }
  const s = res.status;
  if (s === 401 || s === 403) throw new RemoteError('The endpoint refused the token (check it, and that it can access this endpoint).');
  if (s === 404) throw new RemoteError('The endpoint wasn’t found at that address.');
  if (s === 429) throw new RemoteError(`Rate limit or quota reached${detail ? `: ${detail}` : ''}. Try again later.`);
  if (s === 503) throw new RemoteError('The endpoint is unavailable or starting. Try again in a minute.');
  throw new RemoteError(`The endpoint failed (HTTP ${s})${detail ? `: ${detail}` : ''}.`);
}

function parseResponse(raw: unknown, sent: [number, number], sentTarget: [number, number]): Correspondence[] {
  const r = raw as { version?: number; matches?: unknown; sourceSize?: unknown; targetSize?: unknown };
  if (!r || typeof r !== 'object' || !Array.isArray(r.matches)) throw new RemoteError('The endpoint’s answer has no matches list.');
  if (r.version !== undefined && r.version !== CONTRACT_VERSION) throw new RemoteError(`The endpoint speaks contract version ${r.version}; this app needs ${CONTRACT_VERSION}.`);
  // If the server read the images at another size, scale its coordinates back to ours.
  const scale = (declared: unknown, actual: [number, number]): [number, number] => {
    const d = declared as number[] | undefined;
    return Array.isArray(d) && d.length === 2 && d[0] > 0 && d[1] > 0
      ? [actual[0] / d[0], actual[1] / d[1]]
      : [1, 1];
  };
  const [ssx, ssy] = scale(r.sourceSize, sent);
  const [tsx, tsy] = scale(r.targetSize, sentTarget);
  // Pixel centers at integers on both sides, so scaling is about the -0.5 edge.
  const at = (p: number, s: number) => (p + 0.5) * s - 0.5;
  const matches: Correspondence[] = [];
  for (const m of r.matches.slice(0, MAX_MATCHES) as { source?: unknown; target?: unknown }[]) {
    const s = m?.source as number[] | undefined;
    const t = m?.target as number[] | undefined;
    if (!Array.isArray(s) || !Array.isArray(t)) continue;
    matches.push({ source: [at(+s[0], ssx), at(+s[1], ssy)], target: [at(+t[0], tsx), at(+t[1], tsy)] });
  }
  return matches;
}

function asRemoteError(err: unknown, signal: AbortSignal): RemoteError {
  if (err instanceof RemoteError) return err;
  if ((err as Error)?.name === 'TimeoutError' || (signal.aborted && (signal.reason as Error)?.name === 'TimeoutError')) {
    return new RemoteError('The endpoint took too long to answer.');
  }
  if ((err as Error)?.name === 'AbortError') return new RemoteError('Canceled.');
  // fetch rejects with a bare TypeError for offline, DNS, TLS and CORS failures alike
  // (Chrome "Failed to fetch", Firefox "NetworkError…", Safari "Load failed"). Anything
  // else is a bug here or a malformed answer: report it as it is, not as a network error.
  const message = (err as Error)?.message ?? String(err);
  if (!(err instanceof TypeError) || !/fetch|network|load failed/i.test(message)) {
    return new RemoteError(`Remote matching failed: ${message}`);
  }
  return new RemoteError(
    navigator.onLine !== false
      ? 'Couldn’t reach the endpoint. Check the address, and that it allows requests from this site (CORS).'
      : 'You’re offline; a remote matcher needs a connection.',
  );
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}
