# RehearsalHub API (`rehearsalhub-api`)

Multi-tenant REST and WebSocket backend powering the Loveworld Singers Rehearsal Hub Web Portal, Singer Mobile App, and Admin Mobile App.

## Stack
- **Runtime**: Node.js + TypeScript (`tsx` in development, `tsc` for production builds)
- **Framework**: Express 4 + `ws` (WebSocket server)
- **Database**: PostgreSQL via Prisma 7 (`@prisma/adapter-pg`)
- **Storage**: Cloudflare R2 (`@aws-sdk/client-s3`)
- **Realtime Media**: LiveKit (`livekit-server-sdk`)

## Project Structure
```text
src/
  auth/          # JWT signing, refresh tokens, password/KingsChat login, permissions, middleware
  lib/           # Prisma singleton and shared data helpers
  middleware/    # Multi-tenant scope resolution (HQ / Zone / Church)
  routes/        # Domain route modules (songs, masterSongs, praise-nights, media, upload, profiles, chats, subgroups, attendance)
  services/      # External integrations (Cloudflare R2, email, notifications)
  ws/            # WebSocket broadcast hub
prisma/
  schema.prisma  # Relational database schema
```

## Getting Started

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure `.env` with `DATABASE_URL`, `JWT_SECRET`, `R2_*` credentials, and optional `LIVEKIT_*` keys.
3. Generate Prisma client and start development server:
   ```bash
   npm run dev
   ```

## Scripts
- `npm run dev` — Start hot-reloading development server (`tsx watch src/index.ts`)
- `npm run build` — Generate Prisma client and compile TypeScript to `dist/`
- `npm start` — Run compiled production server (`node dist/index.js`)
- `npx tsc --noEmit` — Type-check without emitting build artifacts

## Authorization Model
- Full administrative roles (`HQ_ADMIN`, `ZONE_ADMIN`, `GROUP_ADMIN`) are resolved from relational `memberships`.
- Granular admin screen access (`adminScreens`) is stored in `settings` (`profile_meta_<userId>`) and embedded in signed access tokens.
- Tenant isolation is enforced via `req.tenant` populated by `requireAuth` and `resolveTenantScope`.

