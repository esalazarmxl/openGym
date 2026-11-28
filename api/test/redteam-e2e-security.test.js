/* Track QA-2: Cross-Service OIDC E2E & Red-Team Security Suite.
 *
 * Exercises a real RS256 mock OIDC IdP + real openGym API server bound on 127.0.0.1
 * with all Phase 1 flags enabled:
 *   1. Multi-Org / Single-Profile Continuity (PKCE S256 OIDC switch Org A -> Org B)
 *   2. Branch Equipment Inheritance & RBAC Matrix
 *   3. Cross-Tenant BOLA/IDOR Negative Tests & cross-tenant _by stripping
 *   4. Privilege Escalation to Admin (OrgAdmin / SedeAdmin / Instructor / Member vs instanceAdmin)
 *   5. Lifecycle Webhook Red-Team & Revocation (HMAC, replay, suspension, reactivation, offboarding)
 *   6. Phase 1 Feature Lockdowns (media uploads, guest/password signup, /api/config flags & omissions)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';
import { startMockOidc } from './mock-oidc.mjs';
import * as M from './media-samples.mjs';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const LIFECYCLE_SECRET = 'phase1-redteam-lifecycle-hmac-secret';
const ORIGIN = 'http://localhost:8080';

const cookieNamed = (r, name) =>
  r.headers.getSetCookie().find(c => c.startsWith(name + '=') && !c.startsWith(name + '=;'))?.split(';')[0] || null;

function signLifecycle(body, { eventId = crypto.randomUUID(), ts = Math.floor(Date.now() / 1000), secret = LIFECYCLE_SECRET } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${eventId}.${raw}`).digest('hex');
  return {
    raw,
    headers: {
      'Content-Type': 'application/json',
      'X-Training-Event-Id': eventId,
      'X-Training-Timestamp': String(ts),
      'X-Training-Signature': `sha256=${sig}`
    }
  };
}

async function startPhase1Stack(t, { envOverrides = {} } = {}) {
  const mock = await startMockOidc();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-qa2-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: [], creds: [], subs: [], invites: [] }));
  const clientSecretFile = path.join(dataDir, 'oidc-secret');
  fs.writeFileSync(clientSecretFile, mock.clientSecret + '\n', { mode: 0o600 });

  const child = spawn(process.execPath, ['server.js'], {
    cwd: API,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PORT: '0',
      DATA_DIR: dataDir,
      ORIGIN,
      RP_ID: 'localhost',
      OIDC_ISSUER: mock.issuer,
      OIDC_CLIENT_ID: mock.clientId,
      OIDC_CLIENT_SECRET_FILE: clientSecretFile,
      OIDC_CLIENT_SECRET: '',
      OIDC_ONLY: '1',
      ALLOW_GUEST: '0',
      INVITE_ONLY: '1',
      TRAINERS: 'on',
      ALLOW_MEMBER_MEDIA_UPLOADS: '0',
      MEDIA_UPLOADS: '0',
      CHECKIN_ENABLED: '0',
      SEASONAL_THEMES: '0',
      COACH_ENABLED: '0',
      LIBRARY_ENABLED: '0',
      ICS_CALENDAR: '0',
      API_TOKENS: '0',
      MCP_ENABLED: '0',
      EMBEDDED_PWA: '1',
      TRAINING_LIFECYCLE_HMAC_SECRET: LIFECYCLE_SECRET,
      ...envOverrides
    }
  });

  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  t.after(async () => {
    child.kill('SIGKILL');
    await mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const port = await boundPort(child, () => log);
  const api = `http://127.0.0.1:${port}`;

  const req = async (method, p, { cookie, body, headers = {} } = {}) => {
    const res = await fetch(api + p, {
      method,
      redirect: 'manual',
      headers: {
        ...(body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers
      },
      ...(body !== undefined ? { body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: res.status, headers: res.headers, text, body: json };
  };

  const oidcLogin = async (claims, { query = '' } = {}) => {
    mock.next = claims;
    const authBefore = mock.seen.authorize.length;
    const tokBefore = mock.seen.token.length;

    const start = await req('GET', '/api/oidc/start' + query);
    assert.equal(start.status, 302, 'OIDC start redirects to IdP');
    const flowCookie = cookieNamed(start, 'gymoidc');
    assert.ok(flowCookie, 'OIDC start sets flow binding cookie');

    const authUrl = new URL(start.headers.get('location'));
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256', 'PKCE S256 enforced');
    assert.ok(authUrl.searchParams.get('code_challenge'), 'PKCE code_challenge present');

    const auth = await fetch(authUrl.toString(), { redirect: 'manual' });
    assert.equal(auth.status, 302);
    const back = new URL(auth.headers.get('location'));

    const cb = await req('GET', '/api/oidc/callback?' + back.searchParams, { cookie: flowCookie });
    assert.equal(cb.status, 302, 'OIDC callback redirects back to app');
    const session = cookieNamed(cb, 'gymsid');
    assert.ok(session, 'OIDC callback issues gymsid session cookie');

    assert.equal(mock.seen.authorize.length, authBefore + 1);
    assert.equal(mock.seen.token.length, tokBefore + 1);
    assert.ok(mock.seen.token[tokBefore].form.code_verifier, 'PKCE code_verifier sent to token endpoint');

    const me = await req('GET', '/api/me', { cookie: session });
    assert.equal(me.status, 200);
    return { session, user: me.body.user, location: cb.headers.get('location') || '' };
  };

  const sendLifecycle = async (payload, opts = {}) => {
    const signed = signLifecycle(payload, opts);
    return req('POST', '/api/internal/lifecycle', { body: signed.raw, headers: signed.headers });
  };

  const readDb = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  const readOrg = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'org.json'), 'utf8'));

  return { api, dataDir, mock, req, oidcLogin, sendLifecycle, readDb, readOrg };
}

test('Track QA-2: Cross-Service OIDC E2E & Red-Team Security Suite (Phase 1)', async t => {
  const h = await startPhase1Stack(t);
  const today = new Date().toISOString().slice(0, 10);

  const ORG_A_BRAND = {
    name: 'Org A',
    logoUrl: '/uploads/orgs/org_a/logo.png',
    primaryColor: '#0ea5e9',
    primaryContrast: '#0b1120'
  };
  const ORG_B_BRAND = {
    name: 'Org B',
    logoUrl: 'https://cdn.example.org/org-b-logo.png',
    primaryColor: '#10b981',
    primaryContrast: '#052e16'
  };
  const ORG_A_GYMS = [
    { id: 'gym_a1', name: 'Org A Flagship', tenantId: 'org_a' },
    { id: 'gym_a2', name: 'Org A North', tenantId: 'org_a' }
  ];
  const ORG_B_GYMS = [
    { id: 'gym_b1', name: 'Org B Central', tenantId: 'org_b' }
  ];

  // Provision staff in Org A and Org B via full RS256 PKCE OIDC
  const leadA = await h.oidcLogin({
    sub: 'sub:lead-a',
    name: 'Lead A',
    email: 'lead-a@org-a.test',
    email_verified: true,
    tenant_id: 'org_a',
    tenant_branding: ORG_A_BRAND,
    gyms: ORG_A_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_a',
      gyms: [{ gymId: 'gym_a1', role: 'lead', canManageEquipment: true, canAssignWorkouts: true }]
    },
    membership_status: 'staff_exempt'
  });

  const leadAReadOnly = await h.oidcLogin({
    sub: 'sub:lead-a-ro',
    name: 'Sede Lead RO',
    email: 'sede-ro@org-a.test',
    email_verified: true,
    tenant_id: 'org_a',
    tenant_branding: ORG_A_BRAND,
    gyms: ORG_A_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_a',
      gyms: [{ gymId: 'gym_a1', role: 'lead', canManageEquipment: false, canAssignWorkouts: false }]
    },
    membership_status: 'staff_exempt'
  });

  const trainerA = await h.oidcLogin({
    sub: 'sub:trainer-a',
    name: 'Trainer A',
    email: 'trainer-a@org-a.test',
    email_verified: true,
    tenant_id: 'org_a',
    tenant_branding: ORG_A_BRAND,
    gyms: ORG_A_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_a',
      gyms: [{ gymId: 'gym_a1', role: 'trainer', canManageEquipment: false, canAssignWorkouts: true }]
    },
    membership_status: 'staff_exempt'
  });

  const leadB = await h.oidcLogin({
    sub: 'sub:lead-b',
    name: 'Lead B',
    email: 'lead-b@org-b.test',
    email_verified: true,
    tenant_id: 'org_b',
    tenant_branding: ORG_B_BRAND,
    gyms: ORG_B_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_b',
      gyms: [{ gymId: 'gym_b1', role: 'lead', canManageEquipment: true, canAssignWorkouts: true }]
    },
    membership_status: 'staff_exempt'
  });

  const trainerB = await h.oidcLogin({
    sub: 'sub:trainer-b',
    name: 'Trainer B',
    email: 'trainer-b@org-b.test',
    email_verified: true,
    tenant_id: 'org_b',
    tenant_branding: ORG_B_BRAND,
    gyms: ORG_B_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_b',
      gyms: [{ gymId: 'gym_b1', role: 'trainer', canManageEquipment: false, canAssignWorkouts: true }]
    },
    membership_status: 'staff_exempt'
  });

  const orgBOnlyMember = await h.oidcLogin({
    sub: 'sub:member-b-only',
    name: 'Org B Only Member',
    email: 'only-b@org-b.test',
    email_verified: true,
    tenant_id: 'org_b',
    tenant_branding: ORG_B_BRAND,
    gyms: ORG_B_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_b',
      gyms: [{ gymId: 'gym_b1', role: 'member' }]
    },
    membership_status: 'active'
  });

  // =========================================================================
  // Test 1: Multi-Org / Single-Profile Continuity
  // =========================================================================
  const memberA = await h.oidcLogin({
    sub: 'sub:shared-member',
    name: 'Shared Member',
    email: 'shared@member.test',
    email_verified: true,
    tenant_id: 'org_a',
    tenant_branding: ORG_A_BRAND,
    gyms: ORG_A_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_a',
      gyms: [{ gymId: 'gym_a1', role: 'member' }]
    },
    membership_status: 'active'
  });
  assert.equal(memberA.user.admin, false, 'FIRST_USER_ADMIN is off');
  assert.equal(memberA.user.activeTenant.tenantId, 'org_a');
  assert.deepEqual(memberA.user.activeTenant.branding, ORG_A_BRAND);

  const putWorkout = await h.req('PUT', '/api/data', {
    cookie: memberA.session,
    body: {
      state: {
        unit: 'kg',
        workouts: [{
          id: 'w_orga_1',
          d: today,
          start: Date.now() - 3600_000,
          end: Date.now() - 1800_000,
          name: 'Org A Bench Day',
          entries: [{ id: '0001', sets: [{ w: 100, r: 5, done: true }] }]
        }]
      }
    }
  });
  assert.equal(putWorkout.status, 200);

  // Switch same OIDC identity to Org B (gym_b1)
  const memberB = await h.oidcLogin({
    sub: 'sub:shared-member',
    name: 'Shared Member',
    email: 'shared@member.test',
    email_verified: true,
    tenant_id: 'org_b',
    tenant_branding: ORG_B_BRAND,
    gyms: ORG_B_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_b',
      gyms: [{ gymId: 'gym_b1', role: 'member' }]
    },
    membership_status: 'active'
  });
  assert.equal(memberB.user.id, memberA.user.id, 'same canonical user id across orgs');
  assert.equal(memberB.user.activeTenant.tenantId, 'org_b');
  assert.deepEqual(memberB.user.activeTenant.branding, ORG_B_BRAND);
  assert.deepEqual(memberB.user.activeTenant.gyms, ORG_B_GYMS);

  const dataAfterSwitch = await h.req('GET', '/api/data', { cookie: memberB.session });
  assert.equal(dataAfterSwitch.status, 200);
  assert.equal(dataAfterSwitch.body.state.workouts.length, 1);
  assert.equal(dataAfterSwitch.body.state.workouts[0].id, 'w_orga_1');
  assert.equal(dataAfterSwitch.body.state.workouts[0].name, 'Org A Bench Day');

  // =========================================================================
  // Test 2: Branch Equipment Inheritance & RBAC Matrix
  // =========================================================================
  const equipPayloadA1 = {
    accV: 3,
    equipment: ['barbell', 'dumbbell', 'kettlebell'],
    machines: ['leg-press', 'cable-row'],
    kit: ['Gymnastic Rings'],
    barDefaults: { barbell: 20 },
    plates: { kg: { '20': 6, '10': 4 }, lb: {} },
    dumbbells: { kg: [10, 15, 20, 25], lb: [] },
    stackWeights: { 'leg-press': { unit: 'kg', step: 5, max: 220 } }
  };

  const leadPutA1 = await h.req('PUT', '/api/gym/gym_a1/equipment', { cookie: leadA.session, body: equipPayloadA1 });
  assert.equal(leadPutA1.status, 200);
  assert.equal(leadPutA1.body.gymId, 'gym_a1');
  assert.equal(leadPutA1.body.tenantId, 'org_a');
  assert.deepEqual(leadPutA1.body.equipment, equipPayloadA1.equipment);

  // Member in gym_a1 (switch shared member back to Org A so activeTenantId is org_a)
  const memberInA = await h.oidcLogin({
    sub: 'sub:shared-member',
    name: 'Shared Member',
    email: 'shared@member.test',
    email_verified: true,
    tenant_id: 'org_a',
    tenant_branding: ORG_A_BRAND,
    gyms: ORG_A_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_a',
      gyms: [{ gymId: 'gym_a1', role: 'member' }]
    },
    membership_status: 'active'
  });

  const memGetA1 = await h.req('GET', '/api/gym/gym_a1/equipment', { cookie: memberInA.session });
  assert.equal(memGetA1.status, 200);
  assert.deepEqual(memGetA1.body.equipment, equipPayloadA1.equipment);
  assert.deepEqual(memGetA1.body.machines, equipPayloadA1.machines);
  assert.deepEqual(memGetA1.body.dumbbells, equipPayloadA1.dumbbells);

  const memPutA1 = await h.req('PUT', '/api/gym/gym_a1/equipment', { cookie: memberInA.session, body: equipPayloadA1 });
  assert.equal(memPutA1.status, 403);

  const trainerPutA1 = await h.req('PUT', '/api/gym/gym_a1/equipment', { cookie: trainerA.session, body: equipPayloadA1 });
  assert.equal(trainerPutA1.status, 403);

  const leadPutA2 = await h.req('PUT', '/api/gym/gym_a2/equipment', { cookie: leadA.session, body: equipPayloadA1 });
  assert.ok(leadPutA2.status === 404 || leadPutA2.status === 403, `lead of gym_a1 writing gym_a2 got ${leadPutA2.status}`);

  // =========================================================================
  // Test 3: Cross-Tenant BOLA/IDOR Negative Tests
  // =========================================================================
  assert.equal((await h.req('GET', '/api/gym/gym_b1/equipment', { cookie: leadA.session })).status, 404);
  assert.equal((await h.req('PUT', '/api/gym/gym_b1/equipment', { cookie: leadA.session, body: equipPayloadA1 })).status, 404);
  assert.equal((await h.req('GET', '/api/gym/gym_b1/equipment', { cookie: trainerA.session })).status, 404);
  assert.equal((await h.req('GET', '/api/gym/gym_b1/equipment', { cookie: memberInA.session })).status, 404);

  // /api/gym uses ?id= (also assert ?gymId= does not leak)
  assert.equal((await h.req('GET', '/api/gym?id=gym_b1', { cookie: leadA.session })).status, 404);
  assert.equal((await h.req('GET', '/api/gym?gymId=gym_b1', { cookie: leadA.session })).status, 404);

  // /api/trainer/member uses ?id= (also assert ?memberId= does not leak)
  assert.equal((await h.req('GET', `/api/trainer/member?id=${orgBOnlyMember.user.id}`, { cookie: trainerA.session })).status, 404);
  assert.equal((await h.req('GET', `/api/trainer/member?memberId=${orgBOnlyMember.user.id}`, { cookie: trainerA.session })).status, 404);

  // Shared member grants Org B trainer write access to workouts, Org B trainer logs a workout (_by),
  // and Org A trainer querying GET /api/trainer/member sees that workout with _by stripped!
  const sharingB = await h.req('GET', '/api/sharing', { cookie: memberB.session });
  assert.equal(sharingB.status, 200);
  const grantToTrainerB = sharingB.body.connections.find(c => c.trainer.id === trainerB.user.id && c.gym?.id === 'gym_b1');
  assert.ok(grantToTrainerB, 'shared member has auto-linked grant to Trainer B in Org B');

  const upgradeB = await h.req('POST', '/api/sharing/update', {
    cookie: memberB.session,
    body: {
      id: grantToTrainerB.id,
      scopes: { metrics: 'view', workouts: 'apply', plans: 'apply', bodyweight: 'view' },
      consent: sharingB.body.consent
    }
  });
  assert.equal(upgradeB.status, 200);

  const trainerBOp = await h.req('POST', '/api/trainer/ops', {
    cookie: trainerB.session,
    body: {
      memberId: memberB.user.id,
      ops: [{
        op: 'workout.add',
        workout: {
          d: today,
          name: 'Org B Trainer Logged',
          entries: [{ id: '0002', sets: [{ w: 120, r: 5, done: true }] }]
        }
      }]
    }
  });
  assert.equal(trainerBOp.status, 200);
  assert.equal(trainerBOp.body.applied, 1);

  // Org B trainer sees their own _by attribution
  const detailFromB = await h.req('GET', `/api/trainer/member?id=${memberB.user.id}&today=${today}`, { cookie: trainerB.session });
  assert.equal(detailFromB.status, 200);
  const wFromB = detailFromB.body.workouts.list.find(w => w.name === 'Org B Trainer Logged');
  assert.ok(wFromB);
  assert.equal(wFromB._by?.id, trainerB.user.id);

  // Org A trainer sees the workout without Org B trainer's _by metadata
  const detailFromA = await h.req('GET', `/api/trainer/member?id=${memberA.user.id}&today=${today}`, { cookie: trainerA.session });
  assert.equal(detailFromA.status, 200);
  const wSeenByA = detailFromA.body.workouts.list.find(w => w.name === 'Org B Trainer Logged');
  assert.ok(wSeenByA);
  assert.equal(wSeenByA._by, undefined, 'cross-tenant _by stripped when queried by Org A trainer');

  // =========================================================================
  // Test 4: Privilege Escalation to Admin
  // =========================================================================
  for (const [label, cookie] of [
    ['OrgAdmin (lead with full gym perms)', leadA.session],
    ['SedeAdmin (lead read-only)', leadAReadOnly.session],
    ['Instructor (trainer)', trainerA.session],
    ['Member', memberInA.session]
  ]) {
    const uRes = await h.req('GET', '/api/admin/users', { cookie });
    assert.equal(uRes.status, 403, `${label} GET /api/admin/users refused with 403`);
    const gNewRes = await h.req('POST', '/api/admin/gyms/new', { cookie, body: { name: 'Rogue Gym' } });
    assert.equal(gNewRes.status, 403, `${label} POST /api/admin/gyms/new refused with 403`);
    const gListRes = await h.req('GET', '/api/admin/gyms', { cookie });
    assert.equal(gListRes.status, 403, `${label} GET /api/admin/gyms refused with 403`);
  }

  const instAdmin = await h.oidcLogin({
    sub: 'sub:instance-admin',
    name: 'Instance Admin',
    email: 'admin@provider.test',
    email_verified: true,
    tenant_id: 'org_a',
    tenant_branding: ORG_A_BRAND,
    gyms: ORG_A_GYMS,
    training_roles: {
      instanceAdmin: true,
      tenantId: 'org_a',
      gyms: [{ gymId: 'gym_a1', role: 'lead', canManageEquipment: true, canAssignWorkouts: true }]
    },
    membership_status: 'staff_exempt'
  });
  assert.equal(instAdmin.user.admin, true);
  assert.equal((await h.req('GET', '/api/admin/users', { cookie: instAdmin.session })).status, 200);
  assert.equal((await h.req('GET', '/api/admin/gyms', { cookie: instAdmin.session })).status, 200);
  assert.equal((await h.req('POST', '/api/admin/gyms/new', { cookie: instAdmin.session, body: { name: 'Admin Created Gym' } })).status, 200);

  // =========================================================================
  // Test 5: Lifecycle Webhook Red-Team & Revocation
  // =========================================================================
  // Forged HMAC -> 401
  assert.equal(
    (await h.sendLifecycle({ type: 'member.suspended', tenantId: 'org_a', sub: 'sub:shared-member' }, { secret: 'forged-secret' })).status,
    401
  );

  // Tampered body after signing -> 401
  const validSig = signLifecycle({ type: 'member.suspended', tenantId: 'org_a', sub: 'sub:shared-member' });
  const tampered = await h.req('POST', '/api/internal/lifecycle', {
    body: JSON.stringify({ type: 'member.suspended', tenantId: 'org_a', sub: 'sub:lead-a' }),
    headers: validSig.headers
  });
  assert.equal(tampered.status, 401);

  // Stale timestamp (> 300s) -> 401
  assert.equal(
    (await h.sendLifecycle(
      { type: 'member.suspended', tenantId: 'org_a', sub: 'sub:shared-member' },
      { ts: Math.floor(Date.now() / 1000) - 301 }
    )).status,
    401
  );

  // Valid member.suspended + idempotency + session blocked + state-<uid>.json preserved
  const statePath = path.join(h.dataDir, `state-${memberInA.user.id}.json`);
  assert.ok(fs.existsSync(statePath), 'state-<uid>.json exists on disk');
  const stateBeforeSusp = fs.readFileSync(statePath, 'utf8');

  const suspEvtId = 'evt-qa2-susp-1';
  const suspRes = await h.sendLifecycle(
    { type: 'member.suspended', tenantId: 'org_a', sub: 'sub:shared-member' },
    { eventId: suspEvtId }
  );
  assert.equal(suspRes.status, 200);
  assert.equal(suspRes.body.handled, true);

  const dupSuspRes = await h.sendLifecycle(
    { type: 'member.suspended', tenantId: 'org_a', sub: 'sub:shared-member' },
    { eventId: suspEvtId }
  );
  assert.equal(dupSuspRes.status, 200);
  assert.equal(dupSuspRes.body.duplicate, true);

  const blockedData = await h.req('GET', '/api/data', { cookie: memberInA.session });
  assert.ok(blockedData.status === 401 || blockedData.status === 403, `suspended session refused (${blockedData.status})`);
  assert.equal(fs.readFileSync(statePath, 'utf8'), stateBeforeSusp, 'state-<uid>.json unchanged during suspension');

  // member.reactivated -> signs back in and reads intact workout history
  const reactRes = await h.sendLifecycle({ type: 'member.reactivated', tenantId: 'org_a', sub: 'sub:shared-member' });
  assert.equal(reactRes.status, 200);
  const memberReactivated = await h.oidcLogin({
    sub: 'sub:shared-member',
    name: 'Shared Member',
    email: 'shared@member.test',
    email_verified: true,
    tenant_id: 'org_a',
    tenant_branding: ORG_A_BRAND,
    gyms: ORG_A_GYMS,
    training_roles: {
      instanceAdmin: false,
      tenantId: 'org_a',
      gyms: [{ gymId: 'gym_a1', role: 'member' }]
    },
    membership_status: 'active'
  });
  const dataAfterReact = await h.req('GET', '/api/data', { cookie: memberReactivated.session });
  assert.equal(dataAfterReact.status, 200);
  assert.ok(dataAfterReact.body.state.workouts.some(w => w.id === 'w_orga_1'));

  // Populate Org B equipment before offboarding Org B so we verify equipment removal
  const equipPayloadB1 = {
    accV: 3,
    equipment: ['barbell'],
    machines: ['smith-machine'],
    kit: ['Sled'],
    barDefaults: { barbell: 20 },
    plates: { kg: { '20': 2 }, lb: {} },
    dumbbells: { kg: [12, 24], lb: [] },
    stackWeights: {}
  };
  assert.equal((await h.req('PUT', '/api/gym/gym_b1/equipment', { cookie: leadB.session, body: equipPayloadB1 })).status, 200);
  assert.ok(h.readOrg().equipmentProfiles.gym_b1, 'Org B equipment profile present prior to offboarding');

  // organization.offboarded for Org B
  const offboardOrgB = await h.sendLifecycle({ type: 'organization.offboarded', tenantId: 'org_b' });
  assert.equal(offboardOrgB.status, 200);

  const orgAfterOffboard = h.readOrg();
  assert.equal(orgAfterOffboard.gyms.find(g => g.id === 'gym_b1').disabled, true, 'Org B gym disabled');
  assert.equal(orgAfterOffboard.equipmentProfiles.gym_b1, undefined, 'Org B equipment profile removed');
  assert.equal(
    orgAfterOffboard.grants.filter(g => g.tenantId === 'org_b' && g.status !== 'ended').length,
    0,
    'Org B grants ended'
  );
  // Org B sessions invalidated, while state-<uid>.json and Org A access remain intact
  assert.equal((await h.req('GET', '/api/me', { cookie: orgBOnlyMember.session })).status, 401);
  assert.equal((await h.req('GET', '/api/gym/gym_b1/equipment', { cookie: instAdmin.session })).status, 404);
  assert.ok(fs.existsSync(statePath), 'state-<uid>.json preserved after organization.offboarded');
  assert.equal((await h.req('GET', '/api/data', { cookie: memberReactivated.session })).status, 200, 'Org A member data access preserved');
  assert.equal((await h.req('GET', '/api/gym/gym_a1/equipment', { cookie: memberReactivated.session })).status, 200, 'Org A equipment access preserved');

  // =========================================================================
  // Test 6: Phase 1 Feature Lockdowns
  // =========================================================================
  const jpgBytes = M.jpeg();
  const jpgHash = M.sha(jpgBytes);
  const mediaPut = await h.req('PUT', `/api/media/${jpgHash}`, {
    cookie: memberReactivated.session,
    body: jpgBytes,
    headers: { 'Content-Type': 'image/jpeg' }
  });
  assert.ok(mediaPut.status === 403 || mediaPut.status === 404, `member media upload blocked (${mediaPut.status})`);

  // Guest / password / passkey signups refused
  const regPasskey = await h.req('POST', '/api/register/options', { body: { name: 'Intruder' } });
  assert.equal(regPasskey.status, 403);
  assert.equal(regPasskey.body.code, 'oidc-only');

  const regPassword = await h.req('POST', '/api/register/password', { body: { name: 'Intruder', password: 'correct-horse-battery-staple' } });
  assert.ok(regPassword.status === 403 || regPassword.status === 404, `password signup refused (${regPassword.status})`);

  // Unauthenticated GET /api/config
  const cfgAnon = await h.req('GET', '/api/config');
  assert.equal(cfgAnon.status, 200);
  assert.equal(cfgAnon.body.allow_guest, false);
  assert.equal(cfgAnon.body.invite_only, true);
  assert.equal(cfgAnon.body.oidc?.only, true);
  assert.equal(cfgAnon.body.features?.embeddedPwa, true);
  assert.equal(cfgAnon.body.features?.memberMediaUploads, false);
  assert.equal(cfgAnon.body.features?.checkin, false);
  assert.equal(cfgAnon.body.features?.seasonalThemes, false);
  assert.equal(cfgAnon.body.features?.icsCalendar, false);
  assert.equal(cfgAnon.body.features?.coach, false);
  assert.equal(cfgAnon.body.features?.library, false);
  assert.equal(cfgAnon.body.features?.mcp, false);
  for (const omitted of ['coach', 'shared', 'integrations', 'api_tokens', 'mcp', 'media', 'password_login']) {
    assert.equal(Object.hasOwn(cfgAnon.body, omitted), false, `anon /api/config omits ${omitted}`);
  }

  // Authenticated GET /api/config
  const cfgAuthed = await h.req('GET', '/api/config', { cookie: memberReactivated.session });
  assert.equal(cfgAuthed.status, 200);
  assert.equal(cfgAuthed.body.signed_in, true);
  assert.equal(cfgAuthed.body.coach, null);
  for (const omitted of ['shared', 'integrations', 'api_tokens', 'mcp', 'media', 'password_login']) {
    assert.equal(Object.hasOwn(cfgAuthed.body, omitted), false, `authed /api/config omits ${omitted}`);
  }
});

test('Track QA-2 supplement: ALLOW_MEMBER_MEDIA_UPLOADS=0 returns 403 when MEDIA_UPLOADS=1', async t => {
  const h = await startPhase1Stack(t, { envOverrides: { MEDIA_UPLOADS: '1', ALLOW_MEMBER_MEDIA_UPLOADS: '0' } });
  const member = await h.oidcLogin({
    sub: 'sub:media-member',
    name: 'Media Member',
    email: 'media@org-a.test',
    email_verified: true,
    tenant_id: 'org_a',
    gyms: [{ id: 'gym_a1', name: 'Org A Flagship', tenantId: 'org_a' }],
    training_roles: { instanceAdmin: false, tenantId: 'org_a', gyms: [{ gymId: 'gym_a1', role: 'member' }] },
    membership_status: 'active'
  });

  const bytes = M.jpeg();
  const hash = M.sha(bytes);
  const putRes = await h.req('PUT', `/api/media/${hash}`, {
    cookie: member.session,
    body: bytes,
    headers: { 'Content-Type': 'image/jpeg' }
  });
  assert.equal(putRes.status, 403);
  assert.equal(putRes.body.code, 'media-uploads-disabled');
});
