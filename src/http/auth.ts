import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { OAuth2Client, type LoginTicket } from 'google-auth-library';
import { config } from '../config.js';

interface SessionUser {
  email: string;
  name: string | null;
  picture: string | null;
}

declare module '@fastify/secure-session' {
  interface SessionData {
    user: SessionUser;
    oauthState: string;
    codeVerifier: string;
    // Where to land after login, set when an auth-gated link (e.g. the Discord
    // download link) was opened while logged out.
    returnTo: string;
  }
}

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64url');
}

function generateCodeVerifier(): string {
  return base64UrlEncode(randomBytes(32));
}

function codeChallenge(verifier: string): string {
  return base64UrlEncode(createHash('sha256').update(verifier).digest());
}

// Only same-site absolute paths: anything else (a full URL, `//host`, a
// backslash trick) would turn the login redirect into an open redirect.
// Control characters are refused outright because browsers drop tabs and
// newlines while parsing, so "/<tab>/host" is followed as "//host". The final
// origin check uses the same URL parsing rules a browser does.
function safeReturnPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  const base = 'http://internal.invalid';
  if (!URL.canParse(value, base) || new URL(value, base).origin !== base) return null;
  return value;
}

export async function registerAuth(app: FastifyInstance): Promise<void> {
  app.get('/auth/google', async (request, reply) => {
    const next = safeReturnPath((request.query as { next?: string }).next);
    // Always written (possibly cleared) so a stale value from an abandoned
    // earlier attempt cannot redirect a later plain login.
    request.session.set('returnTo', next ?? undefined);
    const state = base64UrlEncode(randomBytes(32));
    const codeVerifier = generateCodeVerifier();

    request.session.set('oauthState', state);
    request.session.set('codeVerifier', codeVerifier);

    const redirectUri = `${config.publicBase}/auth/google/callback`;
    const params = new URLSearchParams({
      client_id: config.googleClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: codeChallenge(codeVerifier),
      code_challenge_method: 'S256',
    });

    return reply.redirect(`${GOOGLE_AUTH_URL}?${params.toString()}`);
  });

  app.get('/auth/google/callback', async (request, reply) => {
    const { code, state } = request.query as { code?: string; state?: string };
    const storedState = request.session.get('oauthState');
    const codeVerifier = request.session.get('codeVerifier');

    if (!code || !state || state !== storedState || !codeVerifier) {
      app.log.warn('OAuth callback failed state/verifier validation');
      return reply.code(400).send('Invalid OAuth callback');
    }

    const redirectUri = `${config.publicBase}/auth/google/callback`;

    let tokenResponse: Response;
    try {
      tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: config.googleClientId,
          client_secret: config.googleClientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code_verifier: codeVerifier,
        }),
      });
    } catch (err) {
      app.log.error({ err }, 'Failed to contact Google token endpoint');
      return reply.code(502).send('OAuth token exchange failed');
    }

    if (!tokenResponse.ok) {
      const text = await tokenResponse.text();
      app.log.warn({ status: tokenResponse.status, body: text }, 'Google token endpoint error');
      return reply.code(502).send('OAuth token exchange failed');
    }

    const tokenData = (await tokenResponse.json()) as {
      id_token?: string;
      access_token?: string;
    };

    if (!tokenData.id_token) {
      app.log.warn('Google token response missing id_token');
      return reply.code(502).send('OAuth token exchange failed');
    }

    const oauthClient = new OAuth2Client(config.googleClientId);
    let payload: ReturnType<LoginTicket['getPayload']>;
    try {
      const ticket = await oauthClient.verifyIdToken({
        idToken: tokenData.id_token,
        audience: config.googleClientId,
      });
      payload = ticket.getPayload();
    } catch (err) {
      app.log.error({ err }, 'Failed to verify Google ID token');
      return reply.code(502).send('OAuth token verification failed');
    }

    if (!payload?.email_verified || !payload.email) {
      return reply.code(403).send('Google account email is not verified');
    }

    const email = payload.email.toLowerCase();
    if (!config.allowedEmails.includes(email)) {
      app.log.warn({ email }, 'Google login rejected: email not in ALLOWED_EMAILS');
      return reply.code(403).send('This account is not authorized to access this application');
    }

    request.session.set('user', {
      email,
      name: payload.name ?? null,
      picture: payload.picture ?? null,
    });

    // One-shot: consumed here so a later plain login doesn't replay it.
    const returnTo = request.session.get('returnTo');
    request.session.set('returnTo', undefined);
    return reply.redirect(safeReturnPath(returnTo) ?? '/admin/');
  });

  app.get('/auth/me', async (request, reply) => {
    const user = request.session.get('user');
    if (!user) {
      return reply.code(401).send({ authenticated: false });
    }
    return { authenticated: true, user };
  });

  app.post('/auth/logout', async (request, reply) => {
    request.session.delete();
    return reply.send({ success: true });
  });
}

export async function verifySession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = request.session.get('user');
  if (!user) {
    // A person following a link (the Discord download link) sends a browser
    // navigation, which accepts HTML; the admin UI's fetch calls do not. Send
    // the former to log in and then back to the same URL, and keep the JSON
    // 401 for the latter, which the UI relies on to show its own login screen.
    if (request.method === 'GET' && request.headers.accept?.includes('text/html')) {
      await reply.redirect(`/auth/google?next=${encodeURIComponent(request.url)}`);
      return;
    }
    await reply.code(401).send({ error: 'Unauthorized' });
  }
}
