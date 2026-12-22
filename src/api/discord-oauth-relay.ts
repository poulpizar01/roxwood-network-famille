import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

type Flow = 'connexion' | 'verification';
type Relay = { origin: string; site: string; secret: string };
type Attempt = { state: string; verifier: string; context: string; expires: number };

export const relayCookie = { httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/' };
export const relayHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
export const oauthTtlMs = 600_000;

const nonce = () => randomBytes(32).toString('base64url');
function validNonce(value: unknown): value is string {
  return typeof value === 'string' && value.length === 43 && !/[^A-Za-z0-9_-]/.test(value);
}

export function relayConfig(env: NodeJS.ProcessEnv, siteUrl: string): Relay | null {
  const url = env.DISCORD_OAUTH_RELAY_URL?.trim();
  const site = env.DISCORD_OAUTH_RELAY_SITE?.trim();
  const secret = env.DISCORD_OAUTH_RELAY_SECRET?.trim();
  if (!url && !site && !secret) return null;
  let origin = '';
  try { origin = new URL(url ?? '').origin; } catch { /* signalé par la validation ci-dessous */ }
  if (!origin.startsWith('https://') || (url !== origin && url !== origin + '/')
      || !site || site.length > 63 || !/^[a-z0-9]/.test(site) || /[^a-z0-9-]/.test(site) || !validNonce(secret)) {
    throw new Error('Relais Discord : compléter URL HTTPS, identifiant du site et secret base64url.');
  }
  if (!siteUrl.startsWith('https://')) throw new Error('Le relais Discord exige un site accessible en HTTPS.');
  return { origin, site, secret };
}

export function newRelayAttempt(context: string): Attempt {
  return { state: nonce(), verifier: nonce(), context, expires: Date.now() + oauthTtlMs };
}

function signature(relay: Relay, flow: Flow, payload: string) {
  return createHmac('sha256', relay.secret).update('fbfa-oauth:' + flow + ':' + payload).digest();
}

export function sealRelayAttempt(relay: Relay, flow: Flow, attempt: Attempt): string {
  const payload = Buffer.from(JSON.stringify(attempt)).toString('base64url');
  return payload + '.' + signature(relay, flow, payload).toString('base64url');
}

export function readRelayAttempt(relay: Relay, flow: Flow, value?: string): Attempt | null {
  if (!value || value.length > 3500) return null;
  const [payload, mac, extra] = value.split('.');
  if (!payload || !validNonce(mac) || extra !== undefined) return null;
  const actual = Buffer.from(mac, 'base64url');
  if (!timingSafeEqual(actual, signature(relay, flow, payload))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<Attempt> | null;
    if (!data || !validNonce(data.state) || !validNonce(data.verifier)
        || typeof data.expires !== 'number' || !Number.isSafeInteger(data.expires) || data.expires <= Date.now()
        || typeof data.context !== 'string') return null;
    return { state: data.state, verifier: data.verifier, context: data.context, expires: data.expires };
  } catch {
    return null;
  }
}

export function readRelayCookie(header: string | undefined, name: string): string | undefined {
  const prefix = name + '=';
  const matches = header?.split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  if (matches?.length === 1) return matches[0].slice(prefix.length);
}

async function relayPost(relay: Relay, path: string, values: object): Promise<Response> {
  return fetch(relay.origin + path, {
    method: 'POST',
    headers: {
      'X-Relay-Site': relay.site,
      Authorization: 'Bearer ' + relay.secret,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(values),
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
}

function callbackUri(relay: Relay, flow: Flow) {
  return relay.origin + '/discord/' + flow + '/callback';
}

export async function registerRelayAttempt(relay: Relay, flow: Flow, attempt: Attempt) {
  const response = await relayPost(relay, '/v1/attempts', { flow, state: attempt.state });
  if (response.status !== 201) throw new Error('Impossible de démarrer la connexion avec le relais Discord.');
  const data = await response.json() as { redirect_uri?: unknown };
  const expected = callbackUri(relay, flow);
  if (data?.redirect_uri !== expected) throw new Error('Adresse de retour du relais Discord invalide.');
  return {
    redirect_uri: expected,
    state: attempt.state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
  };
}

type RelayReceipt = { cancelled: true } | { code: string; redirectUri: string; verifier: string };

export async function redeemRelayTicket(relay: Relay, flow: Flow, attempt: Attempt, ticket: unknown): Promise<RelayReceipt | null> {
  if (!validNonce(ticket)) return null;
  const response = await relayPost(relay, '/v1/tickets/redeem', { flow, state: attempt.state, ticket });
  if (!response.ok) return null;
  const data = await response.json() as { code?: unknown; error?: unknown; redirect_uri?: unknown };
  const redirectUri = callbackUri(relay, flow);
  if (data?.redirect_uri !== redirectUri) return null;
  if (data.error === 'access_denied') return { cancelled: true as const };
  if (typeof data.code !== 'string' || !data.code || data.error !== undefined) return null;
  return { code: data.code, redirectUri, verifier: attempt.verifier };
}
