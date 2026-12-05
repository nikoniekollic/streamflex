-- Aperçus animés stockés (GIF muet de ~3 s par vidéo) : remplacent les aperçus vidéo débridés à la volée dans le navigateur
-- (un appel resolve-stream + un débridage Alldebrid par jaquette affichée, à chaque visite). Le travailleur autonome
-- (pipelines/worker/media_worker.py) fabrique chaque aperçu UNE fois, le dépose dans le bucket « previews » sous un nom fixe
-- (<id du titre>.gif ou .webp) et l'enregistre dans titles.preview_path ; le site l'affiche au survol, sans aucun appel d'API.
-- Remplissage du catalogue existant : par lots de 12, dans l'ordre de publication (plus récents d'abord), reprise automatique
-- (une vidéo sans preview_path est simplement redistribuée ; réservation de 20 min ; échecs réessayés après 1, 2… 7 jours).

alter table public.titles add column if not exists preview_path text;
comment on column public.titles.preview_path is 'Aperçu animé (bucket previews) : <id>.gif ou <id>.webp ; null = pas encore fabriqué';

-- suivi propre aux aperçus (indépendant des durées / images de jaquettes)
alter table public.media_work
  add column if not exists preview_claimed_at timestamptz,
  add column if not exists preview_failed_at timestamptz,
  add column if not exists preview_tries smallint not null default 0;

-- titres sans aperçu (index partiel : se vide au fil du remplissage ; parcours dans l'ordre de publication)
create index if not exists titles_preview_todo_idx on public.titles (published_at desc nulls last, id)
  where is_published and type = 'movie' and preview_path is null;

-- Bucket public comme « stills » : les noms sont les UUID des titres, introuvables sans accès au catalogue (connexion requise).
-- Lecture sans jeton = l'image s'affiche directement dans <img>, sans URL signée à demander (donc sans appel d'API).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('previews', 'previews', true, 1572864, array['image/gif', 'image/webp'])
on conflict (id) do update set public = true, file_size_limit = 1572864, allowed_mime_types = array['image/gif', 'image/webp'];

/** Lot d'aperçus à fabriquer : réservé 20 min (plusieurs programmes peuvent tourner sans faire deux fois la même vidéo). */
create or replace function public.media_worker_claim_previews(p_n integer default 12)
returns table(title_id uuid, file_id text, duration_s integer)
language plpgsql security definer set search_path = public as $$
declare v_n int := least(greatest(coalesce(p_n, 12), 1), 50); v_ids uuid[];
begin
  select array_agg(id) into v_ids from (
    select t.id from public.titles t
     where t.is_published and t.type = 'movie' and t.preview_path is null
       and exists (select 1 from public.media_sources ms where ms.title_id = t.id and ms.provider = 'onefichier' and ms.is_active and ms.file_id is not null)
       and not exists (select 1 from public.media_work w where w.title_id = t.id
                         and (w.preview_claimed_at > now() - interval '20 minutes'
                              or w.preview_failed_at > now() - (interval '1 day' * least(w.preview_tries, 7))))
     order by t.published_at desc nulls last, t.id
     limit v_n
  ) d;
  if v_ids is null then return; end if;

  insert into public.media_work as w (title_id, preview_claimed_at) select unnest(v_ids), now()
  on conflict on constraint media_work_pkey do update set preview_claimed_at = now();

  return query
  select t.id, s.file_id::text, t.duration_s
    from public.titles t
    cross join lateral (select ms.file_id from public.media_sources ms
                         where ms.title_id = t.id and ms.provider = 'onefichier' and ms.is_active and ms.file_id is not null
                         order by ms.priority limit 1) s
   where t.id = any (v_ids);
end $$;

/** Aperçu enregistré (fichier déjà déposé dans le bucket « previews »). */
create or replace function public.media_worker_preview(p_title uuid, p_path text)
returns boolean language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_path !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(gif|webp)$' then return false; end if;
  perform set_config('sf.keep_updated', '1', true);
  update public.titles set preview_path = p_path where id = p_title and preview_path is distinct from p_path;
  get diagnostics n = row_count;
  update public.media_work set preview_claimed_at = null, preview_failed_at = null, preview_tries = 0 where title_id = p_title;
  return n > 0;
end $$;

/**
 * Résultats d'un lot d'aperçus : [{id, duration?, dead?, failed?}] (les réussites passent par media_worker_preview).
 * Durée et fichiers supprimés : même traitement que media_worker_report ; échecs : réessayés après 1, 2… 7 jours.
 */
create or replace function public.media_worker_preview_report(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_dur int := 0; v_dead int := 0;
begin
  if jsonb_typeof(p_items) <> 'array' then return '{}'::jsonb; end if;
  perform set_config('sf.keep_updated', '1', true);
  create temp table if not exists _mwp (id uuid, dur int, dead boolean, failed boolean) on commit drop;
  truncate _mwp;
  insert into _mwp
  select (x->>'id')::uuid,
         case when jsonb_typeof(x->'duration') = 'number' then round((x->>'duration')::numeric)::int end,
         coalesce((x->>'dead')::boolean, false), coalesce((x->>'failed')::boolean, false)
    from (select x from jsonb_array_elements(p_items) x limit 100) e
   where (x->>'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

  update public.titles t
     set duration_s = m.dur,
         runtime_minutes = coalesce(t.runtime_minutes, greatest(1, least(round(m.dur / 60.0), 1440))::smallint)
    from _mwp m
   where t.id = m.id and m.dur between 1 and 86400 and t.duration_s is null;
  get diagnostics v_dur = row_count;

  with s as (
    update public.media_sources ms set suspect_at = now()
     where ms.title_id in (select id from _mwp where dead) and ms.provider = 'onefichier' and ms.removed_at is null
       and (ms.suspect_at is null or ms.suspect_at < now() - interval '6 hours')
    returning ms.folder_id
  ), f as (
    update public.watch_folders w set force_full = true, next_scan_at = least(w.next_scan_at, now())
     where w.folder_id in (select distinct folder_id from s where folder_id is not null)
       and w.active and w.missing_since is null and not coalesce(w.capped, false)
    returning 1
  )
  select count(*) into v_dead from s;

  update public.media_work w
     set preview_claimed_at = null,
         preview_failed_at = case when m.failed or m.dead then now() else w.preview_failed_at end,
         preview_tries = case when m.failed or m.dead then least(w.preview_tries + 1, 30) else w.preview_tries end
    from _mwp m where w.title_id = m.id;
  return jsonb_build_object('durations', v_dur, 'dead', v_dead);
end $$;

/** Espace occupé par tout ce que fabrique le travailleur (images + aperçus) : l'offre gratuite plafonne le stockage à 1 Go. */
create or replace function public.media_worker_storage_mb()
returns integer language sql stable security definer set search_path = public as $$
  select round(coalesce(sum((metadata->>'size')::bigint), 0) / 1e6)::int from storage.objects where bucket_id in ('stills', 'previews')
$$;

/** Aperçus restant à fabriquer (index partiel : rapide une fois le remplissage avancé). */
create or replace function public.media_worker_preview_stats()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'no_preview', (select count(*) from public.titles where is_published and type = 'movie' and preview_path is null),
    'previews_mb', (select round(coalesce(sum((metadata->>'size')::bigint), 0) / 1e6)::int from storage.objects where bucket_id = 'previews'),
    'previews', (select count(*) from storage.objects where bucket_id = 'previews')
  )
$$;

revoke all on function public.media_worker_claim_previews(integer) from public, anon, authenticated;
revoke all on function public.media_worker_preview(uuid, text) from public, anon, authenticated;
revoke all on function public.media_worker_preview_report(jsonb) from public, anon, authenticated;
revoke all on function public.media_worker_preview_stats() from public, anon, authenticated;
grant execute on function public.media_worker_claim_previews(integer) to service_role;
grant execute on function public.media_worker_preview(uuid, text) to service_role;
grant execute on function public.media_worker_preview_report(jsonb) to service_role;
grant execute on function public.media_worker_preview_stats() to service_role;
