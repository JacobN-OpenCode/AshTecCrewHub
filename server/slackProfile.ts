/**
 * Push crew-hub profile fields into Slack (Jacob's idea, Dec 2026).
 *
 * The pure matching/shaping lives in server/slackProfileFields.ts. This half
 * owns the bits that touch Postgres and Slack:
 *   - token storage for each member (AES-256-GCM, key from SLACK_TOKEN_KEY)
 *   - `users.lookupByEmail` so we only store the Slack id once
 *   - `users.profile.set` with that member's own user token
 *
 * Deliberately fail-soft: every caller is a profile save that must succeed even
 * if Slack is down, so nothing here throws. Configuration is entirely optional:
 * with no SLACK_BOT_TOKEN the whole feature is a no-op.
 */

import { db } from './db/index.js';
import {
  buildProfileFields,
  decryptSlackToken,
  encryptSlackToken,
  parseOverrides,
  type ProfileValues,
  type SlackFieldDef,
} from './slackProfileFields.js';

export { decryptSlackToken, encryptSlackToken } from './slackProfileFields.js';

const API = 'https://slack.com/api';
const TIMEOUT_MS = 8000;

const botToken = () => process.env.SLACK_BOT_TOKEN?.trim() ?? '';

/** The feature needs the workspace bot token; profile writes need the member's. */
export const slackSyncConfigured = () => !!botToken();

// -------------------------------------------------------------- slack fields

let defsCache: { at: number; defs: SlackFieldDef[] } | null = null;

/** The workspace's custom profile fields, cached for 10 minutes. */
async function profileFieldDefs(): Promise<SlackFieldDef[]> {
  if (defsCache && Date.now() - defsCache.at < 10 * 60_000) return defsCache.defs;
  try {
    const res = await fetch(`${API}/team.profile.get?visibility=all`, {
      headers: { authorization: `Bearer ${botToken()}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json()) as {
      ok?: boolean;
      error?: string;
      profile?: { fields?: Array<{ id?: string; label?: string; type?: string; possible_values?: string[] | null }> };
    };
    if (!body.ok) {
      console.warn(`[slack-profile] team.profile.get failed: ${body.error ?? 'unknown'}`);
      return defsCache?.defs ?? [];
    }
    const defs = (body.profile?.fields ?? [])
      .filter((f) => f.id && f.label)
      .map((f) => ({
        id: String(f.id),
        label: String(f.label),
        type: String(f.type ?? 'text'),
        possible_values: f.possible_values ?? null,
      }));
    defsCache = { at: Date.now(), defs };
    return defs;
  } catch (err) {
    console.warn('[slack-profile] team.profile.get error:', (err as Error).message);
    return defsCache?.defs ?? [];
  }
}

// ---------------------------------------------------------------- member link

type MemberRow = {
  id: string;
  schoolEmail: string;
  year: string;
  positions: string[] | null;
  roles: string[] | null;
  crewSince: string | null;
  slackUserId: string;
  slackTokenEnc: string;
};

/**
 * Remember who a Slack account is, and (when a key exists) the user token that
 * lets us write their profile. Called from the Slack OAuth callback.
 */
export async function storeSlackLink(
  memberId: string,
  link: { userId: string; teamId: string; userToken: string; email?: string },
): Promise<void> {
  const enc = encryptSlackToken(link.userToken);
  if (!enc) {
    console.warn('[slack-profile] SLACK_TOKEN_KEY is missing or invalid, so the Slack user token was NOT stored. Profile sync will only happen during sign-in.');
  }
  await db().query(
    `UPDATE "CrewMembers"
        SET "slackUserId" = $2, "slackTeamId" = $3, "slackTokenEnc" = $4, "slackLinkedAt" = now(),
            "slackEmail" = $5
      WHERE "id" = $1`,
    [memberId, link.userId, link.teamId, enc ?? '', (link.email ?? '').toLowerCase()],
  );
}

/** The Slack id for an email, caching the answer on the crew row. */
async function resolveSlackUserId(member: MemberRow): Promise<string> {
  if (member.slackUserId) return member.slackUserId;
  const res = await fetch(`${API}/users.lookupByEmail?email=${encodeURIComponent(member.schoolEmail)}`, {
    headers: { authorization: `Bearer ${botToken()}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await res.json()) as { ok?: boolean; error?: string; user?: { id?: string } };
  if (!body.ok || !body.user?.id) return '';
  await db().query(
    `UPDATE "CrewMembers" SET "slackUserId" = $2 WHERE "id" = $1 AND "slackUserId" = ''`,
    [member.id, body.user.id],
  ).catch(() => {});
  return body.user.id;
}

// -------------------------------------------------------------------- the sync

/**
 * Mirror one member's fields into Slack. Never throws.
 *
 * `userToken` is only passed straight after the OAuth exchange, when we have a
 * fresh token and do not need the stored one.
 */
export async function syncMemberToSlack(
  memberId: string,
  opts: { userToken?: string } = {},
): Promise<void> {
  if (!slackSyncConfigured()) return;
  try {
    const { rows } = await db().query(
      `SELECT "id", "schoolEmail", "year", "positions", "roles", "crewSince", "slackUserId", "slackTokenEnc"
         FROM "CrewMembers" WHERE "id" = $1`,
      [memberId],
    );
    const member = rows[0] as MemberRow | undefined;
    if (!member) return;

    const token = opts.userToken ?? decryptSlackToken(member.slackTokenEnc);
    // No token means this member has never authorised profile writes. That is
    // the normal case, not an error: skip quietly.
    if (!token) return;

    const defs = await profileFieldDefs();
    if (!defs.length) return;

    const values: ProfileValues = {
      // Settings' pick, and every role an admin assigned (the Stage Layout data).
      positions: member.positions ?? [],
      crewPositions: member.roles ?? [],
      year: member.year ?? '',
      crewSince: member.crewSince ?? '',
    };
    const fields = buildProfileFields(defs, values, parseOverrides(process.env.SLACK_PROFILE_MAP));
    if (!fields) {
      // Nothing matched or there was nothing to say. Warn only when the member
      // actually has data, so a quiet profile is not a noisy log line.
      if (values.year || values.positions.length || values.crewSince) {
        console.warn(
          `[slack-profile] nothing matched for ${member.schoolEmail}: ` +
          `${defs.length} field definitions, year=${JSON.stringify(values.year)} ` +
          `positions=${JSON.stringify(values.positions)} crew=${JSON.stringify(values.crewPositions)} ` +
          `since=${JSON.stringify(values.crewSince)}`,
        );
      }
      return;
    }

    const userId = await resolveSlackUserId(member);
    if (!userId) return;

    // A user token may only edit its own profile, which is exactly what we want.
    const res = await fetch(`${API}/users.profile.set`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ profile: { fields } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json()) as { ok?: boolean; error?: string };
    if (!body.ok) {
      console.warn(`[slack-profile] profile.set for ${member.schoolEmail} failed: ${body.error ?? res.status}`);
    }
  } catch (err) {
    console.warn('[slack-profile] sync error:', (err as Error).message);
  }
}

/** Fire-and-forget wrapper for request handlers. */
export function syncMemberToSlackLater(memberId: string): void {
  if (!slackSyncConfigured() || !memberId) return;
  void syncMemberToSlack(memberId);
}
