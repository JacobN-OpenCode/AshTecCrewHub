import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  buildProfileFields,
  encryptSlackToken,
  decryptSlackToken,
  matchProfileFields,
  parseOverrides,
  type SlackFieldDef,
} from '../server/slackProfileFields';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

const DEFS: SlackFieldDef[] = [
  { id: 'XfDEPT', label: 'AshTec Department', type: 'text' },
  { id: 'XfCREW', label: 'Crew positions', type: 'tags' },
  { id: 'XfYEAR', label: 'Year group', type: 'options_list', possible_values: ['Year 11', 'Year 12', 'Staff'] },
  { id: 'XfSINCE', label: 'With the crew since', type: 'date' },
];

const VALUES = {
  positions: ['Lighting', 'Sound'],
  crewPositions: ['Stage Left', 'Lighting'],
  year: 'Year 12',
  crewSince: '2024-09-01',
};

test('Slack fields are recognised by their label, not by a hard-coded id', () => {
  const matched = matchProfileFields(DEFS);
  assert.equal(matched.positions?.id, 'XfDEPT');
  assert.equal(matched.crewPositions?.id, 'XfCREW');
  assert.equal(matched.year?.id, 'XfYEAR');
  assert.equal(matched.crewSince?.id, 'XfSINCE');
});

test('a "start date" field wins for the start date before the year pattern sees it', () => {
  const defs: SlackFieldDef[] = [
    { id: 'XfD', label: 'Start date', type: 'date' },
    { id: 'XfY', label: 'Year group', type: 'text' },
  ];
  const matched = matchProfileFields(defs);
  assert.equal(matched.crewSince?.id, 'XfD');
  assert.equal(matched.year?.id, 'XfY');
});

test('a custom "Joined AshTec On:" beats Slack\'s native Start Date', () => {
  const defs: SlackFieldDef[] = [
    { id: 'XfNATIVE', label: 'Start Date', type: 'date' },
    { id: 'XfOURS', label: 'Joined AshTec On:', type: 'date' },
    { id: 'XfNATIVE2', label: 'Cost Center', type: 'text' },
  ];
  const matched = matchProfileFields(defs);
  assert.equal(matched.crewSince?.id, 'XfOURS', 'the field the crew owns wins');
});

test('a workspace "Department" field is used for positions', () => {
  const defs: SlackFieldDef[] = [{ id: 'XfDEPT', label: 'AshTec Department', type: 'text' }];
  const matched = matchProfileFields(defs);
  assert.equal(matched.positions?.id, 'XfDEPT');
});

test('all assigned roles go to Crew positions, the Settings pick to Department', () => {
  const defs: SlackFieldDef[] = [
    { id: 'XfD', label: 'AshTec Department', type: 'text' },
    { id: 'XfC', label: 'Crew positions', type: 'text' },
  ];
  const fields = buildProfileFields(defs, {
    positions: ['Stage Right'],
    crewPositions: ['Stage Left', 'Lighting', 'Sound'],
    year: '',
    crewSince: '',
  })!;
  assert.equal(fields.XfD.value, 'Stage Right', 'the one chosen in Settings is the department');
  assert.equal(fields.XfC.value, 'Stage Left, Lighting, Sound', 'every assigned role is listed');
});

test('a differently-named workspace field can be mapped with SLACK_PROFILE_MAP', () => {
  const defs: SlackFieldDef[] = [{ id: 'XfX', label: 'Skills / dept', type: 'text' }];
  const matched = matchProfileFields(defs, { positions: 'Skills / dept' });
  assert.equal(matched.positions?.id, 'XfX');
});

test('values are shaped for the field type Slack declared', () => {
  const fields = buildProfileFields(DEFS, VALUES)!;
  assert.equal(fields.XfDEPT.value, 'Lighting, Sound', 'the Settings pick is a joined text');
  assert.deepEqual(fields.XfCREW, { value: ['Stage Left', 'Lighting'], alt: '' }, 'tags take an array');
  assert.equal(fields.XfYEAR.value, 'Year 12');
  assert.equal(fields.XfSINCE.value, '2024-09-01', 'date is the raw day');
});

test('an options_list never gets a value it does not offer', () => {
  const defs: SlackFieldDef[] = [{ id: 'XfY', label: 'Year group', type: 'options_list', possible_values: ['Year 12'] }];
  const ok = buildProfileFields(defs, { ...VALUES, year: 'Year 12' })!;
  assert.equal(ok.XfY.value, 'Year 12');
  const bad = buildProfileFields(defs, { ...VALUES, year: 'Year 99' })!;
  assert.equal(bad.XfY.value, '', 'an option the field does not offer clears rather than lies');
});

test('a text field gets positions joined, not an array', () => {
  const defs: SlackFieldDef[] = [{ id: 'XfP', label: 'Positions', type: 'text' }];
  const fields = buildProfileFields(defs, { ...VALUES, crewPositions: [] })!;
  assert.equal(fields.XfP.value, 'Lighting, Sound');
});

test('an empty value clears the field, because the hub is the source', () => {
  const fields = buildProfileFields(DEFS, { positions: [], crewPositions: [], year: '', crewSince: '' })!;
  assert.equal(fields.XfDEPT.value, '', 'department is cleared');
  assert.deepEqual(fields.XfCREW.value, [], 'tags are emptied');
  assert.equal(fields.XfYEAR.value, '');
  assert.equal(fields.XfSINCE, undefined, 'a date is left alone when there is none');
  assert.equal(buildProfileFields([], VALUES), null, 'no matching field means no call');
});

test('one admin token writes for everyone, with the user parameter', () => {
  const src = read('server/slackProfile.ts');
  assert.match(src, /profileWriteToken/, 'a single write token is resolved');
  assert.match(src, /payload\.user = userId/, 'the target user is named in the call');
  assert.match(src, /syncAllLinkedMembers/, 'the whole workspace can be reconciled');
});

test('SLACK_PROFILE_MAP survives rubbish', () => {
  assert.deepEqual(parseOverrides('not json'), {});
  assert.deepEqual(parseOverrides('{"year":"Year"}'), { year: 'Year' });
  assert.deepEqual(parseOverrides('{"nope":"x"}'), {});
});

test('a stored Slack user token round-trips through AES-256-GCM', () => {
  const old = process.env.SLACK_TOKEN_KEY;
  process.env.SLACK_TOKEN_KEY = randomBytes(32).toString('base64');
  try {
    const blob = encryptSlackToken('xoxp-123-secret')!;
    assert.match(blob, /^v1\./);
    assert.ok(!blob.includes('secret'), 'the token must not be readable in the stored blob');
    assert.equal(decryptSlackToken(blob), 'xoxp-123-secret');
    const parts = blob.split('.');
    parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
    assert.equal(decryptSlackToken(parts.join('.')), null, 'a tampered blob is rejected');
  } finally {
    if (old === undefined) delete process.env.SLACK_TOKEN_KEY;
    else process.env.SLACK_TOKEN_KEY = old;
  }
});

test('without SLACK_TOKEN_KEY no token is stored at all', () => {
  const old = process.env.SLACK_TOKEN_KEY;
  delete process.env.SLACK_TOKEN_KEY;
  try {
    assert.equal(encryptSlackToken('xoxp-1'), null);
  } finally {
    if (old !== undefined) process.env.SLACK_TOKEN_KEY = old;
  }
});

test('both profile save paths push the change to Slack', () => {
  for (const file of ['src/api/updateMyProfile.ts', 'src/api/adminSaveMember.ts']) {
    assert.match(read(file), /syncMemberToSlackLater\(/, `${file} must sync after saving`);
  }
});

test('Slack sign-in asks for profile write and stores the link', () => {
  const src = read('server/slackAuth.ts');
  assert.match(src, /users\.profile:write/, 'the OAuth user scope must allow profile writes');
  assert.match(src, /storeSlackLink\(/, 'the callback must remember the Slack account');
  assert.match(src, /syncMemberToSlack\(/, 'the callback should sync straight away');
});

test('the schema keeps the Slack link on the member, encrypted', () => {
  const sql = read('server/db/schema.sql');
  for (const col of ['slackUserId', 'slackTeamId', 'slackTokenEnc', 'slackLinkedAt', 'slackEmail']) {
    assert.match(sql, new RegExp(`ADD COLUMN IF NOT EXISTS "${col}"`), `${col} must be added`);
  }
});

test('field definitions are read including hidden ones', () => {
  assert.match(read('server/slackProfile.ts'), /team\.profile\.get\?visibility=all/, 'hidden fields are still writable, so visibility=all is required');
});

test('linking binds to the signed-in member, not to a matching email', () => {
  const src = read('server/slackAuth.ts');
  assert.match(src, /mode === 'link'/, 'the start route understands link mode');
  assert.match(src, /getRealSessionUser\(req\)/, 'linking keys off the current session');
  assert.match(src, /email,\n\s*\}\);/, 'the Slack address is stored on the link');
  const api = read('src/api/unlinkSlack.ts');
  assert.match(api, /slackTokenEnc: ''/, 'disconnecting forgets the token');
});
