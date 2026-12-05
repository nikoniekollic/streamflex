-- Aperçus animés stockés sur Cloudflare R2 (10 Go gratuits, sortie réseau gratuite) au lieu du bucket Supabase « previews »
-- (1 Go pour tout le projet en offre gratuite). La fonction media-worker dépose le fichier dans R2 (API S3, clés en secrets)
-- puis enregistre son ADRESSE PUBLIQUE COMPLÈTE dans titles.preview_path : le site l'affiche telle quelle, sans appel d'API.
-- Le plafond (9 Go par défaut, secret PREVIEWS_MAX_MB) se calcule sur les tailles enregistrées ici (R2 n'est pas interrogé).
-- Aucun aperçu n'existait encore (preview_path partout null, bucket « previews » vide) : rien à migrer.

comment on column public.titles.preview_path is
  'Aperçu animé : adresse publique complète (Cloudflare R2, https://…/<id>.webp) ; null = pas encore fabriqué';

alter table public.media_work add column if not exists preview_bytes integer;

drop function if exists public.media_worker_preview(uuid, text);

/** Aperçu enregistré (fichier déjà déposé dans R2) : adresse publique + taille (pour le plafond). */
create or replace function public.media_worker_preview(p_title uuid, p_url text, p_bytes integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_url !~* '^https://[a-z0-9.-]+(/[a-z0-9._~-]+)*/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(gif|webp)$' then
    return false;
  end if;
  perform set_config('sf.keep_updated', '1', true);
  update public.titles set preview_path = p_url where id = p_title and preview_path is distinct from p_url;
  get diagnostics n = row_count;
  insert into public.media_work as w (title_id, preview_bytes) values (p_title, greatest(coalesce(p_bytes, 0), 0))
  on conflict (title_id) do update
    set preview_bytes = excluded.preview_bytes, preview_claimed_at = null, preview_failed_at = null, preview_tries = 0;
  return n > 0;
end $$;

/** Espace occupé par les aperçus dans R2 (somme des tailles enregistrées). */
create or replace function public.media_worker_previews_mb()
returns integer language sql stable security definer set search_path = public as $$
  select round(coalesce(sum(preview_bytes), 0) / 1e6)::int from public.media_work where preview_bytes is not null
$$;

create or replace function public.media_worker_preview_stats()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'no_preview', (select count(*) from public.titles where is_published and type = 'movie' and preview_path is null),
    'previews_mb', (select round(coalesce(sum(preview_bytes), 0) / 1e6)::int from public.media_work where preview_bytes is not null),
    'previews', (select count(*) from public.media_work where preview_bytes is not null)
  )
$$;

-- media_worker_storage_mb redevient la place des seules images de jaquette (bucket « stills ») : les aperçus n'y sont plus
create or replace function public.media_worker_storage_mb()
returns integer language sql stable security definer set search_path = public as $$
  select round(coalesce(sum((metadata->>'size')::bigint), 0) / 1e6)::int from storage.objects where bucket_id = 'stills'
$$;

revoke all on function public.media_worker_preview(uuid, text, integer) from public, anon, authenticated;
revoke all on function public.media_worker_previews_mb() from public, anon, authenticated;
grant execute on function public.media_worker_preview(uuid, text, integer) to service_role;
grant execute on function public.media_worker_previews_mb() to service_role;
