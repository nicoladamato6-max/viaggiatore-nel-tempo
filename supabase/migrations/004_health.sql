-- =============================================================
-- Migrazione 004 — Funzione health() per i controlli di stato (P17)
-- Esegui nel SQL Editor di Supabase dopo 001, 002 e 003.
-- Va eseguita su OGNI progetto Supabase (staging e produzione).
-- Idempotente: si puo' rieseguire senza effetti collaterali.
-- =============================================================
--
-- Perche': UptimeRobot e il keep-alive giornaliero leggevano la tabella `profiles`
-- con la chiave anonima. La migrazione 005 toglie al ruolo anonimo ogni permesso
-- sulle tabelle, quindi serve un controllo che non dipenda da una tabella.
-- health() non legge dati: risponde 'ok' dopo aver interrogato il database,
-- cosi' il controllo continua a contare come attivita' del progetto.
--
-- Uso (GET):  <SUPABASE_URL>/rest/v1/rpc/health   con header  apikey: <chiave anonima>
-- Risposta:   200 e il testo "ok".

create or replace function public.health()
returns text
language sql
stable
as $$
  select 'ok'::text;
$$;

comment on function public.health()
  is 'Controllo di stato per monitor e keep-alive: non legge dati, risponde ok.';

revoke all on function public.health() from public;
grant execute on function public.health() to anon, authenticated;
