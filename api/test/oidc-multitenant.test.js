/* Multi-tenant OIDC login, OIDC_CLIENT_SECRET_FILE, claim sanitization, activeTenant on /api/me,
 * allowlisted post-login views, multi-org single-profile preservation, and auto-linked roles. */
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

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const ORIGIN = 'http://localhost:8080';

const cookieNamed = (r, name) => r.headers.getSetCookie().find(c => c.startsWith(name + '=') && !c.startsWith(name + '=;'))?.split(';')[0] || null;

async function setup(t, { env = {} } = {}) {
  const mock = await startMockOidc();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-oidc-mt-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users: [], creds: [], subs: [], invites: [] }));
  const clientSecretFile = path.join(dataDir, 'oidc-secret');
  fs.writeFileSync(clientSecretFile, mock.clientSecret + '\n', { mode: 0o600 });

  const child = spawn(process.execPath, ['server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN, RP_ID: 'localhost',
      INVITE_ONLY: '1', TRAINERS: 'on',
      OIDC_ISSUER: mock.issuer, OIDC_CLIENT_ID: mock.clientId,
      OIDC_CLIENT_SECRET_FILE: clientSecretFile, OIDC_CLIENT_SECRET: '',
      ...env
    }
  });
  let log = '';
  child.stdout.on('data', d => log += d);
  child.stderr.on('data', d => log += d);
  t.after(async () => { child.kill('SIGKILL'); await mock.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const port = await boundPort(child, () => log);
  const api = `http://127.0.0.1:${port}`;
  const get = (p, { cookie } = {}) => fetch(api + p, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
  const db = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  const org = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'org.json'), 'utf8'));
  return { api, dataDir, mock, get, db, org };
}

async function roundTrip(h, { query = '' } = {}) {
  const start = await h.get('/api/oidc/start' + query);
  assert.equal(start.status, 302);
  const flow = cookieNamed(start, 'gymoidc');
  const auth = await fetch(start.headers.get('location'), { redirect: 'manual' });
  const back = new URL(auth.headers.get('location'));
  const cb = await h.get('/api/oidc/callback?' + back.searchParams, { cookie: flow });
  return { status: cb.status, location: cb.headers.get('location') || '', session: cookieNamed(cb, 'gymsid') };
}

test('OIDC_CLIENT_SECRET_FILE, multi-tenant claims, branding sanitization, allowlisted view & /api/me activeTenant', async t => {
  const h = await setup(t);
  h.mock.next = {
    sub: 'user:1001',
    name: 'Lead User',
    email: 'lead@alpha.test',
    email_verified: true,
    tenant_id: 't_alpha',
    tenant_branding: {
      name: 'Alpha Athletics',
      logoUrl: '/uploads/orgs/t_alpha/logo.png',
      primaryColor: '#06b6d4',
      accentColor: 'not-a-hex',
      primaryContrast: '#0a0f1d'
    },
    gyms: [{ id: 'g_a1', name: 'Downtown', tenantId: 't_alpha' }],
    training_roles: {
      instanceAdmin: true,
      tenantId: 't_alpha',
      gyms: [{ gymId: 'g_a1', role: 'lead', canManageEquipment: true, canAssignWorkouts: true }]
    },
    membership_status: 'staff_exempt',
    membership_expires_at: '2026-12-31T23:59:59Z'
  };

  // Allowlisted view lands on #/settings/equipment
  const r = await roundTrip(h, { query: '?view=settings/equipment' });
  assert.equal(r.status, 302);
  assert.match(r.location, /#\/settings\/equipment$/);
  assert.ok(r.session);

  // State file was NOT touched by OIDC login
  const u = h.db().users[0];
  assert.equal(fs.existsSync(path.join(h.dataDir, `state-${u.id}.json`)), false);
  assert.equal(u.activeTenantId, 't_alpha');
  assert.equal(u.admin, true);

  // /api/me exposes activeTenant with sanitized branding (invalid hex dropped)
  const me = await (await h.get('/api/me', { cookie: r.session })).json();
  assert.equal(me.user.admin, true);
  assert.equal(me.user.activeTenant.tenantId, 't_alpha');
  assert.deepEqual(me.user.activeTenant.branding, {
    name: 'Alpha Athletics',
    logoUrl: '/uploads/orgs/t_alpha/logo.png',
    primaryColor: '#06b6d4',
    primaryContrast: '#0a0f1d'
  });
  assert.equal(me.user.activeTenant.membershipStatus, 'staff_exempt');
  assert.equal(me.user.activeTenant.membershipExpiresAt, '2026-12-31T23:59:59Z');
  assert.equal(h.org().gyms.length, 1);

  // Unsafe logoUrl and disallowed return_hash are sanitized/rejected
  h.mock.next = {
    sub: 'user:1001',
    name: 'Lead User',
    tenant_id: 't_alpha',
    tenant_branding: {
      name: 'Alpha Athletics',
      logoUrl: 'javascript:alert(1)',
      primaryColor: '#112233'
    },
    training_roles: { instanceAdmin: false, tenantId: 't_alpha', gyms: [{ gymId: 'g_a1', role: 'member' }] },
    membership_status: 'active'
  };
  const r2 = await roundTrip(h, { query: '?return_hash=../../evil' });
  assert.match(r2.location, /#\/$/);
  const me2 = await (await h.get('/api/me', { cookie: r2.session })).json();
  assert.equal(me2.user.admin, false, 'instanceAdmin: false revokes oidc-granted admin');
  assert.equal(me2.user.activeTenant.branding.logoUrl, undefined);
});

test('multi-org same (iss, sub) preserves state-<uid>.json and auto-links member in each tenant', async t => {
  const h = await setup(t);

  // First trainer signs into t_alpha
  h.mock.next = {
    sub: 'user:trainer',
    name: 'Coach A',
    tenant_id: 't_alpha',
    gyms: [{ id: 'g_a1', name: 'Alpha', tenantId: 't_alpha' }],
    training_roles: { instanceAdmin: false, tenantId: 't_alpha', gyms: [{ gymId: 'g_a1', role: 'trainer' }] }
  };
  await roundTrip(h);

  // Member signs into t_alpha via userinfo claims (ID token omits tenant_id/training_roles)
  h.mock.next = {
    sub: 'user:multi',
    name: 'Multi Member',
    tenant_id: 't_alpha',
    gyms: [{ id: 'g_a1', name: 'Alpha', tenantId: 't_alpha' }],
    training_roles: { instanceAdmin: false, tenantId: 't_alpha', gyms: [{ gymId: 'g_a1', role: 'member' }] },
    membership_status: 'active'
  };
  const m1 = await roundTrip(h);
  const me1 = await (await h.get('/api/me', { cookie: m1.session })).json();
  const uid = me1.user.id;

  // Member logs workout data
  const put = await fetch(h.api + '/api/data', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: m1.session },
    body: JSON.stringify({ state: { unit: 'kg', workouts: [{ id: 'w1', d: '2026-11-26', name: 'Deadlift', entries: [] }] } })
  });
  assert.equal(put.status, 200);

  // Same user signs into t_beta
  h.mock.next = {
    sub: 'user:multi',
    name: 'Multi Member',
    tenant_id: 't_beta',
    tenant_branding: { name: 'Beta Club', logoUrl: 'https://cdn.example.org/logo.png', primaryColor: '#10b981' },
    gyms: [{ id: 'g_b1', name: 'Beta', tenantId: 't_beta' }],
    training_roles: { instanceAdmin: false, tenantId: 't_beta', gyms: [{ gymId: 'g_b1', role: 'member' }] },
    membership_status: 'active'
  };
  const m2 = await roundTrip(h, { query: '?view=trainer' });
  assert.match(m2.location, /#\/trainer$/);
  const me2 = await (await h.get('/api/me', { cookie: m2.session })).json();
  assert.equal(me2.user.id, uid, 'same canonical user id across orgs');
  assert.equal(me2.user.activeTenant.tenantId, 't_beta');
  assert.equal(me2.user.activeTenant.branding.logoUrl, 'https://cdn.example.org/logo.png');

  // Training history preserved!
  const data = await (await h.get('/api/data', { cookie: m2.session })).json();
  assert.equal(data.state.workouts[0].name, 'Deadlift');

  // Auto-linked trainer grant exists in t_alpha
  assert.ok(h.org().grants.some(g => g.memberId === uid && g.tenantId === 't_alpha' && g.kind === 'trainer' && g.status === 'active'));
});
