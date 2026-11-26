import { notFound } from '@tanstack/react-router'
import { FunctionsHttpError } from '@supabase/supabase-js'
import type { TypedSupabaseClient } from '@/lib/supabase'
import type { Enums, Tables } from '@/types/database'
import { fetchSubtitles, type SubtitleTrack } from '@/lib/subtitles'
import { DebridClientError, unlockInBrowser, type ClientDebrid } from '@/lib/alldebrid'
import { isGoneError, reportDeadTitle } from '@/lib/dead-files'
import { shareLink } from '@/lib/shared-links'
import { clearAllActiveProfiles } from '@/lib/viewer-profiles'

export type Quality = Enums<'video_quality'>

export type StreamInfo = {
  url: string
  provider: Enums<'video_provider'>
  quality: Quality
  sourceId: string
  qualities: Quality[]
  /** langues audio disponibles (toutes sources) */
  audios: string[]
  /** langues audio de la source servie */
  audio: string[]
  expiresAt: number
  cached: boolean
}

export type StreamErrorCode =
  | 'unauthorized'
  | 'profile_required'
  | 'kids_restricted'
  | 'subscription_required'
  | 'ip_banned'
  | 'title_not_found'
  | 'episode_required'
  | 'episode_not_found'
  | 'no_source'
  | 'source_offline'
  | 'source_unavailable'
  | 'host_busy'
  | 'all_sources_failed'
  | 'network'
  | 'unknown'

export const STREAM_ERROR_TITLES: Record<StreamErrorCode, string> = {
  unauthorized: 'Session expirée',
  profile_required: 'Profil requis',
  kids_restricted: 'Profil Enfants',
  subscription_required: 'Abonnement requis',
  ip_banned: 'Accès bloqué',
  title_not_found: 'Titre introuvable',
  episode_required: 'Épisode requis',
  episode_not_found: 'Épisode introuvable',
  no_source: 'Aucune source',
  source_offline: 'Fichier hors ligne',
  source_unavailable: 'Source temporairement indisponible',
  host_busy: 'Hébergeur saturé',
  all_sources_failed: 'Sources indisponibles',
  network: 'Erreur réseau',
  unknown: 'Lecture impossible',
}

/** Erreurs pour lesquelles un nouvel essai a du sens. */
export const RETRYABLE_STREAM_ERRORS: StreamErrorCode[] = ['source_unavailable', 'host_busy', 'all_sources_failed', 'network', 'unknown']

export class StreamError extends Error {
  constructor(
    readonly code: StreamErrorCode,
    /** code brut d'Alldebrid, pour comprendre un échec */
    readonly detail?: string,
    /** échec côté Alldebrid (hors fichier supprimé) : le lien direct 1fichier peut prendre le relais */
    readonly fallbackDirect = false,
  ) {
    super(code)
  }
}

export const STREAM_ERROR_MESSAGES: Record<StreamErrorCode, string> = {
  unauthorized: 'Session expirée. Reconnecte-toi.',
  profile_required: 'Choisis un profil pour lancer la lecture.',
  kids_restricted: "Ce contenu n'est pas disponible sur un profil Enfants.",
  subscription_required: "Un abonnement actif est nécessaire pour lancer la lecture. Active un code depuis ton profil.",
  ip_banned: "L'accès est bloqué depuis ton adresse IP.",
  title_not_found: 'Ce titre est introuvable.',
  episode_required: 'Choisis un épisode.',
  episode_not_found: 'Cet épisode est introuvable.',
  no_source: "Aucune source vidéo n'est disponible pour ce titre.",
  source_offline: "Le fichier vidéo est hors ligne ou a été supprimé chez l'hébergeur.",
  source_unavailable: 'Le service de lecture est momentanément indisponible. Réessaie dans quelques minutes.',
  host_busy: "L'hébergeur est temporairement saturé. Réessaie dans quelques minutes.",
  all_sources_failed: 'Toutes les sources sont momentanément indisponibles. Réessaie dans quelques minutes.',
  network: 'Erreur réseau. Vérifie ta connexion.',
  unknown: 'Impossible de lancer la lecture.',
}

export type ResolveParams = {
  profileId: string
  titleId: string
  episodeId: string | null
  quality?: Quality
  audio?: string
  refresh?: boolean
  exclude?: string[]
  /** aperçu / capture : ne compte pas comme une lecture (monitoring des fichiers) */
  preview?: boolean
  /** ignore Alldebrid : lien direct de l'API 1fichier du compte (repli quand Alldebrid a atteint ses limites) */
  direct?: boolean
}

// Alldebrid en panne / limite atteinte (MAX_DAILY_DOWNLOAD…) : on passe par le lien direct 1fichier (API du compte, côté serveur)
// et on ne réessaie pas Alldebrid pendant ALLDEBRID_PAUSE_MS (les limites journalières ne se lèvent pas en quelques secondes).
const ALLDEBRID_PAUSE_MS = 10 * 60_000
let alldebridPausedUntil = 0
let directNotice = false
const noticeListeners = new Set<() => void>()
function setDirectNotice(v: boolean) {
  if (directNotice === v) return
  directNotice = v
  noticeListeners.forEach((l) => l())
}
/** true tant qu'un lien est obtenu directement chez 1fichier (affiché sur l'écran de chargement) */
export const directNoticeStore = {
  subscribe: (l: () => void) => {
    noticeListeners.add(l)
    return () => void noticeListeners.delete(l)
  },
  get: () => directNotice,
}

export async function resolveStream(supabase: TypedSupabaseClient, params: ResolveParams): Promise<StreamInfo> {
  const paused = Date.now() < alldebridPausedUntil
  if (paused && params.preview && !params.direct) throw new StreamError('host_busy') // les aperçus ne sollicitent pas le budget 1fichier (sauf demande explicite : jaquettes de modèles)
  const direct = params.direct === true || paused
  const notice = direct && !params.preview
  if (notice) setDirectNotice(true)
  try {
    return await resolveStreamOnce(supabase, { ...params, direct })
  } catch (e) {
    if (e instanceof StreamError && e.fallbackDirect && !direct && !params.preview) {
      alldebridPausedUntil = Date.now() + ALLDEBRID_PAUSE_MS
      setDirectNotice(true)
      try {
        return await resolveStreamOnce(supabase, { ...params, direct: true })
      } finally {
        setDirectNotice(false)
      }
    }
    throw e
  } finally {
    if (notice) setDirectNotice(false)
  }
}

async function resolveStreamOnce(supabase: TypedSupabaseClient, params: ResolveParams): Promise<StreamInfo> {
  const { data, error } = await supabase.functions.invoke<StreamInfo & { clientDebrid?: ClientDebrid }>('resolve-stream', { body: params })
  if (error) {
    if (error instanceof FunctionsHttpError) {
      const body = (await error.context.json().catch(() => ({}))) as { error?: StreamErrorCode }
      // profil absent ou protégé par PIN non déverrouillé dans cette session → « Qui est-ce ? »
      if (body.error === 'profile_required') clearAllActiveProfiles()
      throw new StreamError(body.error && body.error in STREAM_ERROR_MESSAGES ? body.error : 'unknown')
    }
    throw new StreamError('network')
  }
  if (data?.clientDebrid) {
    try {
      const u = await unlockInBrowser(data.clientDebrid)
      if (!params.episodeId) shareLink(supabase, params.titleId, u.url, !!params.refresh) // cache partagé des liens débridés
      const { clientDebrid: _omit, ...info } = data
      return { ...info, url: u.url, expiresAt: Date.now() + u.ttl * 1000 }
    } catch (e) {
      const f = e instanceof DebridClientError ? e.failure : 'unavailable'
      if (isGoneError(e)) reportDeadTitle(supabase, params.titleId) // fichier supprimé chez 1fichier : retiré du site sous 5 min
      console.error('[StreamFlex] Alldebrid (navigateur) :', e instanceof DebridClientError ? e.code : e)
      throw new StreamError(f === 'offline' ? 'source_offline' : f === 'host_busy' ? 'host_busy' : 'source_unavailable', e instanceof DebridClientError ? e.code : undefined, f !== 'offline')
    }
  }
  if (!data?.url) throw new StreamError('unknown')
  return data
}

type EpisodeRow = Pick<Tables<'episodes'>, 'id' | 'season_id' | 'episode_number' | 'name'> & { season_number: number }

export type WatchData = {
  title: Pick<Tables<'titles'>, 'id' | 'type' | 'slug' | 'title' | 'backdrop_url'>
  episode: EpisodeRow | null
  nextEpisode: EpisodeRow | null
  startAt: number
  subtitles: SubtitleTrack[]
}

export async function loadWatch(
  supabase: TypedSupabaseClient,
  profileId: string,
  titleId: string,
  episodeParam: string | undefined,
  t: number | undefined,
): Promise<WatchData> {
  const { data: title, error } = await supabase
    .from('titles')
    .select('id, type, slug, title, backdrop_url')
    .eq('id', titleId)
    .maybeSingle()
  if (error) throw error
  if (!title) throw notFound()

  let episode: EpisodeRow | null = null
  let nextEpisode: EpisodeRow | null = null

  if (title.type === 'series') {
    const [seasonsRes, episodesRes, lastRes] = await Promise.all([
      supabase.from('seasons').select('id, season_number').eq('title_id', titleId).range(0, 99),
      supabase.from('episodes').select('id, season_id, episode_number, name').eq('title_id', titleId).range(0, 999),
      episodeParam
        ? Promise.resolve({ data: null })
        : supabase
            .from('watch_progress')
            .select('episode_id')
            .eq('profile_id', profileId)
            .eq('title_id', titleId)
            .not('episode_id', 'is', null)
            .order('updated_at', { ascending: false })
            .range(0, 0)
            .maybeSingle(),
    ])
    const seasonNo = new Map((seasonsRes.data ?? []).map((s) => [s.id, s.season_number]))
    const episodes: EpisodeRow[] = (episodesRes.data ?? [])
      .map((e) => ({ ...e, season_number: seasonNo.get(e.season_id) ?? 0 }))
      .sort((a, b) => a.season_number - b.season_number || a.episode_number - b.episode_number)

    const targetId = episodeParam ?? lastRes.data?.episode_id ?? episodes[0]?.id
    const idx = episodes.findIndex((e) => e.id === targetId)
    if (idx === -1) throw new StreamError(episodes.length ? 'episode_not_found' : 'no_source')
    episode = episodes[idx]
    nextEpisode = episodes[idx + 1] ?? null
  }

  let progressQuery = supabase
    .from('watch_progress')
    .select('position_seconds, duration_seconds')
    .eq('profile_id', profileId)
    .eq('title_id', titleId)
  progressQuery = episode ? progressQuery.eq('episode_id', episode.id) : progressQuery.is('episode_id', null)

  const [progressRes, subtitles] = await Promise.all([
    progressQuery.maybeSingle(),
    fetchSubtitles(supabase, { titleId, episodeId: episode?.id ?? null }),
  ])
  const pr = progressRes.data
  const ratio = pr?.duration_seconds ? pr.position_seconds / pr.duration_seconds : 0
  const saved = pr && ratio <= 0.95 ? pr.position_seconds : 0 // > 95 % : relance depuis le début
  return { title, episode, nextEpisode, startAt: t ?? saved, subtitles }
}

export function formatTime(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00'
  const s = Math.floor(totalSeconds % 60)
  const m = Math.floor((totalSeconds / 60) % 60)
  const h = Math.floor(totalSeconds / 3600)
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}
