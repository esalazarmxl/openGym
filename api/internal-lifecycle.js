/* Server-to-server lifecycle webhook (POST /api/internal/lifecycle) and shared multi-tenant
 * claim sanitizers (docs/MULTI_TENANT_OIDC_CONTRACT.md).
 *
 * Authenticates via HMAC-SHA256 over "${timestamp}.${eventId}.${rawBody}" using
 * TRAINING_LIFECYCLE_HMAC_SECRET (or *_FILE), enforces a ±300s anti-replay window, and
 * persists processed event IDs in DATA_DIR/lifecycle-events.json for >= 48 hours.
 * Personal training history (state-<uid>.json) is NEVER deleted on suspension, expiry,
 * member offboarding, or organization offboarding. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './durable.js';
import { readSecretEnv } from './oidc/config.js';

const REPLAY_WINDOW_SEC = 300;
const RETENTION_MS = 72 * 3600 * 1000; // >= 48h deduplication retention
const MAX_BODY_BYTES = 1024 * 1024;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TENANT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const EVENT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const VALID_STATUSES = new Set(['active', 'staff_exempt', 'expired', 'suspended']);
const VALID_ROLES = new Set(['lead', 'trainer', 'member']);

const cleanStr = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');

export function sanitizeLogoUrl(v) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!s || s.length > 512 || s.includes('\\')) return null;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export function sanitizeBranding(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const out = {};
  const name = cleanStr(b.name, 80);
  if (name) out.name = name;
  const logoUrl = sanitizeLogoUrl(b.logoUrl);
  if (logoUrl) out.logoUrl = logoUrl;
  for (const k of ['primaryColor', 'accentColor', 'primaryContrast']) {
    if (typeof b[k] === 'string' && HEX_COLOR_RE.test(b[k].trim())) out[k] = b[k].trim();
  }
  return Object.keys(out).length ? out : null;
}

export function sanitizeTenantId(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return TENANT_ID_RE.test(s) ? s : null;
}

export function sanitizeGyms(gyms, tenantId) {
  if (!Array.isArray(gyms)) return [];
  const out = [];
  for (const g of gyms) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
    const id = typeof g.id === 'string' ? g.id.trim() : '';
    if (!ID_RE.test(id)) continue;
    if (g.tenantId != null && String(g.tenantId).trim() !== tenantId) continue;
    const name = cleanStr(g.name, 80) || id;
    const contact = cleanStr(g.contact, 200);
    out.push({ id, name, tenantId, ...(contact ? { contact } : {}), ...(g.disabled === true ? { disabled: true } : {}) });
    if (out.length >= 200) break;
  }
  return out;
}

export function sanitizeTrainingRoles(tr, tenantId) {
  if (!tr || typeof tr !== 'object' || Array.isArray(tr)) return null;
  const trTenant = tr.tenantId != null ? sanitizeTenantId(String(tr.tenantId)) : tenantId;
  const tenantMatches = !tr.tenantId || trTenant === tenantId;
  const gyms = [];
  if (tenantMatches && Array.isArray(tr.gyms)) {
    for (const entry of tr.gyms) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const gymId = typeof entry.gymId === 'string' ? entry.gymId.trim() : '';
      if (!ID_RE.test(gymId) || !VALID_ROLES.has(entry.role)) continue;
      gyms.push({
        gymId,
        role: entry.role,
        canManageEquipment: entry.canManageEquipment === true,
        canAssignWorkouts: entry.canAssignWorkouts === true
      });
      if (gyms.length >= 200) break;
    }
  }
  return {
    instanceAdmin: tr.instanceAdmin === true,
    tenantId,
    gyms
  };
}

export function sanitizeMembershipStatus(v, fallback = 'active') {
  return typeof v === 'string' && VALID_STATUSES.has(v) ? v : fallback;
}

export function sanitizeExpiresAt(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().slice(0, 64);
  if (!s) return null;
  return Number.isFinite(Date.parse(s)) ? s : null;
}

export function parseTenantClaims(claims) {
  if (!claims || typeof claims !== 'object') return null;
  const tenantId = sanitizeTenantId(claims.tenant_id);
  if (!tenantId) return null;
  return {
    tenantId,
    branding: sanitizeBranding(claims.tenant_branding),
    gyms: sanitizeGyms(claims.gyms, tenantId),
    trainingRoles: sanitizeTrainingRoles(claims.training_roles, tenantId),
    membershipStatus: sanitizeMembershipStatus(claims.membership_status, 'active'),
    membershipExpiresAt: sanitizeExpiresAt(claims.membership_expires_at)
  };
}

export function applyAdminRoleFromTenant(user, trainingRoles, isAdminFn) {
  if (!trainingRoles || typeof trainingRoles.instanceAdmin !== 'boolean') return;
  if (trainingRoles.instanceAdmin) {
    if (!isAdminFn(user)) {
      user.admin = true;
      user.adminFrom = 'oidc';
    }
  } else if (user.adminFrom === 'oidc' && !user.owner) {
    delete user.admin;
    delete user.adminFrom;
  }
}

export function effectiveMembershipStatus(ctx, nowMs = Date.now()) {
  if (!ctx || typeof ctx !== 'object') return 'active';
  if (ctx.membershipStatus === 'staff_exempt') return 'staff_exempt';
  if (ctx.membershipStatus === 'suspended') return 'suspended';
  if (ctx.membershipStatus === 'expired') return 'expired';
  if (typeof ctx.membershipExpiresAt === 'string') {
    const exp = Date.parse(ctx.membershipExpiresAt);
    if (Number.isFinite(exp) && exp <= nowMs) return 'expired';
  }
  return ctx.membershipStatus || 'active';
}

export function membershipGateError(user, nowMs = Date.now()) {
  const tid = user?.activeTenantId;
  if (!tid) return null;
  const ctx = user.tenantContexts?.[tid];
  if (!ctx) return null;
  const status = effectiveMembershipStatus(ctx, nowMs);
  if (status === 'suspended') return { status: 403, code: 'membership-suspended', error: 'your membership is suspended' };
  if (status === 'expired') return { status: 403, code: 'membership-expired', error: 'your membership has expired' };
  return null;
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', d => {
      size += d.length;
      if (size > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        return;
      }
      chunks.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', e => reject(Object.assign(e, { clientGone: true })));
  });
}

export function createLifecycleHandler({
  dataDir,
  env = process.env,
  db,
  saveDb,
  org = null,
  isAdmin = u => !!u?.admin,
  audit = () => {},
  json,
  now = Date.now,
  retentionMs = RETENTION_MS
}) {
  const eventsFile = dataDir ? path.join(dataDir, 'lifecycle-events.json') : null;
  const seenEvents = loadEvents();

  function loadEvents() {
    if (!eventsFile) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.events && typeof parsed.events === 'object' && !Array.isArray(parsed.events)) {
        return { ...parsed.events };
      }
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn('lifecycle-events.json could not be read:', e.message);
    }
    return {};
  }

  function pruneAndPersist(t) {
    for (const [eid, ts] of Object.entries(seenEvents)) {
      if (!Number.isFinite(ts) || t - ts > retentionMs) delete seenEvents[eid];
    }
    if (eventsFile) {
      atomicWrite(eventsFile, JSON.stringify({ v: 1, events: seenEvents }), 0o600);
    }
  }

  function findUser(sub, iss) {
    if (!sub) return null;
    const users = db().users;
    if (iss) {
      const normIss = iss.replace(/\/+$/, '');
      const match = users.find(u => u.oidc?.iss?.replace(/\/+$/, '') === normIss && u.oidc?.sub === sub);
      if (match) return match;
    }
    return users.find(u => u.oidc?.sub === sub || u.id === sub) || null;
  }

  function ensureTenantCtx(user, tenantId, t) {
    if (!user.tenantContexts || typeof user.tenantContexts !== 'object') user.tenantContexts = {};
    if (!user.tenantContexts[tenantId] || typeof user.tenantContexts[tenantId] !== 'object') {
      user.tenantContexts[tenantId] = {
        tenantId,
        gyms: [],
        membershipStatus: 'active',
        membershipExpiresAt: null,
        updatedAt: new Date(t).toISOString()
      };
    }
    return user.tenantContexts[tenantId];
  }

  return async function handleLifecycle(req, res) {
    const secret = readSecretEnv(env, 'TRAINING_LIFECYCLE_HMAC_SECRET');
    if (!secret) {
      return json(res, 503, { error: 'lifecycle webhook not configured', code: 'lifecycle-unconfigured' });
    }

    let rawBody;
    try {
      rawBody = await readRawBody(req);
    } catch (e) {
      if (e.status === 413) return json(res, 413, { error: 'body too large' });
      throw e;
    }

    const eventId = String(req.headers['x-training-event-id'] || '').trim();
    const tsHeader = String(req.headers['x-training-timestamp'] || '').trim();
    const sigHeader = String(req.headers['x-training-signature'] || '').trim();
    const t = now();
    const nowSec = Math.floor(t / 1000);

    if (!EVENT_ID_RE.test(eventId) || !/^\d{1,15}$/.test(tsHeader)) {
      audit(req, 'lifecycle.auth.fail', { ok: false, msg: 'missing-headers' });
      return json(res, 401, { error: 'invalid lifecycle headers', code: 'invalid-signature' });
    }
    const tsNum = Number(tsHeader);
    if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > REPLAY_WINDOW_SEC) {
      audit(req, 'lifecycle.auth.fail', { ok: false, msg: 'stale-timestamp' });
      return json(res, 401, { error: 'stale lifecycle timestamp', code: 'stale-timestamp' });
    }
    const sigMatch = /^sha256=([0-9a-f]{64})$/i.exec(sigHeader);
    if (!sigMatch) {
      audit(req, 'lifecycle.auth.fail', { ok: false, msg: 'bad-signature-format' });
      return json(res, 401, { error: 'invalid lifecycle signature', code: 'invalid-signature' });
    }
    const expected = crypto.createHmac('sha256', secret).update(`${tsHeader}.${eventId}.${rawBody}`).digest();
    const actual = Buffer.from(sigMatch[1], 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      audit(req, 'lifecycle.auth.fail', { ok: false, msg: 'signature-mismatch' });
      return json(res, 401, { error: 'invalid lifecycle signature', code: 'invalid-signature' });
    }

    let body;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return json(res, 400, { error: 'invalid json', code: 'invalid-json' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json(res, 400, { error: 'invalid json', code: 'invalid-json' });
    }

    // Deduplicate only after verifying authentic signature.
    if (Object.hasOwn(seenEvents, eventId) && t - seenEvents[eventId] <= retentionMs) {
      return json(res, 200, { ok: true, duplicate: true, eventId });
    }

    const type = String(body.type || body.event || body.eventType || '').trim();
    const tenantId = sanitizeTenantId(String(body.tenantId ?? body.tenant_id ?? body.organizationId ?? body.organization_id ?? ''));
    if (!tenantId) {
      return json(res, 400, { error: 'tenantId required', code: 'bad-tenant' });
    }

    const subRaw = body.sub ?? body.userId ?? body.user_id;
    const sub = typeof subRaw === 'string' && subRaw.trim() ? subRaw.trim() : null;
    const iss = typeof body.iss === 'string' && body.iss.trim() ? body.iss.trim() : null;

    if (type !== 'organization.offboarded' && !sub) {
      return json(res, 400, { error: 'sub or userId required', code: 'bad-subject' });
    }

    let handled = true;
    switch (type) {
      case 'member.suspended': {
        const user = findUser(sub, iss);
        if (!user) { handled = false; break; }
        const ctx = ensureTenantCtx(user, tenantId, t);
        ctx.membershipStatus = 'suspended';
        ctx.updatedAt = new Date(t).toISOString();
        saveDb();
        break;
      }
      case 'member.expired': {
        const user = findUser(sub, iss);
        if (!user) { handled = false; break; }
        const ctx = ensureTenantCtx(user, tenantId, t);
        ctx.membershipStatus = 'expired';
        const exp = sanitizeExpiresAt(body.membershipExpiresAt ?? body.membership_expires_at);
        if (exp) ctx.membershipExpiresAt = exp;
        ctx.updatedAt = new Date(t).toISOString();
        saveDb();
        break;
      }
      case 'member.reactivated': {
        const user = findUser(sub, iss);
        if (!user) { handled = false; break; }
        const ctx = ensureTenantCtx(user, tenantId, t);
        ctx.membershipStatus = sanitizeMembershipStatus(body.membershipStatus ?? body.membership_status, 'active');
        if (body.membershipExpiresAt !== undefined || body.membership_expires_at !== undefined) {
          ctx.membershipExpiresAt = sanitizeExpiresAt(body.membershipExpiresAt ?? body.membership_expires_at);
        } else if (ctx.membershipExpiresAt && Date.parse(ctx.membershipExpiresAt) <= t) {
          ctx.membershipExpiresAt = null;
        }
        ctx.updatedAt = new Date(t).toISOString();
        saveDb();
        break;
      }
      case 'member.offboarded': {
        const user = findUser(sub, iss);
        if (!user) { handled = false; break; }
        if (user.tenantContexts && typeof user.tenantContexts === 'object') {
          delete user.tenantContexts[tenantId];
        }
        if (user.activeTenantId === tenantId) {
          delete user.activeTenantId;
          user.sv = (user.sv || 0) + 1;
        }
        if (org) org.offboardMemberFromTenant(user.id, tenantId);
        saveDb();
        break;
      }
      case 'user.role_or_gym_changed': {
        const user = findUser(sub, iss);
        if (!user) { handled = false; break; }
        const ctx = ensureTenantCtx(user, tenantId, t);
        if (body.gyms !== undefined) ctx.gyms = sanitizeGyms(body.gyms, tenantId);
        const rawTr = body.trainingRoles ?? body.training_roles;
        if (rawTr !== undefined) {
          const tr = sanitizeTrainingRoles(rawTr, tenantId);
          if (tr) {
            ctx.trainingRoles = tr;
            applyAdminRoleFromTenant(user, tr, isAdmin);
          }
        }
        const rawBranding = body.tenantBranding ?? body.tenant_branding ?? body.branding;
        if (rawBranding !== undefined) {
          const b = sanitizeBranding(rawBranding);
          if (b) ctx.branding = b;
          else delete ctx.branding;
        }
        const rawStatus = body.membershipStatus ?? body.membership_status;
        if (rawStatus !== undefined) ctx.membershipStatus = sanitizeMembershipStatus(rawStatus, ctx.membershipStatus || 'active');
        if (Object.hasOwn(body, 'membershipExpiresAt') || Object.hasOwn(body, 'membership_expires_at')) {
          const rawExp = Object.hasOwn(body, 'membershipExpiresAt') ? body.membershipExpiresAt : body.membership_expires_at;
          ctx.membershipExpiresAt = sanitizeExpiresAt(rawExp);
        }
        ctx.updatedAt = new Date(t).toISOString();
        if (org) {
          org.syncTenantRoles(user.id, {
            tenantId,
            gyms: ctx.gyms || [],
            trainingRoles: ctx.trainingRoles || {}
          });
        }
        saveDb();
        break;
      }
      case 'organization.offboarded': {
        if (org) org.offboardTenant(tenantId);
        for (const u of db().users) {
          let changed = false;
          if (u.tenantContexts && Object.hasOwn(u.tenantContexts, tenantId)) {
            delete u.tenantContexts[tenantId];
            changed = true;
          }
          if (u.activeTenantId === tenantId) {
            delete u.activeTenantId;
            u.sv = (u.sv || 0) + 1;
            changed = true;
          }
          if (changed) { /* saved once below */ }
        }
        saveDb();
        break;
      }
      default:
        return json(res, 400, { error: 'unknown lifecycle event type', code: 'unknown-event' });
    }

    seenEvents[eventId] = t;
    pruneAndPersist(t);
    audit(req, `lifecycle.${type}`, { msg: `${tenantId}${sub ? ' ' + sub : ''}` });
    json(res, 200, { ok: true, eventId, type, handled });
  };
}
