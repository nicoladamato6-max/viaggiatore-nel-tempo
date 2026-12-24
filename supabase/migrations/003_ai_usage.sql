-- =============================================================
-- Migrazione 003 — AI usage (metering del consumo AI per utente, C6)
-- Esegui nel SQL Editor di Supabase dopo 001_auth_gdpr.sql e 002_search_logs.sql.
-- Va eseguita su OGNI progetto Supabase (staging e produzione).
-- Idempotente: si puo' rieseguire senza effetti collaterali.
-- =============================================================

create table if not exists public.ai_usage (
  user_id         uuid        not null references public.profiles(id) on delete cascade,
  year_month      text        not null,                 -- 'YYYY-MM' (UTC)
  chat_count      integer     not null default 0,       -- domande scritte dall'utente (soggette a quota)
  analysis_count  integer     not null default 0,       -- analisi automatica all'apertura del pannello (solo misurata)
  summarize_count integer     not null default 0,       -- briefing Macchina del Tempo (riservato, non ancora misurato)
  updated_at      timestamptz not null default now(),
  primary key (user_id, year_month)
);

comment on table public.ai_usage
  is 'Contatori mensili di consumo AI per utente. Scritta SOLO dalla funzione consume_ai_quota().';

alter table public.ai_usage enable row level security;

-- L'utente legge solo il proprio consumo; l'admin legge tutto.
drop policy if exists "ai_usage_own_select" on public.ai_usage;
create policy "ai_usage_own_select" on public.ai_usage
  for select using (user_id = auth.uid());

drop policy if exists "ai_usage_admin_select" on public.ai_usage;
create policy "ai_usage_admin_select" on public.ai_usage
  for select using (public.get_my_role() = 'admin');

-- Nessuna policy di insert/update/delete: i contatori si modificano solo
-- tramite la funzione security definer qui sotto (non falsificabili dal client).

-- -------------------------------------------------------------
-- consume_ai_quota(kind, limit)
--   Incrementa in modo atomico il contatore dell'utente chiamante (auth.uid())
--   per il mese corrente e dice se la richiesta e' consentita.
--   - p_kind  : 'chat' | 'analysis' | 'summarize'
--   - p_limit : massimo mensile per 'chat'. 0 = nessun limite (solo misurazione).
--               Gli admin non sono mai bloccati.
--   Se il limite e' raggiunto NON incrementa e ritorna allowed = false.
--   Ritorna: used = contatore del tipo richiesto dopo l'operazione; chat_used = chat del mese
--   (serve al pannello per mostrare 'X/N chat usate' anche dopo un'analisi);
--   exempt = true se l'utente e' admin (mai bloccato: il pannello non mostra il contatore).
-- -------------------------------------------------------------
-- Il tipo di ritorno e' cambiato (aggiunto chat_used): serve drop prima del create.
drop function if exists public.consume_ai_quota(text, integer);

create function public.consume_ai_quota(p_kind text default 'chat', p_limit integer default 0)
returns table (used integer, allowed boolean, chat_used integer, exempt boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_ym  text := to_char(now() at time zone 'utc', 'YYYY-MM');
  v_cur integer;
  v_chat integer;
  v_admin boolean := coalesce(public.get_my_role() = 'admin', false);
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if p_kind not in ('chat', 'analysis', 'summarize') then
    raise exception 'invalid kind: %', p_kind using errcode = '22023';
  end if;

  insert into public.ai_usage (user_id, year_month)
  values (v_uid, v_ym)
  on conflict (user_id, year_month) do nothing;

  -- Blocca la riga dell'utente per il resto della transazione: richieste
  -- simultanee dello stesso utente vengono serializzate (nessuna race sul limite).
  select case p_kind
           when 'chat'     then chat_count
           when 'analysis' then analysis_count
           else                 summarize_count
         end
    into v_cur
    from public.ai_usage
   where user_id = v_uid and year_month = v_ym
     for update;

  if p_kind = 'chat'
     and p_limit > 0
     and v_cur >= p_limit
     and not v_admin then
    return query select v_cur, false, v_cur, v_admin;
    return;
  end if;

  update public.ai_usage
     set chat_count      = chat_count      + (p_kind = 'chat')::int,
         analysis_count  = analysis_count  + (p_kind = 'analysis')::int,
         summarize_count = summarize_count + (p_kind = 'summarize')::int,
         updated_at      = now()
   where user_id = v_uid and year_month = v_ym;

  select chat_count into v_chat from public.ai_usage where user_id = v_uid and year_month = v_ym;
  return query select v_cur + 1, true, v_chat, v_admin;
end;
$$;

revoke all on function public.consume_ai_quota(text, integer) from public, anon;
grant execute on function public.consume_ai_quota(text, integer) to authenticated;

-- Verifica rapida (da eseguire loggati, NON dal SQL Editor che gira senza utente):
--   select * from public.consume_ai_quota('analysis', 0);
