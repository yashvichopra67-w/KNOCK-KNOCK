# HostelDrop — Room-to-Room Hostel Quick-Commerce

HostelDrop is a mobile-first room-to-room hostel quick-commerce web app backed by Supabase (PostgreSQL, Row Level Security, Realtime, Storage, and `SECURITY DEFINER` Postgres RPCs) and Next.js App Router.

## Architecture Overview

- **Buyer App (`/`)**: Polls `get_catalog_availability()` (via `/api/catalog`) and `get_my_active_order` / `get_buyer_dashboard` (via `/api/buyer`) every 5 seconds. Never subscribes to raw public tables.
- **Retailer App (`/retailer`)**: Supports creating new seller accounts (`POST /api/retailer/register` → `register_retailer` RPC) and multi-device sign-in/sign-out (`POST /api/retailer/login` with bcrypt PIN check + 5 attempts / 15 minutes rate limit per room and IP; `POST /api/retailer/logout` clears only the calling device's cookie without disrupting active room heartbeats on other devices). Subscribes to authenticated Supabase Realtime (`retailer:<room_number>`) scoped strictly to its own `room_number`. Never receives `order_secrets` or `retailer_credentials`.
- **Admin Console (`/admin`)**: Protected by `ADMIN_ACCESS_KEY` (`/api/admin/auth` + `/api/admin`), manages Khata settlements, temporary closures, flagged order unlocks, product catalog audits, Supabase Storage product image uploads (`product-images` bucket via `/api/admin/upload`), and product image generation (`/api/admin/generate-image`, using `GEMINI_API_KEY` or `OPENAI_API_KEY` when configured with a graceful SVG fallback).
- **Database Isolation**: RLS is enabled on all tables (`products`, `retailers`, `retailer_credentials`, `retailer_stock`, `consumer_devices`, `orders`, `order_items`, `order_secrets`, `seller_refusal_logs`, `reward_claims`, `retailer_login_attempts`). Direct client writes are blocked; `retailer_credentials` and `order_secrets` have zero `anon`/`public` RLS access. All mutations run inside atomic `SECURITY DEFINER` RPCs with `FOR UPDATE` row locks.

## Supabase Setup

1. Create a new Supabase project.
2. Open the **SQL Editor** (or use Supabase CLI) and run the migrations in order:
   - `supabase/migrations/0001_hosteldrop_schema_and_rls.sql`
   - `supabase/migrations/0002_hosteldrop_rpcs.sql`
   - `supabase/migrations/0003_register_retailer_rpc.sql`
3. Copy `.env.example` to `.env.local` and fill in your credentials:
   ```bash
   NEXT_PUBLIC_SUPABASE_URL=https://your-project-ref.supabase.co
   NEXT_PUBLIC_SUPABASE_ANON_KEY=your-supabase-anon-key
   SUPABASE_SERVICE_ROLE_KEY=your-supabase-service-role-key
   RETAILER_JWT_SECRET=your-supabase-jwt-secret
   ADMIN_ACCESS_KEY=your-strong-admin-access-key
   ADMIN_UPI_ID=hosteldrop.admin@upi
   ```
   > **Realtime Tip:** Set `RETAILER_JWT_SECRET` to your **Supabase Project JWT Secret** (Project Settings → API → JWT Settings) so room-scoped Realtime subscriptions (`supabase.realtime.setAuth`) validate natively against Supabase RLS (`auth.jwt() ->> 'room_number'`).
4. Seed the 15 master catalog products, 4 demo retailers (`101`/`1111`, `204`/`2222`, `308`/`3333`, `412`/`4444`), bcrypt credentials, initial stock, and the `product-images` Storage bucket:
   ```bash
   npm run seed
   ```
   *(Alternatively, run `supabase/seed.sql` directly in the Supabase SQL Editor.)*

## Local Development & Testing

```bash
npm install
npm run dev
```

Run tests, linter, and production build:
```bash
npm test
npm run lint
npm run build
```

## Vercel Deployment Instructions

1. Push the repository to GitHub / GitLab / Bitbucket.
2. Import the project in [Vercel](https://vercel.com/new) (Framework Preset: **Next.js**).
3. Add all environment variables from `.env.example` in **Vercel → Project Settings → Environment Variables** (`Production`, `Preview`, and `Development`):
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `RETAILER_JWT_SECRET` (match your Supabase Project JWT Secret for authenticated Realtime)
   - `ADMIN_ACCESS_KEY`
   - `ADMIN_UPI_ID`
4. Deploy the project. Vercel builds the Next.js App Router API routes and client pages automatically.
5. Verify on multiple phones:
   - Open `/` on Phone A (Buyer) and `/retailer` on Phone B (Retailer Room `101`, PIN `1111`).
   - Place an order on Phone A; Phone B receives it via Realtime, verify the handover letter (`A`/`K`/`P`/`T`), and confirm persistence across reloads.
   - *(Optional)* Schedule a Vercel Cron or Supabase `pg_cron` job calling `SELECT public.expire_stale_orders();` every minute if no buyers/sellers are active (active requests also expire stale orders automatically).
