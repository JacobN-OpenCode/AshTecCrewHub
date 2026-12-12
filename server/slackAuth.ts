/**
 * Sign in with Slack (Jacob's idea, Dec 2026): a second door into the hub, next
 * to the emailed magic link.
 *
 * Why a second door rather than a replacement: staff, parents and anyone not in
 * the Slack workspace still need the email link, and a Slack outage must never
 * lock the whole crew out. So this is additive.
 *
 * How it works:
 *   1. /api/auth/slack/start  -> redirect to Slack with a state cookie.
 *   2. Slack sends the browser back to /api/auth/slack/callback with ?code.
 *   3. We swap the code for the *user* token (identity.basic/email/avatar), call
 *      users.identity, then only sign in an address that is already on the crew
 *      list. Nobody can create an account by signing in with Slack.
 *
 * Activated by env: SLACK_CLIENT_ID and SLACK_CLIENT_SECRET. Optionally
 * SLACK_TEAM_ID pins the workspace (ashtec.slack.com); without it the crew-list
 * match is the gate, and the team id is logged so it can be pinned afterwards.
 *
 * The route names and cookie are deliberately not under /api/ in the browser:
 * everything here is a full-page redirect, so it works with JavaScript off.
 */

import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import { db } from './db/index.js';
import { createSession, getRealSessionUser, setSessionCookie } from './auth.js';
import { storeSlackLink, syncMemberToSlack } from './slackProfile.js';

const STATE_COOKIE = 'crew_slack_state';
/**
 * Only the profile-write scope is requested from the *user*. Slack rejects
 * `identity.*` when it is mixed with other user scopes, so identity is resolved
 * with the bot token (users.info) instead. That also means one OAuth request
 * rather than two.
 */
const USER_SCOPES = 'users.profile:write';
const SLACK_AUTHORIZE = 'https://slack.com/oauth/v2/authorize';
const SLACK_ACCESS = 'https://slack.com/api/oauth.v2.access';
const SLACK_API = 'https://slack.com/api';

const appUrl = () => (process.env.APP_URL ?? 'http://localhost:8080').replace(/\/$/, '');
const redirectUri = () => `${appUrl()}/api/auth/slack/callback`;

/** True when an admin has put the Slack app's credentials on the server. */
export const slackSignInEnabled = () =>
  !!(process.env.SLACK_CLIENT_ID?.trim() && process.env.SLACK_CLIENT_SECRET?.trim());

/** Only ever redirect within this site. Same rule as the magic-link `next`. */
const safeNext = (raw: unknown): string => {
  const s = String(raw ?? '');
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\') ? s.slice(0, 300) : '/';
};

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · AshTec Crew Hub</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300..800&display=swap" rel="stylesheet">
<style>
  /* Deliberately the same palette as the crew hub: cream page, white card,
     hairline border, amber action. A Slack error should not look like a
     different website. */
  :root {
    color-scheme: light;
    --bg: hsl(40 20% 98%);
    --card: #fff;
    --ink: hsl(230 20% 10%);
    --muted: hsl(230 8% 42%);
    --line: hsl(40 10% 86%);
    --primary: hsl(36 95% 50%);
    --primary-ink: hsl(230 30% 8%);
    --radius: 12px;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    background: var(--bg); color: var(--ink);
    font: 16px/1.55 'Outfit', system-ui, -apple-system, 'Segoe UI', sans-serif;
  }
  main {
    max-width: 34rem; width: 100%; background: var(--card);
    border: 1px solid var(--line); border-radius: var(--radius);
    padding: 28px; box-shadow: 0 1px 2px rgb(0 0 0 / 0.04);
  }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; }
  .brand-mark {
    width: 34px; height: 34px; border-radius: 10px; display: grid; place-items: center;
    background: hsl(36 90% 94%); color: hsl(30 80% 25%); font-weight: 700;
  }
  .brand-name { font-weight: 650; letter-spacing: -0.01em; }
  h1 { font-size: 1.35rem; margin: 0 0 10px; letter-spacing: -0.01em; }
  p { margin: 0 0 12px; color: var(--muted); }
  strong { color: var(--ink); font-weight: 650; }
  a.btn {
    display: inline-block; margin-top: 8px; padding: 10px 16px; border-radius: 999px;
    background: var(--primary); color: var(--primary-ink); text-decoration: none; font-weight: 600;
  }
  a.btn:hover { filter: brightness(0.96); }
  a.plain { color: var(--muted); text-decoration: underline; }
</style></head>
<body><main>
  <div class="brand">
    <span class="brand-mark" aria-hidden="true">A</span>
    <span class="brand-name">AshTec Crew Hub</span>
  </div>
  ${body}
  <p style="margin-top:18px"><a class="btn" href="/signin">Back to sign in</a></p>
</main></body></html>`;

async function postForm(url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(8000),
  });
  return (await res.json()) as Record<string, unknown>;
}

async function getJson(url: string, token: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  return (await res.json()) as Record<string, unknown>;
}

/**
 * The crew member behind a Slack address, primary or alternate. Preview rows are
 * refused: they are pretend people and must never hold a real session.
 */
async function memberForEmail(email: string) {
  const { rows } = await db().query(
    `SELECT "id", "schoolEmail", "firstName", "lastName", "isPreviewAccount"
       FROM "CrewMembers"
      WHERE lower("schoolEmail") = lower($1)
         OR EXISTS (
           SELECT 1 FROM unnest(string_to_array(COALESCE("alternateEmails", ''), ',')) AS alt
            WHERE lower(btrim(alt)) = lower($1)
         )
      LIMIT 1`,
    [email],
  );
  const row = rows[0];
  if (!row || row.isPreviewAccount) return null;
  return row;
}

export function registerSlackAuth(app: Express): void {
  // The login screen asks once so it can hide the button when it is not set up.
  app.get('/api/auth/slack/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ enabled: slackSignInEnabled() });
  });

  app.get('/api/auth/slack/start', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!slackSignInEnabled()) {
      return res.status(503).type('html').send(page(
        'Slack sign-in is off',
        '<h1>Slack sign-in is not set up yet</h1>' +
        '<p>Use your school email to get a sign-in link instead.</p>',
      ));
    }
    const mode = req.query.mode === 'link' ? 'link' : 'login';
    // Linking is a Settings action: you must already be signed in to the hub,
    // because the Slack account's address is usually NOT the platform address,
    // so there is nothing to match on.
    if (mode === 'link' && !(await getRealSessionUser(req))) {
      return res.redirect(303, '/signin');
    }
    const next = safeNext(req.query.callbackURL ?? (mode === 'link' ? '/profile?slack=linked' : '/'));
    // The state ties the callback to this browser, so a link someone else
    // started cannot be completed here.
    const state = crypto.randomBytes(24).toString('base64url');
    res.cookie(STATE_COOKIE, JSON.stringify({ state, next, mode }), {
      httpOnly: true,
      sameSite: 'lax',
      secure: appUrl().startsWith('https://'),
      path: '/api/auth/slack',
      maxAge: 10 * 60 * 1000,
    });
    const url = new URL(SLACK_AUTHORIZE);
    url.searchParams.set('client_id', process.env.SLACK_CLIENT_ID!.trim());
    url.searchParams.set('user_scope', USER_SCOPES);
    url.searchParams.set('redirect_uri', redirectUri());
    url.searchParams.set('state', state);
    res.redirect(303, url.toString());
  });

  app.get('/api/auth/slack/callback', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const fail = (title: string, message: string) => res.status(400).type('html').send(page(title, `<h1>${title}</h1><p>${message}</p>`));

    // Read and burn the state cookie first: every path below is single-use.
    const rawState = (req.headers.cookie ?? '')
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${STATE_COOKIE}=`))
      ?.slice(STATE_COOKIE.length + 1);
    res.clearCookie(STATE_COOKIE, { path: '/api/auth/slack' });

    let expected = '';
    let next = '/';
    let mode = 'login';
    try {
      const parsed = rawState ? JSON.parse(decodeURIComponent(rawState)) as { state?: string; next?: string; mode?: string } : {};
      expected = parsed.state ?? '';
      next = safeNext(parsed.next);
      mode = parsed.mode === 'link' ? 'link' : 'login';
    } catch { /* fall through to the state mismatch below */ }

    const code = String(req.query.code ?? '');
    const state = String(req.query.state ?? '');
    if (!slackSignInEnabled()) return fail('Slack sign-in is off', 'This server has no Slack credentials configured.');
    if (!code) return fail('Slack sign-in cancelled', 'Slack did not send an authorisation code back.');
    if (!expected || !state || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expected))) {
      return fail('That sign-in did not match', 'Start again from the sign-in page so the request is tied to this browser.');
    }

    try {
      const access = await postForm(SLACK_ACCESS, {
        client_id: process.env.SLACK_CLIENT_ID!.trim(),
        client_secret: process.env.SLACK_CLIENT_SECRET!.trim(),
        code,
        redirect_uri: redirectUri(),
      });
      if (!access.ok) return fail('Slack refused the sign-in', 'Try again, or use your school email link instead.');

      const team = (access.team ?? {}) as { id?: string; name?: string };
      const pinned = process.env.SLACK_TEAM_ID?.trim();
      if (pinned && team.id && pinned !== team.id) {
        return fail('Wrong Slack workspace', 'That Slack account is not in the AshTec workspace.');
      }

      const authed = (access.authed_user ?? {}) as { id?: string; access_token?: string };
      const userToken = authed.access_token;
      const slackUserId = String(authed.id ?? '');
      if (!userToken || !slackUserId) return fail('Slack sign-in failed', 'Slack did not return a user token for your account.');

      // Who is this? Identity scopes cannot be mixed with users.profile:write, so
      // ask Slack with the bot token (users:read + users:read.email).
      const bot = process.env.SLACK_BOT_TOKEN?.trim();
      if (!bot) {
        console.error('[slack-auth] SLACK_BOT_TOKEN is missing, cannot resolve the Slack user');
        return fail('Slack sign-in is not fully set up', 'The server has no Slack bot token yet.');
      }
      const info = await getJson(`${SLACK_API}/users.info?user=${encodeURIComponent(slackUserId)}`, bot);
      if (!info.ok) return fail('Slack sign-in failed', 'Slack would not share your profile.');

      const user = (info.user ?? {}) as { id?: string; real_name?: string; profile?: { email?: string } };
      const email = String(user.profile?.email ?? '').trim().toLowerCase();
      if (!email) {
        return fail('No email from Slack', 'Slack did not share an email address, so we cannot match it to a crew account.');
      }

      // Everything below needs to be linked to a crew row, and the two modes
      // find that row differently.
      let member: Awaited<ReturnType<typeof memberForEmail>> = null;
      if (mode === 'link') {
        // Bind to whoever is signed in. The Slack address is usually a different
        // address entirely, so it is stored (not matched) and shown as "Slack email".
        const sessionUser = await getRealSessionUser(req);
        if (!sessionUser) {
          return fail('Sign in first', 'Open Settings, sign in with your school email, then press Connect Slack again.');
        }
        member = await memberForEmail(String(sessionUser.email));
        if (!member) return fail('No crew account', 'The account you are signed in as is not on the crew list.');
      } else {
        member = await memberForEmail(email);
        if (!member) {
          return fail(
            'That Slack account is not on the crew list',
            `Slack says you are <strong>${email.replace(/[<>&"]/g, '')}</strong>, which is a different address to the one on your crew account. ` +
            'Sign in with your school email, then press <strong>Connect Slack</strong> in Settings. ' +
            'Linking is the way in when your Slack address and school address differ.',
          );
        }
      }

      // Useful once, for pinning SLACK_TEAM_ID, and harmless afterwards.
      console.log(`[slack-auth] ${mode === 'link' ? 'linked' : 'signed in'} ${member.schoolEmail} from team ${team.id ?? '?'} (${team.name ?? '?'})`);

      // Remember the link (including the Slack address and the token that lets
      // us write their own fields), then push the fields straight away.
      if (slackUserId) {
        try {
          await storeSlackLink(String(member.id), {
            userId: slackUserId,
            teamId: String(team.id ?? ''),
            userToken,
            email,
          });
          await syncMemberToSlack(String(member.id), { userToken });
        } catch (err) {
          console.warn('[slack-auth] could not link/sync the profile:', (err as Error).message);
        }
      }

      if (mode === 'link') return res.redirect(303, next);

      const session = await createSession(String(member.schoolEmail), {
        userAgent: String(req.headers['user-agent'] ?? '').slice(0, 300),
        ip: String(req.headers['x-forwarded-for'] ?? req.ip ?? '').split(',')[0].trim().slice(0, 60),
      });
      setSessionCookie(res, session);
      return res.redirect(303, next);
    } catch (err) {
      console.error('[slack-auth] callback failed:', (err as Error).message);
      return fail('Slack sign-in did not finish', 'Something went wrong talking to Slack. The email link still works.');
    }
  });
}
