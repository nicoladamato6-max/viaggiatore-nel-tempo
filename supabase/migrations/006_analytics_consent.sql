-- =============================================================
-- Migrazione 006 — Consenso alla registrazione delle ricerche + retention 90 giorni (C5)
-- Esegui nel SQL Editor di Supabase dopo 001-005.
-- Va eseguita su OGNI progetto Supabase (staging e produzione).
-- Idempotente: si puo' rieseguire senza effetti collaterali.
-- =============================================================
--
-- Perche' (GDPR art. 5-6-7): le ricerche degli utenti (search_logs) sono dati comportamentali.
-- Si registrano solo con un consenso esplicito, facoltativo e revocabile; si conservano 90 giorni.
--
-- Cosa fa:
--   1. profiles.analytics_consent (default false) + analytics_consent_at.
--   2. Il trigger di registrazione legge il consenso dai metadati del signup.
--   3. Il database RIFIUTA gli INSERT in search_logs di chi non ha dato il consenso
--      (non basta che il client "si comporti bene").
--   4. L'utente puo' leggere e cancellare le proprie ricerche; puo' cambiare il proprio consenso
--      (UPDATE ristretto a quelle due colonne: `role` resta intoccabile, vedi 005).
--   5. Cancellazione automatica ogni domenica alle 03:00 UTC delle ricerche con piu' di 90 giorni (pg_cron).
--   6. ATTENZIONE, cancella dati: elimina le ricerche gia' raccolte senza consenso.

-- 1. Colonne di consenso
alter table public.profiles add column if not exists analytics_consent    boolean not null default false;
alter table public.profiles add column if not exists analytics_consent_at timestamptz;

comment on column public.profiles.analytics_consent
  is 'Consenso facoltativo alla registrazione delle ricerche (search_logs). Default: no.';

-- 2. Il trigger di signup legge il consenso (metadato analytics_consent) oltre al consenso privacy
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  existing_count int;
  v_analytics boolean := coalesce((new.raw_user_meta_data->>'analytics_consent')::boolean, false);
begin
  select count(*) into existing_count from public.profiles;
  insert into public.profiles (id, email, role, gdpr_consent_at, analytics_consent, analytics_consent_at)
  values (
    new.id,
    new.email,
    -- Primo utente -> admin
    case when existing_count = 0 then 'admin' else 'user' end,
    (new.raw_user_meta_data->>'gdpr_consent_at')::timestamptz,
    v_analytics,
    case when v_analytics then now() else null end
  );
  return new;
end;
$$;

-- 3. Funzione di controllo (security definer: non dipende dalla RLS di profiles) e policy di INSERT
create or replace function public.has_analytics_consent()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select coalesce((select analytics_consent from public.profiles where id = auth.uid()), false);
$$;

revoke all on function public.has_analytics_consent() from public, anon;
grant execute on function public.has_analytics_consent() to authenticated;

-- Le policy si SOMMANO (basta che una consenta): una vecchia policy di INSERT creata a mano con un altro nome
-- (es. "insert own search log", trovata su staging) annullerebbe il controllo sul consenso. Si eliminano quindi TUTTE
-- le policy presenti su search_logs, qualunque nome abbiano, e si ricreano solo quelle volute.
do $$
declare r record;
begin
  for r in select policyname from pg_policies where schemaname = 'public' and tablename = 'search_logs' loop
    execute format('drop policy if exists %I on public.search_logs', r.policyname);
  end loop;
end $$;

create policy "search_logs_own_insert" on public.search_logs
  for insert with check (user_id = auth.uid() and public.has_analytics_consent());

-- 4. L'utente legge e cancella le proprie ricerche; l'admin legge tutto; cambia il proprio consenso
create policy "search_logs_own_select" on public.search_logs
  for select using (user_id = auth.uid());

create policy "search_logs_own_delete" on public.search_logs
  for delete using (user_id = auth.uid());

create policy "search_logs_admin_select" on public.search_logs
  for select using (public.get_my_role() = 'admin');

grant delete on public.search_logs to authenticated;
grant update (analytics_consent, analytics_consent_at) on public.profiles to authenticated;

-- 5. Retention: ogni domenica alle 03:00 UTC elimina le ricerche piu' vecchie di 90 giorni
create extension if not exists pg_cron;

select cron.schedule(
  'delete-old-search-logs',
  '0 3 * * 0',
  $$delete from public.search_logs where created_at < now() - interval '90 days'$$
);

-- 6. DATI GIA' RACCOLTI SENZA CONSENSO: tutti i profili esistenti partono con consenso = no,
--    quindi si eliminano le ricerche registrate finora (sarebbero comunque cancellate entro 90 giorni).
delete from public.search_logs
where user_id is null
   or user_id not in (select id from public.profiles where analytics_consent);

-- =============================================================
-- Verifica (SQL Editor):
--   select column_name, data_type, column_default from information_schema.columns
--     where table_schema='public' and table_name='profiles' and column_name like 'analytics%';
--   select jobname, schedule, command from cron.job;       -- atteso: delete-old-search-logs, 0 3 * * 0
--   select policyname, cmd, with_check from pg_policies where tablename='search_logs' order by 1;
--     -- atteso ESATTAMENTE 4 righe: search_logs_admin_select, search_logs_own_delete, search_logs_own_insert (con has_analytics_consent), search_logs_own_select
--   select table_name, column_name, grantee from information_schema.column_privileges
--     where table_schema='public' and grantee='authenticated' and privilege_type='UPDATE' order by 1,2;
--     -- atteso: profiles.analytics_consent, profiles.analytics_consent_at, profiles.deleted_at
-- =============================================================
