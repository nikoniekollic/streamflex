-- Audit de sécurité du 25/11 (run-1) : corrections côté base.

-- ───────── 4.7 watch_tick() appelable par tout compte connecté (passes de surveillance 1fichier à volonté)
-- Seule la tâche planifiée (postgres) l'appelle ; watch_verify ne sert qu'à l'Edge Function (service_role).
revoke all on function public.watch_tick() from public, anon, authenticated;
revoke all on function public.watch_verify(text) from public, anon, authenticated;
grant execute on function public.watch_verify(text) to service_role;

-- ───────── 4.4 has_active_subscription(p_user) révélait si un AUTRE compte est abonné ou admin
-- p_user n'est plus pris en compte que pour l'admin, service_role ou un appel direct à la base (tâches planifiées).
create or replace function public.has_active_subscription(p_user uuid default null)
returns boolean language sql stable security definer set search_path = '' as $$
  with who as (
    select case
      when p_user is null or p_user = (select auth.uid()) then (select auth.uid())
      when (select auth.role()) is null or (select auth.role()) = 'service_role' then p_user
      when exists (select 1 from public.profiles a where a.id = (select auth.uid()) and a.role = 'admin') then p_user
    end as uid
  )
  select exists (
    select 1 from who, public.subscriptions s
    where s.user_id = who.uid and s.status = 'active' and s.ends_at > now()
  ) or exists (
    select 1 from who, public.profiles p where p.id = who.uid and p.role = 'admin'
  );
$$;

-- ───────── 4.5 durées réelles déclarées par n'importe quel compte inscrit (même sans abonnement)
-- Abonnés actifs seulement, titres publiés seulement.
create or replace function public.report_title_duration(p_title uuid, p_seconds numeric)
returns void language plpgsql security definer set search_path = 'public' as $function$
begin
  if not public.has_active_subscription() then return; end if;
  perform set_config('sf.keep_updated', '1', true);
  update public.titles
     set duration_s = round(p_seconds)::int,
         runtime_minutes = coalesce(runtime_minutes, greatest(1, least(round(p_seconds / 60.0), 1440))::smallint)
   where id = p_title and is_published and duration_s is null and p_seconds between 5 and 86400;
end $function$;

create or replace function public.report_durations(p_items jsonb)
returns integer language plpgsql security definer set search_path = 'public' as $function$
declare n int;
begin
  if auth.uid() is null or jsonb_typeof(p_items) <> 'array' or not public.has_active_subscription() then return 0; end if;
  perform set_config('sf.keep_updated', '1', true);
  with src as (
    select distinct on (id) id, s from (
      select (x->>'id')::uuid as id, round((x->>'s')::numeric)::int as s
        from (select x from jsonb_array_elements(p_items) x limit 100) e
       where (x->>'id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and jsonb_typeof(x->'s') = 'number'
    ) v
  )
  update public.titles t
     set duration_s = s.s,
         runtime_minutes = coalesce(t.runtime_minutes, greatest(1, least(round(s.s / 60.0), 1440))::smallint)
    from src s
   where t.id = s.id and t.is_published and t.duration_s is null and s.s between 1 and 86400;
  get diagnostics n = row_count;
  return n;
end $function$;

-- ───────── 4.6 un profil Enfants passait en adulte avec son PROPRE PIN (choisi par l'enfant)
-- Sous contrôle parental, passer un profil Enfants en adulte ou changer son PIN exige le PIN d'un profil adulte.
create or replace function public.update_viewer_profile(p_id uuid, p_name text, p_avatar_url text default null, p_is_kids boolean default null, p_new_pin text default null, p_pin text default null)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare
  v_uid uuid := (select auth.uid());
  v public.viewer_profiles%rowtype;
  v_needs_pin boolean;
  v_adult_only boolean;
  v_kids boolean;
begin
  select * into v from public.viewer_profiles where id = p_id and user_id = v_uid for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  v_kids := coalesce(p_is_kids, v.is_kids_profile);
  if p_new_pin is not null and p_new_pin <> '' and p_new_pin !~ '^\d{4}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid_pin');
  end if;
  -- PIN requis si : profil protégé, ou passage enfant → adulte / changement de PIN sous contrôle parental
  v_needs_pin := v.pin_code is not null
    or (public._parental_enabled(v_uid) and ((v.is_kids_profile and not v_kids) or p_new_pin is not null));
  -- profil Enfants qui devient adulte ou dont le PIN change : le PIN du profil lui-même ne suffit pas
  v_adult_only := public._parental_enabled(v_uid) and v.is_kids_profile and (not v_kids or p_new_pin is not null);
  if v_needs_pin then
    if public._viewer_pin_locked(v_uid) then return jsonb_build_object('ok', false, 'error', 'pin_locked'); end if;
    if not public._viewer_pin_matches(v_uid, case when v_adult_only then null else p_id end, p_pin, true) then
      return jsonb_build_object('ok', false, 'error', case when v_adult_only then 'parental_pin_required' else 'wrong_pin' end);
    end if;
  end if;
  begin
    update public.viewer_profiles set
      name = btrim(p_name),
      avatar_url = nullif(btrim(p_avatar_url), ''),
      is_kids_profile = v_kids,
      pin_code = case
        when p_new_pin is null then pin_code
        when p_new_pin = '' then null
        else extensions.crypt(p_new_pin, extensions.gen_salt('bf', 8)) end
    where id = p_id;
  exception
    when unique_violation then return jsonb_build_object('ok', false, 'error', 'name_taken');
    when check_violation then return jsonb_build_object('ok', false, 'error', 'invalid_values');
  end;
  -- PIN changé ou retiré : les déverrouillages des autres sessions tombent
  if p_new_pin is not null then
    delete from public.viewer_profile_unlocks u
     where u.profile_id = p_id and u.session_id is distinct from coalesce((select auth.jwt()) ->> 'session_id', '');
  end if;
  return jsonb_build_object('ok', true);
end $function$;

-- ───────── 4.3 le verrou PIN n'était appliqué que dans le navigateur
-- Un PIN correct déverrouille le profil pour la SESSION de connexion en cours (une nouvelle connexion redemande le PIN,
-- comme le site). Lecture (can_profile_watch, resolve-stream) et historique exigent ce déverrouillage.
create table if not exists public.viewer_profile_unlocks (
  profile_id uuid not null references public.viewer_profiles (id) on delete cascade,
  session_id text not null,
  user_id uuid not null,
  unlocked_at timestamptz not null default now(),
  primary key (profile_id, session_id)
);
alter table public.viewer_profile_unlocks enable row level security;
revoke all on public.viewer_profile_unlocks from anon, authenticated;

-- Profil du compte connecté et utilisable : sans PIN, ou déverrouillé dans cette session (30 jours au plus).
create or replace function public._profile_unlocked(p_profile uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.viewer_profiles v
     where v.id = p_profile and v.user_id = (select auth.uid())
       and (v.pin_code is null or exists (
         select 1 from public.viewer_profile_unlocks u
          where u.profile_id = v.id
            and u.session_id = coalesce((select auth.jwt()) ->> 'session_id', '')
            and u.unlocked_at > now() - interval '30 days'))
  );
$$;
revoke all on function public._profile_unlocked(uuid) from public, anon;
grant execute on function public._profile_unlocked(uuid) to authenticated;

create or replace function public.unlock_viewer_profile(p_id uuid, p_pin text default null)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare v_uid uuid := (select auth.uid()); v_has_pin boolean;
begin
  select pin_code is not null into v_has_pin from public.viewer_profiles where id = p_id and user_id = v_uid;
  if v_has_pin is null then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  if not v_has_pin then return jsonb_build_object('ok', true); end if;
  if public._viewer_pin_locked(v_uid) then return jsonb_build_object('ok', false, 'error', 'pin_locked'); end if;
  if public._viewer_pin_matches(v_uid, p_id, p_pin, false) then
    insert into public.viewer_profile_unlocks (profile_id, session_id, user_id)
    values (p_id, coalesce((select auth.jwt()) ->> 'session_id', ''), v_uid)
    on conflict (profile_id, session_id) do update set unlocked_at = now();
    delete from public.viewer_profile_unlocks where user_id = v_uid and unlocked_at < now() - interval '30 days';
    return jsonb_build_object('ok', true);
  end if;
  return jsonb_build_object('ok', false, 'error', 'wrong_pin');
end $function$;

-- 'profile_locked' : profil protégé non déverrouillé dans cette session
create or replace function public.can_profile_watch(p_profile_id uuid, p_title_id uuid)
returns text language sql stable set search_path = '' as $function$
  select case
    when v.id is null then 'profile_not_found'
    when not public._profile_unlocked(v.id) then 'profile_locked'
    when not v.is_kids_profile then 'ok'
    when public.is_kids_safe(t.maturity_rating, t.id) then 'ok'
    else 'kids_restricted' end
  from (select 1) x
  left join public.viewer_profiles v on v.id = p_profile_id and v.user_id = (select auth.uid())
  left join public.titles t on t.id = p_title_id
$function$;

create or replace function public.my_watch_history(p_profile_id uuid, p_limit integer default 60, p_offset integer default 0)
returns table(title_id uuid, type title_type, slug text, title text, synopsis text, release_year smallint, runtime_minutes smallint, maturity_rating text, poster_url text, backdrop_url text, logo_url text, published_at timestamp with time zone, episode_id uuid, season_number smallint, episode_number smallint, episode_name text, position_seconds integer, duration_seconds integer, ratio real, updated_at timestamp with time zone, total_count bigint)
language sql stable set search_path = '' as $function$
  with latest as (
    select distinct on (wp.title_id) wp.*
    from public.watch_progress wp
    where wp.user_id = (select auth.uid()) and wp.profile_id = p_profile_id
      and public._profile_unlocked(p_profile_id)
    order by wp.title_id, wp.updated_at desc
  )
  select t.id, t.type, t.slug, t.title, t.synopsis, t.release_year, t.runtime_minutes, t.maturity_rating,
         t.poster_url, t.backdrop_url, t.logo_url, t.published_at,
         l.episode_id, s.season_number, e.episode_number, e.name,
         l.position_seconds, l.duration_seconds,
         case when l.duration_seconds > 0 then least(1, l.position_seconds::real / l.duration_seconds) else 0 end,
         l.updated_at, count(*) over ()
  from latest l
  join public.titles t on t.id = l.title_id
  left join public.episodes e on e.id = l.episode_id
  left join public.seasons s on s.id = e.season_id
  order by l.updated_at desc
  limit least(greatest(coalesce(p_limit, 60), 1), 200) offset greatest(coalesce(p_offset, 0), 0);
$function$;

-- ───────── 4.2 un abonné pouvait remplacer le lien de lecture partagé de N'IMPORTE QUEL film (servi ensuite à tous)
-- Un lien n'est accepté que (1) pour un film que resolve-stream vient de faire débrider à CET abonné (autorisation de
-- 15 min, utilisable une fois) et (2) si le nom du fichier dans le lien correspond à une source active du film.
create table if not exists public.unlocked_link_grants (
  user_id uuid not null,
  title_id uuid not null references public.titles (id) on delete cascade,
  expires_at timestamptz not null,
  primary key (user_id, title_id)
);
alter table public.unlocked_link_grants enable row level security;
revoke all on public.unlocked_link_grants from anon, authenticated;

-- nom de fichier réduit à ses lettres et chiffres (minuscules ; séquences %xx du lien retirées)
create or replace function public._link_name_key(p text)
returns text language sql immutable set search_path = '' as $$
  select lower(regexp_replace(regexp_replace(coalesce(p, ''), '%[0-9A-Fa-f]{2}', '', 'g'), '[^A-Za-z0-9]', '', 'g'))
$$;

create or replace function public._link_matches_title(p_title uuid, p_url text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.media_sources m
     where m.title_id = p_title and m.provider = 'onefichier' and coalesce(m.is_active, true) and m.removed_at is null
       and char_length(public._link_name_key(m.remote_name)) >= 4
       and position(public._link_name_key(m.remote_name) in public._link_name_key(split_part(p_url, '/', 6))) > 0
  )
$$;
revoke all on function public._link_matches_title(uuid, text) from public, anon, authenticated;

create or replace function public.share_unlocked_links(p_items jsonb)
returns int language plpgsql security definer set search_path = public as $$
declare v_n int := 0; v_ttl interval := interval '90 minutes'; v_uid uuid := auth.uid();
begin
  if v_uid is null or not public.has_active_subscription() then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 50 then
    raise exception 'invalid_items' using errcode = '22023';
  end if;

  with src as (
    select (i->>'title_id')::uuid as title_id, i->>'url' as url, coalesce((i->>'replace')::boolean, false) as rep
    from jsonb_array_elements(p_items) i
    where (i->>'title_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      and (i->>'url') ~ '^https://[a-z0-9.-]+\.(debrid\.it|alld\.io|alldebrid\.com)/dl/[^[:space:]]+$' and char_length(i->>'url') <= 600
  ), ok as (
    select s.* from src s
     where exists (select 1 from public.titles t where t.id = s.title_id and t.is_published)
       and exists (select 1 from public.unlocked_link_grants g where g.user_id = v_uid and g.title_id = s.title_id and g.expires_at > now())
       and public._link_matches_title(s.title_id, s.url)
  ), used as (
    delete from public.unlocked_link_grants g using ok where g.user_id = v_uid and g.title_id = ok.title_id returning 1
  ), up as (
    insert into public.unlocked_links as u (title_id, url, created_at, expires_at)
    select title_id, url, now(), now() + v_ttl from ok
    on conflict (title_id) do update
      set url = excluded.url, created_at = now(), expires_at = excluded.expires_at
      where u.expires_at < now() + interval '10 minutes'
         or exists (select 1 from ok o where o.title_id = u.title_id and o.rep)
    returning 1
  )
  select count(*) into v_n from up;

  delete from public.unlocked_links where expires_at < now() - interval '1 day';
  delete from public.unlocked_link_grants where expires_at < now() - interval '1 hour';
  return v_n;
end $$;
revoke all on function public.share_unlocked_links(jsonb) from public, anon;
grant execute on function public.share_unlocked_links(jsonb) to authenticated;

-- liens déjà partagés dont le nom ne correspond à aucune source du film : retirés (ils seront redébridés)
delete from public.unlocked_links u where not public._link_matches_title(u.title_id, u.url);
