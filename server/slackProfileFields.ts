import crypto from 'crypto';
/**
 * The pure half of Slack profile sync (Jacob's idea, Dec 2026): turn a member's
 * crew-hub fields into `users.profile.set` custom-field values.
 *
 * No database, no network: everything here is testable in isolation (the token
 * encryption below is the only thing that reads env). `server/slackProfile.ts`
 * is the half that talks to Slack.
 *
 * Facts this is built around (Slack docs, checked Dec 2026):
 *  - An app cannot CREATE custom profile fields. An admin makes them once in the
 *    workspace (Profile fields), and the API only fills in values.
 *  - `users.profile.set` needs a USER token (xoxp) with users.profile:write.
 *    Setting *someone else's* profile needs an admin token on a paid plan, so
 *    the free, permission-respecting route is: each member authorises once at
 *    sign-in and we sync their own fields with their own token.
 *  - Field values are typed: `tags` takes an array, `date` takes YYYY-MM-DD,
 *    `text`/`long_text` take a string, `options_list` only accepts one of the
 *    admin's possible_values.
 */

/** The subset of a `team.profile.get` field definition we use. */
export type SlackFieldDef = {
  id: string;
  label: string;
  type: string;
  possible_values?: string[] | null;
};

/** The crew fields we mirror into Slack, in display order. */
export type ProfileFieldKey = 'positions' | 'crewPositions' | 'year' | 'crewSince';

/** Values taken from a CrewMembers row. */
export type ProfileValues = {
  /** What the member picked in Settings: their main department. */
  positions: string[];
  /** Every role an admin assigned them (the Stage Layout's source). */
  crewPositions?: string[];
  year: string;
  crewSince: string;
};

/**
 * How to recognise a field by its label. Labels are normalised first (lower
 * case, non-alphanumerics to spaces), so "Year Group", "year-group" and
 * "YEAR GROUP" all match.
 */
export const LABEL_MATCHERS: Record<ProfileFieldKey, RegExp> = {
  // "Crew positions" lists everything the Stage Layout knows about: the roles an
  // admin assigned, which can be several.
  crewPositions: /\b(crew positions?|all positions?|roles?)\b/,
  // "Department" is the one they chose in Settings.
  positions: /\b(positions?|departments?|specialisms?|disciplines?|(crew|tech|stage) roles?|what i do)\b/,
  year: /\b(year group|school year|year|grade)\b/,
  crewSince: /\b(since|started|start date|joined|join date|member since|with the crew)\b/,
};

/**
 * Labels that are a better fit than the generic match. Slack ships a native
 * "Start Date" field, and a workspace may also have a custom "Joined AshTec On:",
 * and only the second one is ours to own. Same for "Department" over "Position".
 */
const PREFERRED_LABELS: Record<ProfileFieldKey, string[]> = {
  crewSince: ['joined', 'with the crew', 'member since', 'crew since'],
  positions: ['department', 'position', 'position'],
  crewPositions: ['crew positions', 'all positions', 'roles'],
  year: ['year group', 'school year'],
};

/** The order keys are claimed in, so "Crew positions" is not eaten by "Position". */
const KEY_ORDER: ProfileFieldKey[] = ['crewSince', 'year', 'crewPositions', 'positions'];

const normaliseLabel = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * `team.profile.get` returns the workspace's fields; pick the ones we can fill.
 * Order matters: "start date" must win for crewSince before `year`'s loose
 * pattern sees the word "date", so crewSince is matched first.
 */
export function matchProfileFields(
  defs: SlackFieldDef[],
  overrides: Partial<Record<ProfileFieldKey, string>> = {},
): Partial<Record<ProfileFieldKey, SlackFieldDef>> {
  const out: Partial<Record<ProfileFieldKey, SlackFieldDef>> = {};
  const taken = new Set<string>();

  const byLabel = (want: string) => {
    const key = normaliseLabel(want);
    return defs.find((d) => normaliseLabel(d.label) === key && !taken.has(d.id));
  };

  // Explicit env overrides win, so a differently-named field still works.
  for (const k of KEY_ORDER) {
    const want = overrides[k];
    if (!want) continue;
    const hit = byLabel(want) ?? defs.find((d) => normaliseLabel(d.label).includes(normaliseLabel(want)) && !taken.has(d.id));
    if (hit) { out[k] = hit; taken.add(hit.id); }
  }

  for (const k of KEY_ORDER) {
    if (out[k]) continue;
    const hits = defs.filter((d) => !taken.has(d.id) && LABEL_MATCHERS[k].test(normaliseLabel(d.label)));
    const preferred = hits.find((d) =>
      PREFERRED_LABELS[k].some((w) => normaliseLabel(d.label).includes(w)),
    );
    const hit = preferred ?? hits[0];
    if (hit) { out[k] = hit; taken.add(hit.id); }
  }
  return out;
}

/** One value in Slack's `fields` object. */
export type SlackFieldValue = { value: string | string[]; alt?: string };

/**
 * Shape a value for the field's declared type. Returns null when there is
 * nothing to write, so we never clear a field Slack would not accept.
 */
function shapeValue(def: SlackFieldDef, key: ProfileFieldKey, values: ProfileValues): SlackFieldValue | null {
  if (key === 'crewSince') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.crewSince)) return null;
    // A `date` field wants the raw day. Anything else gets the readable form.
    return { value: values.crewSince, alt: '' };
  }
  if (key === 'year') {
    const year = values.year.trim();
    // An empty value is written as empty so a stale year is cleared: the hub is
    // the source, so "no year here" means "no year in Slack" too.
    if (!year) return { value: '', alt: '' };
    if (def.type === 'options_list') {
      const allowed = def.possible_values ?? [];
      const hit = allowed.find((v) => v.toLowerCase() === year.toLowerCase());
      return hit ? { value: hit, alt: '' } : { value: '', alt: '' };
    }
    return { value: year, alt: '' };
  }

  // positions and crew positions
  const source = key === 'crewPositions' ? (values.crewPositions ?? []) : values.positions;
  const list = source.map((p) => p.trim()).filter(Boolean);
  if (!list.length) return { value: def.type === 'tags' ? [] : '', alt: '' };
  if (def.type === 'tags') return { value: list, alt: '' };
  if (def.type === 'options_list') {
    const allowed = def.possible_values ?? [];
    const hits = list.filter((p) => allowed.some((v) => v.toLowerCase() === p.toLowerCase()));
    return hits.length ? { value: hits[0], alt: '' } : null;
  }
  // text / long_text / anything string-shaped
  return { value: list.join(', '), alt: '' };
}

/**
 * The `profile.fields` body for `users.profile.set`, or null when no field was
 * matched or every value was empty (nothing to do, and no empty write).
 */
export function buildProfileFields(
  defs: SlackFieldDef[],
  values: ProfileValues,
  overrides: Partial<Record<ProfileFieldKey, string>> = {},
): Record<string, SlackFieldValue> | null {
  const matched = matchProfileFields(defs, overrides);
  const fields: Record<string, SlackFieldValue> = {};
  for (const key of Object.keys(matched) as ProfileFieldKey[]) {
    const def = matched[key]!;
    const shaped = shapeValue(def, key, values);
    if (shaped) fields[def.id] = shaped;
  }
  return Object.keys(fields).length ? fields : null;
}

/** Parse the optional SLACK_PROFILE_MAP env value, ignoring rubbish. */
export function parseOverrides(raw: string | undefined): Partial<Record<ProfileFieldKey, string>> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Record<ProfileFieldKey, string>> = {};
    for (const k of ['positions', 'year', 'crewSince'] as ProfileFieldKey[]) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) out[k] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- encryption

/**
 * Per-member Slack user tokens are encrypted with AES-256-GCM before they touch
 * the database. The key is 32 bytes, base64, from SLACK_TOKEN_KEY:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 * No key means we refuse to store a token at all, so a misconfigured box can
 * never quietly keep raw xoxp tokens around.
 */
function encryptionKey(): Buffer | null {
  const raw = process.env.SLACK_TOKEN_KEY?.trim();
  if (!raw) return null;
  try {
    const key = Buffer.from(raw, 'base64');
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

/** `v1.<iv>.<tag>.<ciphertext>`, all base64url. Null when there is no key. */
export function encryptSlackToken(token: string): string | null {
  const key = encryptionKey();
  if (!key || !token) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

export function decryptSlackToken(blob: string | null | undefined): string | null {
  const key = encryptionKey();
  if (!key || !blob) return null;
  const [v, ivB64, tagB64, bodyB64] = blob.split('.');
  if (v !== 'v1' || !ivB64 || !tagB64 || !bodyB64) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(bodyB64, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    // A rotated SLACK_TOKEN_KEY makes old blobs unreadable. That is expected:
    // the member re-authorises on their next Slack sign-in.
    return null;
  }
}

