-- =============================================================
-- Migrazione 005 — GRANT espliciti sulle tabelle (P17)
-- Esegui nel SQL Editor di Supabase dopo 001, 002, 003 e 004.
-- Va eseguita su OGNI progetto Supabase (staging e produzione).
-- Idempotente: azzera i permessi dei ruoli anon/authenticated sulle nostre
-- tabelle e li riassegna: si puo' rieseguire senza effetti collaterali.
-- =============================================================
--
-- Perche': le migrazioni 001-003 creano tabelle e policy RLS ma non assegnano mai
-- i permessi (GRANT). I progetti Supabase vecchi li davano in automatico a tutti
-- i ruoli, quelli nuovi no (staging: errore 42501 / 403). Con questa migrazione
-- ogni progetto, vecchio o nuovo, ha gli stessi permessi minimi, scritti nel codice.
--
-- Principio: i GRANT dicono QUALI operazioni sono possibili, le policy RLS dicono
-- SU QUALI RIGHE. Servono entrambi.
--
-- Cosa cambia in produzione (oggi i permessi sono quelli automatici, troppo larghi):
--   * anon: perde ogni accesso alle tabelle (prima poteva interrogarle, la RLS
--     nascondeva le righe).
--   * authenticated su `profiles`: puo' aggiornare SOLO la colonna deleted_at.
--     Prima poteva aggiornare qualunque colonna della propria riga, `role`
--     compreso: la policy `profiles_own_rw` controlla solo l'id, quindi un utente
--     poteva promuoversi ad admin. Il codice dell'app aggiorna solo deleted_at.
--   * authenticated non ha piu' DELETE/INSERT/UPDATE dove non servono.

-- 1. Azzera i permessi dei ruoli esposti dall'API sulle nostre tabelle
revoke all on table public.profiles, public.access_logs, public.search_logs, public.ai_usage
  from anon, authenticated;
-- Sequenze: si usa "all sequences" perche' il nome (e l'esistenza) di *_id_seq dipende da come
-- e' stata creata la tabella (bigserial o uuid): in produzione search_logs non ha la sequenza.
revoke all on all sequences in schema public from anon, authenticated;

-- 2. profiles: lettura (la RLS limita alla propria riga, l'admin vede tutto);
--    aggiornamento solo del soft-delete GDPR (deleted_at)
grant select on public.profiles to authenticated;
grant update (deleted_at) on public.profiles to authenticated;

-- 3. access_logs: l'utente inserisce il proprio accesso; l'admin legge (SELECT)
grant select, insert on public.access_logs to authenticated;

-- 4. search_logs: come access_logs
grant select, insert on public.search_logs to authenticated;

-- 4b. sequenze (servono agli INSERT delle tabelle con id progressivo)
grant usage on all sequences in schema public to authenticated;

-- 5. ai_usage: sola lettura (si scrive solo con consume_ai_quota(), security definer)
grant select on public.ai_usage to authenticated;

-- 6. service_role (chiave segreta, solo lato server, es. cancellazione account):
--    permessi completi, come nei progetti Supabase standard
grant all on table public.profiles, public.access_logs, public.search_logs, public.ai_usage
  to service_role;
grant all on all sequences in schema public to service_role;

-- =============================================================
-- Verifica (SQL Editor): una riga per ruolo e tabella con le operazioni concesse.
-- Atteso dopo la migrazione:
--   access_logs  authenticated  INSERT, SELECT
--   ai_usage     authenticated  SELECT
--   profiles     authenticated  SELECT            (+ UPDATE sulla colonna deleted_at, vedi sotto)
--   search_logs  authenticated  INSERT, SELECT
--   nessuna riga per anon
--
--   select table_name, grantee, string_agg(privilege_type, ', ' order by privilege_type) as privilegi
--   from information_schema.role_table_grants
--   where table_schema = 'public' and grantee in ('anon', 'authenticated')
--   group by 1, 2 order by 1, 2;
--
-- Permessi per colonna (atteso: solo profiles.deleted_at, UPDATE, authenticated):
--   select table_name, column_name, grantee
--   from information_schema.column_privileges
--   where table_schema = 'public' and grantee in ('anon', 'authenticated')
--     and privilege_type = 'UPDATE'
--   order by 1, 2;
-- =============================================================
