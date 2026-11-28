/* Authenticated lifecycle webhook (POST /api/internal/lifecycle), membership expiry/suspension gate,
 * ALLOW_MEMBER_MEDIA_UPLOADS enforcement, and feature flags in GET /api/config. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';
import * as M from './media-samples.mjs';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const HMAC_SECRET = 'lifecycle-super-secret-value';

const mint = (uid, sv = 0) => {
  const payload = `${uid}:${Date.now() + 86400000}:${sv}`;
  return payload + '.' + crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
};

function signLifecycle(body, { eventId = crypto.randomUUID(), ts = Math.floor(Date.now() / 1000), secret = HMAC_SECRET } = {}) {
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

async function startApi(t, { dataDir, env = {}, users, org } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'gym-lc-'));
  if (!dataDir) {
    fs.writeFileSync(path.join(dir, 'secret'), SECRET, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users: users || [], creds: [], subs: [], invites: [] }));
    if (org) fs.writeFileSync(path.join(dir, 'org.json'), JSON.stringify(org));
  }
  const child = spawn(process.execPath, ['server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', TRAINERS: 'on', ...env }
  });
  let log = '';
  child.stdout.on('data', d => log += d);
  child.stderr.on('data', d => log += d);
  const cleanup = () => { child.kill('SIGKILL'); if (!dataDir) fs.rmSync(dir, { recursive: true, force: true }); };
  t.after(cleanup);
  const port = await boundPort(child, () => log);
  const base = `http://127.0.0.1:${port}`;
  const call = async (uid, method, p, body, { sv = 0, headers = {} } = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(uid ? { Cookie: `gymsid=${mint(uid, sv)}` } : {}), ...headers },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {})
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { base, dir, child, call };
}

test('lifecycle webhook returns 503 when unconfigured and 401 on invalid/stale signatures', async t => {
  const uncfg = await startApi(t, { env: { TRAINING_LIFECYCLE_HMAC_SECRET: '' } });
  const s0 = signLifecycle({ type: 'member.suspended', tenantId: 't_1', sub: 'u1' });
  const r503 = await fetch(uncfg.base + '/api/internal/lifecycle', { method: 'POST', headers: s0.headers, body: s0.raw });
  assert.equal(r503.status, 503);

  const secretFile = path.join(os.tmpdir(), `lc-sec-${process.pid}-${Date.now()}`);
  fs.writeFileSync(secretFile, HMAC_SECRET + '\n', { mode: 0o600 });
  t.after(() => fs.rmSync(secretFile, { force: true }));
  const h = await startApi(t, { env: { TRAINING_LIFECYCLE_HMAC_SECRET_FILE: secretFile } });

  // Stale timestamp (> 300s)
  const stale = signLifecycle({ type: 'member.suspended', tenantId: 't_1', sub: 'u1' }, { ts: Math.floor(Date.now() / 1000) - 350 });
  assert.equal((await fetch(h.base + '/api/internal/lifecycle', { method: 'POST', headers: stale.headers, body: stale.raw })).status, 401);

  // Future timestamp (> 300s)
  const future = signLifecycle({ type: 'member.suspended', tenantId: 't_1', sub: 'u1' }, { ts: Math.floor(Date.now() / 1000) + 350 });
  assert.equal((await fetch(h.base + '/api/internal/lifecycle', { method: 'POST', headers: future.headers, body: future.raw })).status, 401);

  // Wrong signature
  const wrong = signLifecycle({ type: 'member.suspended', tenantId: 't_1', sub: 'u1' }, { secret: 'wrong-secret' });
  assert.equal((await fetch(h.base + '/api/internal/lifecycle', { method: 'POST', headers: wrong.headers, body: wrong.raw })).status, 401);

  // Tampered body after signing
  const good = signLifecycle({ type: 'member.suspended', tenantId: 't_1', sub: 'u1' });
  assert.equal((await fetch(h.base + '/api/internal/lifecycle', { method: 'POST', headers: good.headers, body: '{"type":"member.suspended","tenantId":"t_1","sub":"u2"}' })).status, 401);
});

test('lifecycle events, persistent idempotency, membership gate, and state-<uid>.json preservation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-lc-persist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'secret'), SECRET, { mode: 0o600 });
  const users = [
    {
      id: 'u_mem', name: 'Member', created: '2026-11-01T00:00:00Z',
      oidc: { iss: 'https://idp.example', sub: 'sub-mem' },
      activeTenantId: 't_alpha',
      tenantContexts: {
        t_alpha: { tenantId: 't_alpha', gyms: [{ id: 'g_a1', name: 'Alpha', tenantId: 't_alpha' }], membershipStatus: 'active', membershipExpiresAt: null },
        t_beta: { tenantId: 't_beta', gyms: [{ id: 'g_b1', name: 'Beta', tenantId: 't_beta' }], membershipStatus: 'active', membershipExpiresAt: null }
      }
    },
    {
      id: 'u_staff', name: 'StaffExempt', created: '2026-11-01T00:00:00Z',
      oidc: { iss: 'https://idp.example', sub: 'sub-staff' },
      activeTenantId: 't_alpha',
      tenantContexts: {
        t_alpha: { tenantId: 't_alpha', gyms: [{ id: 'g_a1', name: 'Alpha', tenantId: 't_alpha' }], membershipStatus: 'staff_exempt', membershipExpiresAt: '2020-01-01T00:00:00Z' }
      }
    }
  ];
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));
  fs.writeFileSync(path.join(dir, 'org.json'), JSON.stringify({
    v: 1,
    gyms: [{ id: 'g_a1', name: 'Alpha', tenantId: 't_alpha', created: 1, disabled: false }, { id: 'g_b1', name: 'Beta', tenantId: 't_beta', created: 1, disabled: false }],
    staff: [{ gymId: 'g_a1', userId: 'u_staff', role: 'trainer', tenantId: 't_alpha', since: 1, until: null, source: 'oidc' }],
    trainers: [],
    memberships: [{ gymId: 'g_a1', userId: 'u_mem', tenantId: 't_alpha', since: 1, until: null, source: 'oidc' }, { gymId: 'g_b1', userId: 'u_mem', tenantId: 't_beta', since: 1, until: null, source: 'oidc' }],
    grants: [], consents: [], codes: [], equipmentProfiles: {}
  }));
  const initialState = { unit: 'kg', _rev: 2, workouts: [{ id: 'w1', d: '2026-11-01', name: 'Squat', entries: [] }] };
  fs.writeFileSync(path.join(dir, 'state-u_mem.json'), JSON.stringify(initialState));

  const h1 = await startApi(t, { dataDir: dir, env: { TRAINING_LIFECYCLE_HMAC_SECRET: HMAC_SECRET } });
  const send = async (body, eventId = crypto.randomUUID()) => {
    const s = signLifecycle(body, { eventId });
    const r = await fetch(h1.base + '/api/internal/lifecycle', { method: 'POST', headers: s.headers, body: s.raw });
    return { status: r.status, body: await r.json() };
  };

  // Staff exempt bypasses past membershipExpiresAt
  assert.equal((await h1.call('u_staff', 'GET', '/api/data')).status, 200);
  assert.equal((await h1.call('u_mem', 'GET', '/api/data')).status, 200);

  // 1. member.suspended + idempotency
  const suspId = 'evt-susp-1';
  const rSusp = await send({ type: 'member.suspended', tenantId: 't_alpha', sub: 'sub-mem' }, suspId);
  assert.equal(rSusp.status, 200);
  assert.equal(rSusp.body.handled, true);
  assert.equal((await send({ type: 'member.suspended', tenantId: 't_alpha', sub: 'sub-mem' }, suspId)).body.duplicate, true);

  for (const [m, p, b] of [
    ['GET', '/api/data'],
    ['PUT', '/api/data', { state: { unit: 'lb', workouts: [] } }],
    ['GET', '/api/trainer/members'],
    ['GET', '/api/gym/g_a1/equipment']
  ]) {
    const res = await h1.call('u_mem', m, p, b);
    assert.equal(res.status, 403, `${m} ${p} suspended`);
    assert.equal(res.body.code, 'membership-suspended');
  }
  assert.ok(fs.existsSync(path.join(dir, 'state-u_mem.json')), 'state-<uid>.json preserved on suspension');

  // 2. member.reactivated
  assert.equal((await send({ type: 'member.reactivated', tenantId: 't_alpha', sub: 'sub-mem' })).status, 200);
  const dataOk = await h1.call('u_mem', 'GET', '/api/data');
  assert.equal(dataOk.status, 200);
  assert.equal(dataOk.body.state.workouts.length, 1);

  // 3. member.expired
  assert.equal((await send({ type: 'member.expired', tenantId: 't_alpha', sub: 'sub-mem', membershipExpiresAt: '2026-11-01T00:00:00Z' })).status, 200);
  const dataExp = await h1.call('u_mem', 'GET', '/api/data');
  assert.equal(dataExp.status, 403);
  assert.equal(dataExp.body.code, 'membership-expired');
  assert.ok(fs.existsSync(path.join(dir, 'state-u_mem.json')), 'state-<uid>.json preserved on expiry');

  // 4. user.role_or_gym_changed (promote u_mem to lead in g_a1 + instanceAdmin, reactivate)
  assert.equal((await send({
    type: 'user.role_or_gym_changed',
    tenantId: 't_alpha',
    sub: 'sub-mem',
    membershipStatus: 'active',
    membershipExpiresAt: null,
    trainingRoles: { instanceAdmin: true, tenantId: 't_alpha', gyms: [{ gymId: 'g_a1', role: 'lead', canManageEquipment: true }] }
  })).status, 200);
  const meAfterRole = await h1.call('u_mem', 'GET', '/api/me');
  assert.equal(meAfterRole.body.user.admin, true);
  assert.equal((await h1.call('u_mem', 'PUT', '/api/gym/g_a1/equipment', { equipment: ['kettlebell'] })).status, 200);

  // Restart server and verify persistent deduplication of suspId in lifecycle-events.json
  h1.child.kill('SIGKILL');
  const h2 = await startApi(t, { dataDir: dir, env: { TRAINING_LIFECYCLE_HMAC_SECRET: HMAC_SECRET } });
  const sReplay = signLifecycle({ type: 'member.suspended', tenantId: 't_alpha', sub: 'sub-mem' }, { eventId: suspId });
  const rReplay = await fetch(h2.base + '/api/internal/lifecycle', { method: 'POST', headers: sReplay.headers, body: sReplay.raw });
  assert.equal((await rReplay.json()).duplicate, true, 'dedup survives server restart');

  // 5. member.offboarded (preserves state-<uid>.json and t_beta, invalidates active session)
  const send2 = async (body, eventId = crypto.randomUUID()) => {
    const s = signLifecycle(body, { eventId });
    return (await fetch(h2.base + '/api/internal/lifecycle', { method: 'POST', headers: s.headers, body: s.raw })).json();
  };
  assert.equal((await send2({ type: 'member.offboarded', tenantId: 't_alpha', sub: 'sub-mem' })).ok, true);
  assert.equal((await h2.call('u_mem', 'GET', '/api/me', undefined, { sv: 0 })).status, 401, 'old session invalidated');
  assert.ok(fs.existsSync(path.join(dir, 'state-u_mem.json')), 'state-<uid>.json preserved on member.offboarded');
  const dbAfterOff = JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'));
  const memDoc = dbAfterOff.users.find(u => u.id === 'u_mem');
  assert.equal(memDoc.tenantContexts.t_alpha, undefined);
  assert.ok(memDoc.tenantContexts.t_beta, 't_beta context preserved');

  // 6. organization.offboarded (disables tenant gyms & ends sessions, preserves state files)
  assert.equal((await send2({ type: 'organization.offboarded', tenantId: 't_alpha' })).ok, true);
  assert.equal((await h2.call('u_staff', 'GET', '/api/me')).status, 401);
  assert.ok(fs.existsSync(path.join(dir, 'state-u_mem.json')), 'state-<uid>.json preserved on organization.offboarded');
  const orgAfter = JSON.parse(fs.readFileSync(path.join(dir, 'org.json'), 'utf8'));
  assert.equal(orgAfter.gyms.find(g => g.id === 'g_a1').disabled, true);
  assert.equal(orgAfter.gyms.find(g => g.id === 'g_b1').disabled, false);
});

test('ALLOW_MEMBER_MEDIA_UPLOADS=0 and feature flags in GET /api/config', async t => {
  const users = [
    { id: 'u_mem', name: 'Mem', created: '2026-11-01T00:00:00Z' },
    { id: 'u_adm', name: 'Adm', admin: true, owner: true, created: '2026-11-01T00:00:00Z' }
  ];
  const h = await startApi(t, {
    users,
    env: {
      ALLOW_MEMBER_MEDIA_UPLOADS: '0',
      EMBEDDED_PWA: '1',
      CHECKIN_ENABLED: '0',
      SEASONAL_THEMES: '0',
      COACH_ENABLED: '0',
      LIBRARY_ENABLED: '0',
      ICS_CALENDAR: '0',
      MCP_ENABLED: '0'
    }
  });

  const cfg = (await h.call(null, 'GET', '/api/config')).body;
  assert.deepEqual(cfg.features, {
    embeddedPwa: true,
    memberMediaUploads: false,
    checkin: false,
    seasonalThemes: false,
    coach: false,
    library: false,
    icsCalendar: false,
    mcp: false
  });

  // Member blocked from media upload, missing, sweep with 403 media-uploads-disabled
  const bytes = M.jpeg();
  const hash = M.sha(bytes);
  const putMem = await fetch(`${h.base}/api/media/${hash}`, {
    method: 'PUT',
    headers: { Cookie: `gymsid=${mint('u_mem')}`, 'Content-Type': 'image/jpeg' },
    body: bytes
  });
  assert.equal(putMem.status, 403);
  assert.equal((await putMem.json()).code, 'media-uploads-disabled');

  const missMem = await h.call('u_mem', 'POST', '/api/media/missing', { hashes: [hash] });
  assert.equal(missMem.status, 403);
  assert.equal(missMem.body.code, 'media-uploads-disabled');

  const sweepMem = await h.call('u_mem', 'POST', '/api/media/sweep', {});
  assert.equal(sweepMem.status, 403);
  assert.equal(sweepMem.body.code, 'media-uploads-disabled');

  // Admin can still upload media
  const putAdm = await fetch(`${h.base}/api/media/${hash}`, {
    method: 'PUT',
    headers: { Cookie: `gymsid=${mint('u_adm')}`, 'Content-Type': 'image/jpeg' },
    body: bytes
  });
  assert.equal(putAdm.status, 201);

  // ICS_CALENDAR=0 disables /api/calendar routes, LIBRARY_ENABLED=0 disables /api/shared, COACH_ENABLED=0 disables coach
  assert.equal((await h.call('u_mem', 'GET', '/api/calendar')).status, 404);
  assert.equal((await h.call('u_mem', 'GET', '/api/shared')).status, 404);
  assert.equal((await h.call('u_mem', 'GET', '/api/coach/status')).status, 503);
});
