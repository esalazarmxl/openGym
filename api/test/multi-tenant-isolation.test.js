/* Multi-tenant isolation, GymEquipmentProfile RBAC, projection sanitization, and tenant offboarding tests. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';
import { createOrgStore } from '../trainers/org-store.js';
import { createPermissions } from '../permissions.js';
import { cleanWorkout, project } from '../trainers/projections.js';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = crypto.randomBytes(32).toString('hex');
const mint = uid => {
  const payload = `${uid}:${Date.now() + 86400000}:0`;
  return payload + '.' + crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
};

test('org-store: backwards-compatible org.json load, tenant gym upsert, syncTenantRoles & auto-linking', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-mt-org-'));
  const file = path.join(dir, 'org.json');
  // Pre-existing v1 org.json without equipmentProfiles or tenantId
  fs.writeFileSync(file, JSON.stringify({
    v: 1,
    gyms: [{ id: 'g_legacy', name: 'Legacy Gym', created: 1, disabled: false }],
    staff: [], trainers: [], memberships: [], grants: [], consents: [], codes: []
  }));
  const org = createOrgStore({ file });
  assert.deepEqual(org.get().equipmentProfiles, {});

  // Cross-tenant / legacy hijack refused
  assert.throws(() => org.upsertTenantGym({ id: 'g_legacy', name: 'Hijack', tenantId: 't_1' }), e => e.status === 404);

  // Upsert gyms in two tenants
  org.upsertTenantGym({ id: 'g_a1', name: 'Alpha Main', tenantId: 't_alpha' });
  org.upsertTenantGym({ id: 'g_b1', name: 'Beta Main', tenantId: 't_beta' });
  assert.throws(() => org.upsertTenantGym({ id: 'g_a1', name: 'Steal', tenantId: 't_beta' }), e => e.status === 404);

  // Sync lead + trainer in t_alpha, then member in t_alpha (auto-linked with consent)
  org.syncTenantRoles('u_lead_a', {
    tenantId: 't_alpha',
    gyms: [{ id: 'g_a1', name: 'Alpha Main', tenantId: 't_alpha' }],
    trainingRoles: { tenantId: 't_alpha', gyms: [{ gymId: 'g_a1', role: 'lead', canManageEquipment: true }] }
  });
  org.syncTenantRoles('u_tr_a', {
    tenantId: 't_alpha',
    gyms: [{ id: 'g_a1', name: 'Alpha Main', tenantId: 't_alpha' }],
    trainingRoles: { tenantId: 't_alpha', gyms: [{ gymId: 'g_a1', role: 'trainer', canAssignWorkouts: true }] }
  });
  org.syncTenantRoles('u_mem_ab', {
    tenantId: 't_alpha',
    gyms: [{ id: 'g_a1', name: 'Alpha Main', tenantId: 't_alpha' }],
    trainingRoles: { tenantId: 't_alpha', gyms: [{ gymId: 'g_a1', role: 'member' }] }
  });
  // Member also joins t_beta
  org.syncTenantRoles('u_mem_ab', {
    tenantId: 't_beta',
    gyms: [{ id: 'g_b1', name: 'Beta Main', tenantId: 't_beta' }],
    trainingRoles: { tenantId: 't_beta', gyms: [{ gymId: 'g_b1', role: 'member' }] }
  });

  const rec = org.memberRecord('u_mem_ab');
  assert.equal(rec.memberships.filter(m => !m.until).length, 2);
  const alphaGrants = rec.grants.filter(g => g.tenantId === 't_alpha' && g.status === 'active');
  assert.equal(alphaGrants.length, 2, 'auto-linked to both lead and trainer in g_a1');
  assert.ok(alphaGrants.every(g => g.consentId && rec.consents.some(c => c.id === g.consentId)));

  // Re-syncing u_mem_ab in t_alpha with empty roles removes t_alpha membership/grants only, leaving t_beta intact
  org.syncTenantRoles('u_mem_ab', {
    tenantId: 't_alpha',
    gyms: [{ id: 'g_a1', name: 'Alpha Main', tenantId: 't_alpha' }],
    trainingRoles: { tenantId: 't_alpha', gyms: [] }
  });
  assert.equal(org.membership('g_a1', 'u_mem_ab'), null);
  assert.ok(org.membership('g_b1', 'u_mem_ab'));
  assert.equal(org.get().grants.filter(g => g.memberId === 'u_mem_ab' && g.tenantId === 't_alpha' && g.status !== 'ended').length, 0);

  // Offboarding t_beta disables g_b1 and removes t_beta equipment/memberships
  org.setEquipmentProfile('g_b1', 't_beta', { equipment: ['barbell'] }, 'u_admin');
  assert.deepEqual(org.getEquipmentProfile('g_b1', 't_beta').equipment, ['barbell']);
  assert.equal(org.getEquipmentProfile('g_b1', 't_alpha'), null);
  org.offboardTenant('t_beta');
  assert.equal(org.gym('g_b1').disabled, true);
  assert.equal(org.membership('g_b1', 'u_mem_ab'), null);
  assert.equal(org.getEquipmentProfile('g_b1', 't_beta'), null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('permissions.js: fail-closed tenantId enforcement & gym:equipment:read/write', () => {
  const users = [
    { id: 'u_admin', name: 'Admin', admin: true },
    { id: 'u_lead_a', name: 'LeadA', activeTenantId: 't_alpha' },
    { id: 'u_lead_ro', name: 'LeadRO', activeTenantId: 't_alpha' },
    { id: 'u_tr_a', name: 'TrainerA', activeTenantId: 't_alpha' },
    { id: 'u_mem_a', name: 'MemberA', activeTenantId: 't_alpha' },
    { id: 'u_lead_b', name: 'LeadB', activeTenantId: 't_beta' },
    { id: 'u_out', name: 'Outsider', activeTenantId: 't_alpha' },
    { id: 'u_dual', name: 'Dual', activeTenantId: 't_beta' }, // active in beta, even if synced in alpha earlier
  ];
  const org = createOrgStore({ file: null });
  const byId = id => users.find(u => u.id === id) || null;
  const { can } = createPermissions({ org, userById: byId, isAdmin: u => !!u?.admin, flags: () => ({ trainers: true, sharing: true }) });

  org.upsertTenantGym({ id: 'g_a1', name: 'Alpha', tenantId: 't_alpha' });
  org.upsertTenantGym({ id: 'g_b1', name: 'Beta', tenantId: 't_beta' });
  org.syncTenantRoles('u_lead_a', { tenantId: 't_alpha', trainingRoles: { gyms: [{ gymId: 'g_a1', role: 'lead', canManageEquipment: true }] } });
  org.syncTenantRoles('u_lead_ro', { tenantId: 't_alpha', trainingRoles: { gyms: [{ gymId: 'g_a1', role: 'lead', canManageEquipment: false }] } });
  org.syncTenantRoles('u_tr_a', { tenantId: 't_alpha', trainingRoles: { gyms: [{ gymId: 'g_a1', role: 'trainer' }] } });
  org.syncTenantRoles('u_dual', { tenantId: 't_alpha', trainingRoles: { gyms: [{ gymId: 'g_a1', role: 'trainer' }] } });
  org.syncTenantRoles('u_mem_a', { tenantId: 't_alpha', trainingRoles: { gyms: [{ gymId: 'g_a1', role: 'member' }] } });
  org.syncTenantRoles('u_lead_b', { tenantId: 't_beta', trainingRoles: { gyms: [{ gymId: 'g_b1', role: 'lead', canManageEquipment: true }] } });

  // Same-tenant member data works for trainer/lead in t_alpha, blocked for u_dual whose activeTenantId is t_beta
  assert.equal(can(byId('u_tr_a'), 'view', { memberId: 'u_mem_a' }, 'workouts').ok, true);
  assert.equal(can(byId('u_dual'), 'view', { memberId: 'u_mem_a' }, 'workouts').status, 404);
  assert.equal(can(byId('u_lead_b'), 'view', { memberId: 'u_mem_a' }, 'workouts').status, 404);

  // gym:equipment:read
  for (const uid of ['u_admin', 'u_lead_a', 'u_lead_ro', 'u_tr_a', 'u_mem_a']) {
    assert.equal(can(byId(uid), 'gym:equipment:read', { gymId: 'g_a1' }).ok, true, `${uid} can read`);
  }
  for (const uid of ['u_out', 'u_lead_b', 'u_dual']) {
    const r = can(byId(uid), 'gym:equipment:read', { gymId: 'g_a1' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 404, `${uid} gets 404`);
  }

  // gym:equipment:write
  assert.equal(can(byId('u_admin'), 'gym:equipment:write', { gymId: 'g_a1' }).ok, true);
  assert.equal(can(byId('u_lead_a'), 'gym:equipment:write', { gymId: 'g_a1' }).ok, true);
  for (const uid of ['u_lead_ro', 'u_tr_a', 'u_mem_a']) {
    const r = can(byId(uid), 'gym:equipment:write', { gymId: 'g_a1' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 403, `${uid} gets 403`);
  }
  for (const uid of ['u_out', 'u_lead_b', 'u_dual']) {
    const r = can(byId(uid), 'gym:equipment:write', { gymId: 'g_a1' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 404, `${uid} gets 404`);
  }
});

test('projections.js: strips _by and _edit outside allowedActorIds', () => {
  const w = {
    id: 'w1', d: '2026-11-20', start: 1000, end: 2000, name: 'Push',
    entries: [{ id: 'bench', sets: [{ w: 80, r: 5, done: true }] }],
    _by: { kind: 'trainer', id: 'tr_other_tenant', name: 'Other', at: 1000 },
    _edit: { kind: 'trainer', id: 'tr_same_tenant', name: 'Same', at: 1500 }
  };
  const cw = cleanWorkout(w, { allowedActorIds: new Set(['tr_same_tenant']) });
  assert.equal(cw._by, undefined);
  assert.deepEqual(cw._edit, { kind: 'trainer', id: 'tr_same_tenant', name: 'Same', at: 1500 });

  const S = {
    unit: 'kg',
    workouts: [w],
    routines: [{ id: 'r1', name: 'R', ex: [{ id: 'bench' }], _by: { kind: 'trainer', id: 'tr_other_tenant', name: 'Other' } }],
    bodyweight: [{ d: '2026-11-20', w: 75, _by: { kind: 'trainer', id: 'tr_other_tenant', name: 'Other', at: 1000 } }]
  };
  const proj = project(S, { metrics: 'view', workouts: 'view', plans: 'view', bodyweight: 'view' }, {
    today: '2026-11-26',
    allowedActorIds: new Set(['tr_same_tenant'])
  });
  assert.equal(proj.workouts.list[0]._by, undefined);
  assert.equal(proj.workouts.list[0]._edit.id, 'tr_same_tenant');
  assert.equal(proj.plans.routines[0]._by, undefined);
  assert.equal(proj.bodyweight.entries[0]._by, undefined);
});

test('HTTP integration: gym equipment API, tenant-scoped trainer/gym routes & cross-tenant _by stripping', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-mt-http-'));
  fs.writeFileSync(path.join(dataDir, 'secret'), SECRET, { mode: 0o600 });

  const users = [
    { id: 'u_admin', name: 'Admin', admin: true, owner: true, created: '2026-11-01T00:00:00Z' },
    { id: 'u_lead_a', name: 'LeadA', activeTenantId: 't_alpha', created: '2026-11-01T00:00:00Z' },
    { id: 'u_tr_a', name: 'TrainerA', activeTenantId: 't_alpha', created: '2026-11-01T00:00:00Z' },
    { id: 'u_mem_a', name: 'MemA', activeTenantId: 't_alpha', created: '2026-11-01T00:00:00Z' },
    { id: 'u_lead_b', name: 'LeadB', activeTenantId: 't_beta', created: '2026-11-01T00:00:00Z' },
    { id: 'u_tr_b', name: 'TrainerB', activeTenantId: 't_beta', created: '2026-11-01T00:00:00Z' },
    { id: 'u_mem_b', name: 'MemB', activeTenantId: 't_beta', created: '2026-11-01T00:00:00Z' }
  ];
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ users, creds: [], subs: [], invites: [] }));

  const org = createOrgStore({ file: path.join(dataDir, 'org.json') });
  org.upsertTenantGym({ id: 'g_a1', name: 'Alpha', tenantId: 't_alpha' });
  org.upsertTenantGym({ id: 'g_b1', name: 'Beta', tenantId: 't_beta' });
  org.syncTenantRoles('u_lead_a', { tenantId: 't_alpha', trainingRoles: { gyms: [{ gymId: 'g_a1', role: 'lead', canManageEquipment: true }] } });
  org.syncTenantRoles('u_tr_a', { tenantId: 't_alpha', trainingRoles: { gyms: [{ gymId: 'g_a1', role: 'trainer' }] } });
  org.syncTenantRoles('u_mem_a', { tenantId: 't_alpha', trainingRoles: { gyms: [{ gymId: 'g_a1', role: 'member' }] } });
  org.syncTenantRoles('u_lead_b', { tenantId: 't_beta', trainingRoles: { gyms: [{ gymId: 'g_b1', role: 'lead', canManageEquipment: true }] } });
  org.syncTenantRoles('u_tr_b', { tenantId: 't_beta', trainingRoles: { gyms: [{ gymId: 'g_b1', role: 'trainer' }] } });
  org.syncTenantRoles('u_mem_b', { tenantId: 't_beta', trainingRoles: { gyms: [{ gymId: 'g_b1', role: 'member' }] } });

  const today = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dataDir, 'state-u_mem_a.json'), JSON.stringify({
    unit: 'kg', _rev: 1,
    workouts: [{
      id: 'w1', d: today, start: 1000, end: 2000, name: 'Push',
      entries: [{ id: 'bench', sets: [{ w: 80, r: 5, done: true }] }],
      _by: { kind: 'trainer', id: 'u_tr_b', name: 'TrainerB', at: 1000 },
      _edit: { kind: 'trainer', id: 'u_tr_a', name: 'TrainerA', at: 1500 }
    }]
  }));

  const child = spawn(process.execPath, ['server.js'], {
    cwd: API, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN: 'http://localhost:8080', RP_ID: 'localhost', TRAINERS: 'on' }
  });
  let log = '';
  child.stdout.on('data', d => log += d);
  child.stderr.on('data', d => log += d);
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const port = await boundPort(child, () => log);
  const call = async (uid, method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(uid ? { Cookie: `gymsid=${mint(uid)}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  // Equipment API RBAC & isolation
  const payload = {
    accV: 3,
    equipment: ['barbell', 'dumbbell'],
    machines: ['leg-press'],
    kit: ['Battle Ropes'],
    barDefaults: { barbell: 20 },
    plates: { kg: { '20': 4 }, lb: {} },
    dumbbells: { kg: [10, 20], lb: [] },
    stackWeights: { 'leg-press': { unit: 'kg', step: 5, max: 200 } }
  };
  assert.equal((await call('u_tr_a', 'PUT', '/api/gym/g_a1/equipment', payload)).status, 403);
  assert.equal((await call('u_mem_a', 'PUT', '/api/gym/g_a1/equipment', payload)).status, 403);
  assert.equal((await call('u_lead_b', 'PUT', '/api/gym/g_a1/equipment', payload)).status, 404);
  assert.equal((await call('u_lead_b', 'GET', '/api/gym/g_a1/equipment')).status, 404);

  const putRes = await call('u_lead_a', 'PUT', '/api/gym/g_a1/equipment', payload);
  assert.equal(putRes.status, 200);
  assert.equal(putRes.body.gymId, 'g_a1');
  assert.equal(putRes.body.tenantId, 't_alpha');
  assert.equal(putRes.body.updatedBy, 'u_lead_a');
  assert.deepEqual(putRes.body.equipment, ['barbell', 'dumbbell']);

  const memGet = await call('u_mem_a', 'GET', '/api/gym/g_a1/equipment');
  assert.equal(memGet.status, 200);
  assert.deepEqual(memGet.body.machines, ['leg-press']);

  // Trainer & gym routes tenant scoping + _by/_edit sanitization
  assert.equal((await call('u_lead_b', 'GET', '/api/gym?id=g_a1')).status, 404);
  const gymA = await call('u_lead_a', 'GET', '/api/gym?id=g_a1');
  assert.equal(gymA.status, 200);
  assert.equal(gymA.body.members.length, 1);
  assert.equal(gymA.body.members[0].member.id, 'u_mem_a');

  const trList = await call('u_tr_a', 'GET', `/api/trainer/members?today=${today}`);
  assert.equal(trList.status, 200);
  assert.equal(trList.body.members.length, 1);

  const detail = await call('u_tr_a', 'GET', `/api/trainer/member?id=u_mem_a&today=${today}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.workouts.list[0]._by, undefined, 'cross-tenant trainer _by stripped');
  assert.equal(detail.body.workouts.list[0]._edit.id, 'u_tr_a', 'same-tenant trainer _edit kept');
});
