# Lock In — Low-Level Design (v1.1, web + PWA)

Social accountability app: match with partners nearby, in your region, or remotely; sign a pact; check in daily; consequences for missing. Privacy-first, minimal, web-only PWA. Launch region: Delhi NCR.

## 1. Stack, conventions, repository layout

- TypeScript everywhere, pnpm.
- One Next.js app (App Router). Server Components read, Server Actions write. No separate API service, no client state library.
- UI: Tailwind CSS + shadcn/ui. Mobile-first, single column, max width 480px, one accent colour, dark mode.
- Data and auth: Supabase Postgres + Supabase Auth (email magic link, Google). Supabase CLI for local dev and migrations.
- DB access: Drizzle ORM over postgres-js via the Supabase pooler in transaction mode (`prepare: false`). Hand-written SQL migrations in `supabase/migrations` are the source of truth; `lib/db/schema.ts` mirrors them.
- Validation: zod on every Server Action input.
- Dates: `date-fns` + `@date-fns/tz`. Local dates are `YYYY-MM-DD` strings inside the domain layer.
- Location: `ngeohash`, browser only.
- Push: `web-push` with VAPID. Email: Resend.
- AI: provider-agnostic gateway (section 8).
- Tests: Vitest (unit + integration), Playwright (one end-to-end happy path).
- Hosting: Vercel (app), Supabase Cloud (data). Scheduled tick via Supabase `pg_cron` + `pg_net` every 15 minutes.
- Development environment: Ubuntu on WSL2, Docker Desktop for local Supabase.

Two rules apply everywhere:
- Close before you change: any action that changes a member's day state or pact rules (check-in, excuse, amendment) first catches up that member's unclosed past days in the same transaction.
- The browser never touches tables. It uses Supabase only for the auth session. All reads and writes go through server code. RLS is enabled on every table with no policies, so the public Supabase API exposes nothing.

Repository layout:

```
lock-in/
  AGENTS.md
  docs/design.md
  supabase/migrations/*.sql
  supabase/seed.sql
  public/sw.js                     service worker: push, click, shell cache
  public/icons/*
  app/
    manifest.ts
    page.tsx                       landing
    login/page.tsx
    auth/callback/route.ts
    (app)/layout.tsx               auth guard + bottom nav
    (app)/onboarding/page.tsx
    (app)/today/page.tsx
    (app)/discover/page.tsx
    (app)/proposals/page.tsx
    (app)/pact/[id]/page.tsx
    (app)/history/page.tsx
    (app)/settings/page.tsx
    api/cron/tick/route.ts
  proxy.ts                         session refresh (middleware.ts on older Next)
  lib/
    env.server.ts                  server-only, zod-validated secrets
    env.public.ts                  NEXT_PUBLIC_ variables only
    regions.ts                     region definitions (geohash prefix sets)
    crypto.ts                      AES-256-GCM for notes
    domain/                        pure, framework-free, fully unit tested
      dates.ts schedule.ts close.ts checkin.ts rules.ts amendment.ts reliability.ts scoring.ts
    db/schema.ts db/client.ts db/queries/*.ts
    actions/                       server actions per module
      profile.ts matching.ts pacts.ts amendments.ts checkins.ts notes.ts push.ts safety.ts ai.ts
    jobs/tick.ts                   expire, close, remind, cleanup
    ai/gateway.ts ai/redact.ts ai/tasks/*.ts
    ai/providers/aisdk.ts ai/providers/openai-compatible.ts
    notify/push.ts notify/email.ts notify/events.ts
    auth/require-user.ts
  components/
  tests/unit tests/integration tests/e2e
```

Environment variables:
- Public: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, NEXT_PUBLIC_VAPID_PUBLIC_KEY.
- Server: SUPABASE_SERVICE_ROLE_KEY, DATABASE_URL, NOTES_ENC_KEY, VAPID_PRIVATE_KEY, CRON_SECRET, RESEND_API_KEY, APP_URL.
- AI (all optional; AI is disabled when AI_PROVIDER is empty): AI_PROVIDER, AI_MODEL, AI_API_KEY, AI_BASE_URL.

## 2. Component map

- Auth (`lib/auth`, `app/login`, `auth/callback`, `proxy.ts`): magic link and Google sign-in, session cookies via `@supabase/ssr`, `requireUser()` verifies the user and returns their profile or redirects.
- Profile (`actions/profile.ts`): onboarding, profile edits, location mode, notification and AI settings, export, account deletion.
- Regions (`lib/regions.ts`): region definitions and geohash-to-region lookup.
- Matching (`actions/matching.ts`, `domain/scoring.ts`, `db/queries/candidates.ts`): SQL hard filter, TypeScript scoring, top 5.
- Pacts (`actions/pacts.ts`, `domain/rules.ts`): propose, accept, decline, cancel, leave, renew, state transitions.
- Amendments (`actions/amendments.ts`, `domain/amendment.ts`): propose and respond to rule changes.
- Check-ins (`actions/checkins.ts`, `domain/checkin.ts`): check-in, excuse, vouch.
- Enforcement (`jobs/tick.ts`, `domain/close.ts`, `api/cron/tick`): close past days, misses, breaks, completions, expiries, cleanup.
- Reliability (`domain/reliability.ts`): 0–100 score.
- Notes (`actions/notes.ts`, `lib/crypto.ts`): encrypted partner thread, 30-day retention.
- Notifications (`notify/*`, `actions/push.ts`, `public/sw.js`): web push, combined reminders, email fallback.
- AI gateway (`lib/ai`): consent, quota, redaction, provider adapters, typed outputs, graceful fallback.
- Safety (`actions/safety.ts`): block, report, ban flag.
- PWA (`app/manifest.ts`, `public/sw.js`, install components).

## 3. Data model

Nine tables. All timestamps are timestamptz.

```sql
create table profiles (
  id uuid primary key references auth.users on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 30),
  avatar_seed text not null,
  bio text check (char_length(bio) <= 160),
  goal_categories text[] not null default '{}',
  goal_headline text check (char_length(goal_headline) <= 80),
  goal_daily_commitment text check (char_length(goal_daily_commitment) <= 120),
  goal_minimum_version text check (char_length(goal_minimum_version) <= 120),
  commitment smallint not null default 2 check (commitment between 1 and 3),
  languages text[] not null default '{en}',
  timezone text not null,
  location_mode text not null default 'region' check (location_mode in ('nearby','region','remote')),
  geohash5 char(5),
  region text,
  open_to_remote boolean not null default true,
  checkin_pref text not null default 'any' check (checkin_pref in ('morning','afternoon','evening','any')),
  discoverable boolean not null default true,
  reliability smallint not null default 70 check (reliability between 0 and 100),
  rematch_priority_until timestamptz,
  ai_opt_in boolean not null default false,
  ai_calls_date date,
  ai_calls_count smallint not null default 0,
  email_reminders boolean not null default true,
  discreet_notifications boolean not null default false,
  is_banned boolean not null default false,
  age_confirmed_at timestamptz,
  onboarded_at timestamptz,
  created_at timestamptz not null default now(),
  check (location_mode <> 'nearby' or geohash5 is not null),
  check (location_mode <> 'region' or region is not null)
);
create index profiles_geohash_idx on profiles (geohash5) where discoverable and onboarded_at is not null and not is_banned;
create index profiles_region_idx on profiles (region) where discoverable and onboarded_at is not null and not is_banned;
create index profiles_categories_idx on profiles using gin (goal_categories);

create table pacts (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'proposed'
    check (status in ('proposed','active','completed','broken','declined','expired','cancelled')),
  proposer_id uuid not null references profiles on delete cascade,
  invitee_id uuid not null references profiles on delete cascade,
  goal_mode text not null check (goal_mode in ('shared','parallel')),
  shared_goal text check (char_length(shared_goal) <= 120),
  schedule_mask smallint not null check (schedule_mask between 1 and 127),
  duration_days smallint not null check (duration_days between 7 and 90),
  max_consecutive_misses smallint not null default 2 check (max_consecutive_misses between 1 and 5),
  max_total_misses smallint check (max_total_misses between 1 and 30),
  excuses_per_member smallint not null default 2 check (excuses_per_member between 0 and 5),
  proposal_message text check (char_length(proposal_message) <= 200),
  expires_at timestamptz not null,
  activated_at timestamptz,
  ended_at timestamptz,
  end_reason text check (end_reason in ('miss_limit','left','account_deleted','duration_complete')),
  breaker_id uuid references profiles on delete set null,
  pending_terms jsonb,
  pending_by uuid references profiles on delete set null,
  pending_expires_at timestamptz,
  created_at timestamptz not null default now(),
  check (proposer_id <> invitee_id)
);
-- one proposed-or-active pact per pair
create unique index pacts_one_open_per_pair on pacts
  (least(proposer_id, invitee_id), greatest(proposer_id, invitee_id))
  where status in ('proposed','active');
create index pacts_proposal_expiry_idx on pacts (expires_at) where status = 'proposed';
create index pacts_amendment_expiry_idx on pacts (pending_expires_at) where pending_terms is not null;

create table pact_members (
  pact_id uuid not null references pacts on delete cascade,
  user_id uuid not null references profiles on delete cascade,
  is_active boolean not null default false,
  personal_goal text not null check (char_length(personal_goal) <= 120),
  daily_commitment text not null check (char_length(daily_commitment) <= 120),
  minimum_version text check (char_length(minimum_version) <= 120),
  timezone text not null,
  reminder_minute smallint not null default 1200 check (reminder_minute between 0 and 1439),
  start_date date,
  end_date date,
  last_closed_date date,
  last_reminder_date date,
  current_streak smallint not null default 0,
  best_streak smallint not null default 0,
  consecutive_misses smallint not null default 0,
  total_misses smallint not null default 0,
  excuses_used smallint not null default 0,
  primary key (pact_id, user_id)
);
create index pact_members_user_active_idx on pact_members (user_id) where is_active;

-- max 3 active pacts per user; locking the profile row serialises concurrent accepts
create function enforce_max_active_pacts() returns trigger language plpgsql as $$
begin
  if new.is_active and (tg_op = 'INSERT' or not old.is_active) then
    perform 1 from profiles where id = new.user_id for update;
    if (select count(*) from pact_members where user_id = new.user_id and is_active) >= 3 then
      raise exception 'max_active_pacts' using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
create trigger pact_members_max_active
  before insert or update of is_active on pact_members
  for each row execute function enforce_max_active_pacts();

create table day_records (
  pact_id uuid not null,
  user_id uuid not null,
  local_date date not null,
  status text not null check (status in ('done','missed','excused')),
  note_enc text,
  checked_in_at timestamptz,
  vouch text check (vouch in ('vouched','questioned')),
  vouched_at timestamptz,
  primary key (pact_id, user_id, local_date),
  foreign key (pact_id, user_id) references pact_members on delete cascade
);
create index day_records_user_date_idx on day_records (user_id, local_date desc);

create table notes (
  id bigint generated always as identity primary key,
  pact_id uuid not null references pacts on delete cascade,
  author_id uuid references profiles on delete set null,
  body_enc text not null,
  created_at timestamptz not null default now()
);
create index notes_pact_idx on notes (pact_id, created_at desc);

create table reflections (
  pact_id uuid not null,
  user_id uuid not null,
  week_start date not null,
  body_enc text not null,
  created_at timestamptz not null default now(),
  primary key (pact_id, user_id, week_start),
  foreign key (pact_id, user_id) references pact_members on delete cascade
);

create table push_subscriptions (
  id bigint generated always as identity primary key,
  user_id uuid not null references profiles on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);

create table blocks (
  blocker_id uuid not null references profiles on delete cascade,
  blocked_id uuid not null references profiles on delete cascade,
  reason text not null check (reason in ('user','pact_broken')),
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id)
);

create table reports (
  id bigint generated always as identity primary key,
  reporter_id uuid references profiles on delete set null,
  reported_id uuid not null references profiles on delete cascade,
  pact_id uuid references pacts on delete set null,
  reason text not null check (reason in ('harassment','spam','inappropriate','other')),
  details text check (char_length(details) <= 1000),
  status text not null default 'open' check (status in ('open','actioned','dismissed')),
  created_at timestamptz not null default now()
);

-- RLS on every table with no policies: the public Supabase API exposes nothing.
alter table profiles enable row level security;
alter table pacts enable row level security;
alter table pact_members enable row level security;
alter table day_records enable row level security;
alter table notes enable row level security;
alter table reflections enable row level security;
alter table push_subscriptions enable row level security;
alter table blocks enable row level security;
alter table reports enable row level security;
```

Database-enforced invariants: max 3 active pacts per user; one proposed-or-active pact per pair; one day record per member per date; all length and range limits above.

Column notes:
- `schedule_mask`: Monday 1, Tuesday 2, Wednesday 4, Thursday 8, Friday 16, Saturday 32, Sunday 64. Weekdays = 31, every day = 127.
- `pact_members.timezone` is frozen at activation, so travel never skips or double-counts days.
- `start_date` and `end_date` are per member, in that member's local calendar.
- `pacts.invitee_id` exists because v1 pacts are one-on-one; group pacts later only need `pact_members`.
- `pending_terms` shape: `{ scheduleMask?, durationDays?, maxConsecutiveMisses?, maxTotalMisses?, excusesPerMember?, sharedGoal?, memberGoals?: { [userId]: { personalGoal, dailyCommitment, minimumVersion? } } }`.

## 4. Pact engine

Pact states:
- `proposed` → `active` (invitee accepts), `declined` (invitee declines), `cancelled` (proposer withdraws), `expired` (no answer within 72 hours).
- `active` → `completed` (every member closed through their end date without breaching), or `broken` with end reason `miss_limit`, `left`, or `account_deleted`.
- No pause in v1; excused days cover illness and travel.

Day states: no record means pending (never stored). Check-in writes `done`, excuse writes `excused`, day-close writes `missed`.

Rules (`domain/rules.ts`):
- A day counts only if it is a scheduled weekday between the member's start and end dates.
- Breach when `consecutive_misses >= max_consecutive_misses`, or `total_misses >= max_total_misses` when set.
- Excused days neither break nor extend a streak and are not misses.

Proposal limits: a user can propose or accept only while they have fewer than 3 active pacts; at most 3 outstanding outgoing proposals; proposals expire after 72 hours.

Accepting a proposal (one transaction):
1. Lock the pact row; check status is `proposed` and not expired.
2. Insert both member rows with `is_active = true`. The trigger rejects this if either user already has 3 active pacts.
3. Each member's `start_date` = their next local day; `end_date = start_date + duration_days - 1`.
4. Set status `active`, `activated_at = now()`.
5. If either user now has 3 active pacts, cancel their other open proposals.
6. Notify the proposer.

Day-close (pure function, `domain/close.ts`):

```ts
type MemberState = {
  timezone: string; startDate: string; endDate: string; lastClosedDate: string | null;
  currentStreak: number; bestStreak: number; consecutiveMisses: number; totalMisses: number;
};
type Rules = { scheduleMask: number; maxConsecutiveMisses: number; maxTotalMisses: number | null };

function closeMemberDays(m: MemberState, rules: Rules, recorded: Map<string, 'done' | 'missed' | 'excused'>, now: Date) {
  const today = localDate(now, m.timezone);
  const from = m.lastClosedDate ? addDays(m.lastClosedDate, 1) : m.startDate;
  const until = minDate(addDays(today, -1), m.endDate);
  const newMisses: string[] = [];
  const next = { ...m };
  for (let d = from; d <= until; d = addDays(d, 1)) {
    if (!isScheduled(d, rules.scheduleMask)) continue;
    if (recorded.has(d)) continue;
    newMisses.push(d);
    next.consecutiveMisses += 1;
    next.totalMisses += 1;
    next.currentStreak = 0;
  }
  if (until >= from) next.lastClosedDate = until;
  const breached = next.consecutiveMisses >= rules.maxConsecutiveMisses
    || (rules.maxTotalMisses !== null && next.totalMisses >= rules.maxTotalMisses);
  const finished = next.lastClosedDate !== null && next.lastClosedDate >= m.endDate;
  return { newMisses, next, breached, finished };
}
```

Walking forward from `last_closed_date` catches up after downtime and makes repeated runs harmless.

Check-in (`domain/checkin.ts`):

```ts
function applyCheckIn(m: MemberState, rules: Rules, today: string, existing?: 'done' | 'missed' | 'excused') {
  if (today < m.startDate || today > m.endDate) throw new DomainError('outside_pact');
  if (!isScheduled(today, rules.scheduleMask)) throw new DomainError('not_scheduled');
  if (existing === 'excused') throw new DomainError('already_excused');
  if (existing === 'done') return { next: m, isEdit: true };
  const streak = m.currentStreak + 1;
  return { next: { ...m, currentStreak: streak, bestStreak: Math.max(m.bestStreak, streak), consecutiveMisses: 0 }, isEdit: false };
}
```

Check-in server action, one transaction: lock the member row; run `closeMemberDays` and persist misses; if that breached the pact, break it and stop; otherwise apply the check-in, upsert the day record with the encrypted note, and notify the partner. Excuse follows the same pattern: allowed for today or a future unclosed scheduled day, only with excuses left and no existing record.

Amendments (`domain/amendment.ts`, `actions/amendments.ts`):
- Either member proposes new terms (schedule, duration, miss limits, excuses, shared goal, member goals). Only one pending amendment per pact; it expires after 48 hours.
- Validation: new end dates must be on or after each member's local today; new `max_consecutive_misses` must be greater than each member's current consecutive misses (otherwise it would break immediately); new `excuses_per_member` must be at least each member's `excuses_used`.
- On acceptance, one transaction: lock the pact and both member rows; run `closeMemberDays` for both members under the old rules; apply the new terms from today onward (recompute end dates if duration changed); clear the pending fields; notify the proposer. Past misses always stand.
- Both members must agree, so no one can loosen rules alone to escape a breach.

Breaking a pact:
1. Status `broken`; set `breaker_id` (null if both breached in the same run), `ended_at`, `end_reason`.
2. Both members `is_active = false`; clear any pending amendment.
3. Insert blocks in both directions with reason `pact_broken` (the permanent "lose that person" mechanic).
4. A partner who kept their commitment gets `rematch_priority_until = now() + 7 days`.
5. Recompute both reliability scores; notify both.

Completing a pact: status `completed`, members inactive, recompute reliability (completion bonus), offer "renew with the same partner", which creates a new proposal with the same terms.

The tick (`jobs/tick.ts`), every 15 minutes so half-hour and 45-minute timezone offsets close on time. Every step is idempotent. Each pact is processed in its own transaction using `for update skip locked`, so overlapping runs are harmless.
1. Expire proposals past `expires_at`; clear amendments past `pending_expires_at`.
2. Process active pacts in batches of 100 until a 45-second budget runs out: lock the pact, close each member's days, break or complete if needed. Unprocessed pacts are picked up next run.
3. Send reminders (section 7).
4. Retention cleanup: delete notes older than 30 days, clear `note_enc` on day records older than 30 days, delete reflections older than 30 days.

Reliability (`domain/reliability.ts`), over the last 90 days across all of a user's pacts:

```
D = done days, M = missed days (excused ignored)
base    = (D + 3.5) / (D + M + 5)        // new users start at 70
penalty = 0.08 × pacts the user broke or left
bonus   = 0.03 × min(pacts completed, 3)
score   = clamp(round(100 × (base − penalty + bonus)), 0, 100)
```

Recomputed only for users whose pacts changed in a run. Others see a bucket ("very reliable", "reliable", "new or building"), never the number.

## 5. Matching and regions

Location capture happens in the browser: the Geolocation API gives coordinates, `ngeohash` encodes precision 5 (cells about 5 km across), and only that string is sent. Raw coordinates never leave the device.

Regions (`lib/regions.ts`): each region has an id, a display name, and a set of geohash prefixes covering it. Delhi NCR (Delhi, Gurugram, Noida, Greater Noida, Ghaziabad, Faridabad) uses the approximate bounding box latitude 28.30–28.90, longitude 76.80–77.60; the prefix set is generated from that box by a small script and stored as constants. `profiles.region` is derived from `geohash5` when it falls inside a region, or chosen from the region list.

Location modes:
- nearby: your cell plus its 8 neighbours (about 15 km).
- region: anyone in the same region. Default for users inside Delhi NCR.
- remote: anyone, any place.
- `open_to_remote` lets nearby and region users also match remote users.
Users outside any supported region see a waitlist note and can match remotely.

Hard filter (`db/queries/candidates.ts`); `$cells` is the viewer's cell plus neighbours:

```sql
select p.id, p.display_name, p.avatar_seed, p.bio, p.goal_headline, p.goal_categories,
       p.commitment, p.reliability, p.checkin_pref, p.timezone, p.geohash5, p.region,
       p.rematch_priority_until, p.ai_opt_in
from profiles p
where p.id <> $me
  and p.discoverable and p.onboarded_at is not null and not p.is_banned
  and p.goal_categories && $my_categories
  and p.languages && $my_languages
  and (select count(*) from pact_members m where m.user_id = p.id and m.is_active) < 3
  and not exists (select 1 from blocks b
                  where (b.blocker_id = $me and b.blocked_id = p.id)
                     or (b.blocker_id = p.id and b.blocked_id = $me))
  and not exists (select 1 from pacts x
                  where x.status in ('proposed','active')
                    and ((x.proposer_id = $me and x.invitee_id = p.id)
                      or (x.proposer_id = p.id and x.invitee_id = $me)))
  and (
       ($my_mode = 'nearby' and p.location_mode <> 'remote' and p.geohash5 = any($cells))
    or ($my_mode = 'region' and p.location_mode <> 'remote' and p.region = $my_region)
    or ($my_mode = 'remote' and (p.location_mode = 'remote' or p.open_to_remote))
    or ($my_open_to_remote and p.location_mode = 'remote')
  )
limit 200;
```

Discover is available only while the viewer has fewer than 3 active pacts.

Scoring (`domain/scoring.ts`), after dropping candidates whose timezone offset differs by more than 3 hours:
- up to 25 for goal-category overlap (Jaccard)
- up to 20 for commitment similarity (20 if equal, 10 if one level apart)
- up to 20 for reliability closeness: 20 × (1 − |difference| / 100)
- up to 15 for timezone closeness: 15 × (1 − min(|offset hours|, 3) / 3)
- 10 if preferred check-in times match or either is "any"
- 10 if in the same geohash cell
- 15 if the candidate has rematch priority
Return the top 5.

Before acceptance each side sees only: display name, generated avatar, bio, goal headline, categories, reliability bucket, and a distance label ("under 5 km", "5–15 km", "Delhi NCR", or "remote").

Proposal form defaults: goal from the proposer's profile, Monday–Friday, 21 days, 2 consecutive misses, 2 excuses.

## 6. Check-ins, vouches, notes

- Check-in: one tap per pact, optional note up to 280 characters, encrypted. Only for the member's current local day.
- Vouch: the partner may mark a done day `vouched` or `questioned` within 48 hours. Vouches are a social signal only and never affect enforcement, so a partner cannot grief honest check-ins. A questioned day prompts a reply in the notes thread.
- Notes: a short thread per pact, AES-256-GCM encrypted (`v1:` + base64 of iv, ciphertext, tag) with `NOTES_ENC_KEY`; the version prefix allows key rotation. Deleted after 30 days. The pact page loads the latest 50; no live updates; a push announces new notes.

## 7. Notifications

- Subscribe: register `sw.js` on load; the user enables notifications in onboarding or settings; `pushManager.subscribe` with NEXT_PUBLIC_VAPID_PUBLIC_KEY; save via `savePushSubscription`. Delete subscriptions that return 404 or 410.
- Events: `proposal_received`, `proposal_accepted`, `amendment_received`, `partner_checked_in`, `partner_note`, `reminder`, `at_risk`, `pact_broken`, `pact_completed`.
- Reminders are combined per user. Each tick, for each user, collect their active pacts where local time has passed `reminder_minute`, `last_reminder_date` is not today, today is scheduled, and there is no done or excused record. Send one notification ("2 of 3 pacts pending today"). If any of those pacts is one miss from breaking, send an `at_risk` notification instead, including that pact's stored minimum version. Set `last_reminder_date` on each included membership.
- Email fallback (Resend) for reminders and at-risk alerts when the user has no working push subscription or has email reminders on.
- Discreet mode: generic text ("You have an update in Lock In").
- `sw.js`: on push show the notification; on click open `/today`; cache the app shell. Check-ins need a network connection. No background sync (unsupported on iOS).
- iPhone: web push works only after the PWA is added to the home screen (iOS 16.4+), so onboarding guides installation and email remains a fallback.

## 8. AI gateway (provider-agnostic)

One entry point, `generate(task, schema, input, userId)` in `lib/ai/gateway.ts`. No AI task knows which provider is used.
1. If `AI_PROVIDER` is empty or the user has not opted in, return `null`.
2. Enforce a quota of 20 calls per user per day (`ai_calls_date`, `ai_calls_count`).
3. Redact (`ai/redact.ts`): emails, phone numbers, URLs, and the user's display name.
4. Call the configured adapter with a zod schema for structured output and a 15-second timeout.
5. Return a typed result, or `null` on any failure. Every feature has a non-AI fallback.

Adapters (`lib/ai/providers/`):
- `aisdk.ts`: any provider supported by the Vercel AI SDK provider registry; `AI_PROVIDER` is the provider id, `AI_MODEL` the model id.
- `openai-compatible.ts`: any OpenAI-compatible endpoint via `AI_BASE_URL`, including self-hosted models (vLLM, Ollama).
Switching providers is a configuration change only. Prompts and schemas must work on any capable model.

Logging: task name, latency, token counts only, never content. Prefer providers with zero data retention.

Tasks:
- `shapeGoal` (onboarding and proposals): goal text, category, commitment → headline (≤80 chars), daily commitment, minimum version. Fallback: the user writes these.
- `matchReasons` (one call for all 5 candidates): one sentence each. A candidate's goal headline is included only if that candidate also opted in; otherwise only categories. Fallback: a template.
- `weeklyReflection` (on demand, once per week per member per pact): the user's own notes plus done, missed and excused counts for both members; the partner's notes only if the partner opted in. Returns summary, one observed pattern, one suggested adjustment; stored encrypted in `reflections`.
- `draftProposalMessage` (optional): suggested proposal intro.
AI never decides penalties, never reads anything outside these inputs, and never runs inside the tick.

## 9. Security and privacy

- Access model: browser uses Supabase only for auth. Every Server Action and Server Component calls `requireUser()`, validates input with zod, and checks pact membership before reading or writing. RLS on, no policies.
- Secrets only in server env (section 1). The tick route requires `Authorization: Bearer CRON_SECRET`.
- Server Actions use Next.js's built-in origin check.
- Headers: strict Content-Security-Policy, HSTS, `Referrer-Policy: strict-origin`, `Permissions-Policy: geolocation=(self)`.
- Abuse limits: max 3 active pacts, max 3 outstanding proposals, 20 AI calls per day, notes ≤500 characters and ≤50 per day, plus Supabase Auth's own email rate limits.
- Location: only the geohash and region are stored; distances are shown as labels.
- Retention: notes, check-in notes and reflections removed after 30 days; day statuses kept for reliability.
- Account deletion: active pacts end with `account_deleted` and no penalty to partners; then the auth user is deleted and data cascades.
- Export: JSON of all the user's own rows, notes decrypted.
- Age: self-confirmed 18+ at onboarding.
- Moderation: block and report everywhere; reports reviewed in the Supabase dashboard in v1; `is_banned` removes a user from discovery and sign-in.
- No analytics SDKs or ad scripts. Optional Sentry with personal-data scrubbing and no session replay.
- Compliance targets: India's DPDP Act and GDPR.

## 10. Server API surface

Server Actions return `{ ok: true, data } | { ok: false, error }`:
- profile: `completeOnboarding`, `updateProfile`, `setLocation(mode, geohash5?, region?)`, `updateSettings`, `exportData`, `deleteAccount`
- ai: `shapeGoal`, `getMatchReasons(candidateIds)`, `getWeeklyReflection(pactId)`
- matching: `getCandidates()`
- pacts: `proposePact(inviteeId, terms)`, `respondToProposal(pactId, accept)`, `cancelProposal(pactId)`, `leavePact(pactId)`, `renewPact(pactId)`
- amendments: `proposeAmendment(pactId, terms)`, `respondToAmendment(pactId, accept)`, `withdrawAmendment(pactId)`
- checkins: `checkIn(pactId, note?)`, `useExcuse(pactId, date)`, `vouch(pactId, userId, date, kind)`
- notes: `sendNote(pactId, body)`, `listNotes(pactId)`
- push: `savePushSubscription(sub)`, `removePushSubscription(endpoint)`
- safety: `blockUser(userId)`, `reportUser(userId, reason, details, pactId?)`

Route handlers:
- `GET /auth/callback`: exchange the login code for a session.
- `POST /api/cron/tick`: run the tick; requires the cron secret.

Scheduling:

```sql
select cron.schedule('lockin-tick', '*/15 * * * *',
  $$ select net.http_post(
       url := 'https://<app>/api/cron/tick',
       headers := jsonb_build_object('Authorization', 'Bearer ' || <cron secret read from Supabase Vault>)) $$);
```

## 11. Frontend

Screens:
- `/`: landing, sign-in.
- `/login`: magic link and Google.
- `/onboarding`: (1) name, avatar, 18+ confirmation; (2) goal and category with optional AI shaping; (3) commitment, check-in time, languages; (4) location mode (nearby, region, remote); (5) notifications and install guide.
- `/today`: one card per active pact (up to 3), each with its check-in button, partner status, streaks, and at-risk banner; incoming proposals and amendments; "find a partner" when fewer than 3 active pacts.
- `/discover`: up to 5 candidate cards with match reasons; tap to open the proposal sheet.
- `/proposals`: incoming and outgoing; accept, decline, cancel.
- `/pact/[id]`: terms, propose or answer an amendment, two-row calendar heatmap, notes thread, weekly reflection, leave and report.
- `/history`: past pacts and outcomes.
- `/settings`: profile, location, notifications, AI opt-in, discreet mode, export, delete account.

Components: `PactCard`, `CheckInButton`, `PartnerStatus`, `StreakBadge`, `AtRiskBanner`, `CandidateCard`, `ProposalSheet`, `AmendmentSheet`, `PactCalendar`, `NotesThread`, `LocationPicker`, `PushToggle`, `InstallGuide`, `Avatar` (generated from `avatar_seed`; no photo uploads).

Patterns: forms use Server Actions with `useActionState` and `revalidatePath`. PWA: `app/manifest.ts` (standalone, theme colour, 192 and 512 icons); own `sw.js`, no PWA plugin; `beforeinstallprompt` on Android and desktop, manual instructions on iOS.

## 12. Testing and observability

Unit tests (`lib/domain`):
- Timezones: Asia/Kolkata (+5:30), Asia/Kathmandu (+5:45), America/New_York across both daylight-saving changes.
- Schedule bitmask.
- Day-close catching up after 3 missed runs; running twice gives the same result.
- Check-in at 00:05 before the previous day was closed.
- Both breach rules, mutual breach, completion at end date.
- Amendment validation (including the rules that prevent immediate breach).
- Reliability formula, scoring, region lookup, redaction.

Integration tests (local Supabase):
- Accept transaction, including the max-3 trigger under two concurrent accepts.
- One proposed-or-active pact per pair.
- Check-in with catch-up; amendment acceptance with catch-up.
- Tick twice gives an identical database state; expiry and retention cleanup.
- Candidate query excludes blocked users, users with 3 active pacts, existing partners and open proposals; region and nearby modes.

End-to-end (Playwright): two users onboard, propose, accept, check in, advance the clock, run the tick.

Observability: structured JSON logs `{event, pactId, userId?, ms}` without content. Each tick logs counts of pacts processed, misses, breaks, completions, reminders.

## 13. Implementation phases (OpenCode)

Per phase: fresh session; Plan agent produces a file-by-file plan from this document; review; Build agent implements (tests first for `lib/domain`); run `pnpm typecheck && pnpm lint && pnpm test`; review the diff; commit. With free models, split each build into smaller parts.

- Phase 0, foundations: Next.js, Tailwind, shadcn/ui, Drizzle, Vitest, Playwright, Supabase CLI, folder skeleton, env files, CI, README. Built as part A (scaffold), part B (structure, env, tests), part C (CI, README, local database).
- Phase 1, schema: all migrations from section 3 including the trigger and RLS; Drizzle schema; seed with 12 fake users across Delhi NCR cells plus 3 remote users. Done when `supabase db reset` succeeds and the anon key returns no rows.
- Phase 2, domain core: dates, schedule, close, checkin, rules, amendment, reliability, scoring, regions. Done when all unit tests in section 12 pass.
- Phase 3, auth and onboarding: login, callback, proxy, `requireUser`, layout guard, onboarding (manual goal entry), location capture with regions, settings. Done when only a geohash or region ever reaches the server.
- Phase 4, matching and proposals: candidate query, scoring, discover, proposal sheet, proposals page, accept/decline/cancel, blocks, max-3 handling.
- Phase 5, daily loop and amendments: today page with multiple pact cards, check-in with catch-up, excuses, vouches, pact page, calendar, encrypted notes, amendments.
- Phase 6, enforcement: tick route, expiry, batched closing, breaks, completion, blocks, rematch priority, reliability, cleanup, pg_cron schedule.
- Phase 7, notifications and PWA: manifest, service worker, push, combined reminders, at-risk, email fallback, install guide, discreet mode.
- Phase 8, AI: gateway, both adapters, redaction, quota, four tasks and their UI.
- Phase 9, safety, privacy, polish: reports, export, deletion, headers, limits, accessibility, empty and loading states.
- Phase 10, launch: production Supabase and Vercel, env, cron, optional Sentry, staging end-to-end run, soft launch in Delhi NCR.

## 14. Open decisions

- Default rules (currently: 2 consecutive misses breaks, 21 days, 2 excuses).
- Whether duration counts calendar days or scheduled days.
- Exact Delhi NCR prefix set and first seeding locations (campuses, co-working spaces).
- Whether to add a pause feature in v2.
- Money and charity pledges (v2): a missed day charges a pledged amount donated to a charity the user chose; nobody profits from failure. Implement via Razorpay with legal review.

## 15. Changelog

v1.1 (merged into the sections above):
- Max 3 active pacts per user (trigger) and one proposed-or-active pact per pair.
- Vouches never affect enforcement.
- Pact amendments with mutual consent and catch-up before applying.
- Provider-agnostic AI gateway configured by environment variables.
- Regions and Delhi NCR launch; location modes nearby, region, remote.
- Env split into `env.server.ts` and `env.public.ts`; NEXT_PUBLIC_VAPID_PUBLIC_KEY.
- Money and charity pledges deferred to v2.
