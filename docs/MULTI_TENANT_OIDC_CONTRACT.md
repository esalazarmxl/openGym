# Multi-Tenant OIDC & Gym Equipment Contract

This document defines the open, provider-agnostic network contract supported by this `openGym` fork for multi-tenant, multi-gym deployments behind a parent identity provider (IdP) and reverse proxy.

## 1. Deployment Environment Variables

| Variable | Description | Example |
| :--- | :--- | :--- |
| `BASE_PATH` | Subpath prefix when served under an existing origin (no trailing slash). | `/train` |
| `EMBEDDED_PWA` | Set to `1` to omit `<link rel="manifest">` so the parent origin provides a single unified PWA manifest. | `1` |
| `OIDC_ONLY` | Set to `1` to disable local password/passkey login and require OIDC sign-in. | `1` |
| `ALLOW_GUEST` | Set to `0` to disable unauthenticated guest mode. | `0` |
| `INVITE_ONLY` | Set to `1` to disallow open self-registration outside OIDC provisioning. | `1` |
| `TRAINERS` | Enable trainer/gym coordination (`on` / `off`). | `on` |
| `ALLOW_MEMBER_MEDIA_UPLOADS` | Set to `0` to disable member photo/video uploads on server and UI. | `0` |
| `CHECKIN_ENABLED` | Set to `0` to disable internal gym check-in QR/barcode storage. | `0` |
| `SEASONAL_THEMES` | Set to `0` to keep the configured brand/tenant palette active year-round. | `0` |
| `COACH_ENABLED` | Set to `0` to disable AI coach endpoints and UI. | `0` |
| `LIBRARY_ENABLED` | Set to `0` to disable the community sharing library endpoints and UI. | `0` |
| `ICS_CALENDAR` | Set to `0` to disable `.ics` calendar feeds. | `0` |
| `INTEGRATIONS` | Set to `0` to disable outbound user webhook/Strava integrations. | `0` |
| `API_TOKENS` | Set to `0` to disable scoped `ogt_` API tokens. | `0` |
| `MCP_ENABLED` | Set to `0` to disable remote MCP endpoints. | `0` |
| `TRAINING_LIFECYCLE_HMAC_SECRET` | Shared secret used to verify HMAC-SHA256 signatures on `POST /api/internal/lifecycle`. | `<secret>` |

## 2. Multi-Tenant OIDC Claims

In addition to standard OIDC claims (`iss`, `sub`, `aud`, `exp`, `iat`, `nonce`, `email`, `email_verified`, `name`, `locale`), the IdP may provide the following claims in the RS256 ID token and/or `userinfo` response:

```json
{
  "sub": "user:1042",
  "tenant_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "tenant_branding": {
    "name": "Example Athletics",
    "logoUrl": "/uploads/orgs/3fa85f64/logo.png",
    "primaryColor": "#06b6d4",
    "accentColor": "#8b5cf6",
    "primaryContrast": "#0a0f1d"
  },
  "gyms": [
    {
      "id": "gym_12",
      "name": "Downtown Branch",
      "tenantId": "3fa85f64-5717-4562-b3fc-2c963f66afa6"
    }
  ],
  "training_roles": {
    "instanceAdmin": false,
    "tenantId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "gyms": [
      {
        "gymId": "gym_12",
        "role": "member",
        "canManageEquipment": false,
        "canAssignWorkouts": false
      }
    ]
  },
  "membership_status": "active",
  "membership_expires_at": "2026-12-31T23:59:59Z"
}
```

### Claim Semantics

- **Single User Profile (`sub`):** Personal training history (`state-<uid>.json`) is keyed by the canonical user identity `(iss, sub)` so a member retains their history when belonging to multiple organizations.
- **Tenant Isolation (`tenant_id`):** All organizational entities (gyms, staff, memberships, grants, equipment profiles) are scoped by `tenantId`. Cross-tenant access fails closed with `404`.
- **White-Label Branding (`tenant_branding`):** Hex colors must match `^#[0-9a-fA-F]{6}$` and `logoUrl` must be a relative path or `https://` URL.
- **Membership Enforcement (`membership_status`, `membership_expires_at`):**
  - `"active"` or `"staff_exempt"`: full access according to `training_roles`.
  - `"expired"` or `"suspended"`: blocks training access within the active `tenant_id` (both online and offline when `membership_expires_at` is in the past) while preserving the user's underlying `state-<uid>.json` history.

## 3. Authenticated Lifecycle Webhook (`POST /api/internal/lifecycle`)

Internal server-to-server endpoint for immediate membership/role revocation and organization offboarding.

### Required Headers

- `X-Training-Event-Id`: Unique UUID v4 per event (idempotency key, deduplicated for at least 24 hours).
- `X-Training-Timestamp`: Unix epoch seconds (`±300s` anti-replay window).
- `X-Training-Signature`: `sha256=<hex>` computed as `HMAC-SHA256(TRAINING_LIFECYCLE_HMAC_SECRET, "${timestamp}.${eventId}.${rawBody}")` and verified in constant time.

### Supported Event Types

- `member.suspended`
- `member.expired`
- `member.reactivated`
- `member.offboarded`
- `user.role_or_gym_changed`
- `organization.offboarded`

Personal user training state (`state-<uid>.json`) is preserved across `member.suspended`, `member.expired`, `member.offboarded`, and `organization.offboarded` events.

## 4. Gym Equipment Profile API (`GET/PUT /api/gym/:gymId/equipment`)

Allows authorized gym leads (`canManageEquipment: true` for that `gymId` and `tenantId`) or instance admins to configure a branch's canonical equipment inventory, which members of that gym inherit automatically as their active gym profile.

```json
{
  "gymId": "gym_12",
  "tenantId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "accV": 3,
  "equipment": ["barbell", "dumbbell", "cable", "leverage machine", "bench", "adjustable bench", "pull-up bar"],
  "machines": ["leg-press", "lat-pulldown"],
  "kit": ["Battle Ropes"],
  "barDefaults": { "barbell": 20, "ez barbell": 10 },
  "plates": { "kg": { "25": 4, "20": 6, "10": 4, "5": 4, "2.5": 4, "1.25": 4 }, "lb": {} },
  "dumbbells": { "kg": [2, 4, 6, 8, 10, 12.5, 15, 20, 25, 30], "lb": [] },
  "stackWeights": { "leg-press": { "unit": "kg", "step": 5, "max": 200 } },
  "updatedAt": "2026-11-26T18:00:00Z",
  "updatedBy": "user:1001"
}
```

- `GET`: Accessible to active `lead`, `trainer`, or `member` of `(tenantId, gymId)` and instance admins; returns `404` for cross-tenant or non-member requests.
- `PUT`: Accessible only to active `lead` with `canManageEquipment: true` in `(tenantId, gymId)` or instance admins; returns `403` for `trainer`/`member` in the same gym and `404` cross-tenant.
