import type { TypedSupabaseClient } from '@/lib/supabase'
import { StreamError } from '@/lib/stream'
import { DebridClientError, unlockInBrowser, type ClientDebrid } from '@/lib/alldebrid'
import { shareLink } from '@/lib/shared-links'
import { isGoneError, reportDeadTitle } from '@/lib/dead-files'

// Liens de lecture débridés à la demande, pour les OUTILS seulement : moment de la jaquette (admin), lecture des durées
// (page d'un modèle, panneau admin) et préparation du lecteur. Les jaquettes n'en demandent plus : leurs aperçus sont des
// images animées (WebP) fabriquées une fois par le travailleur autonome et stockés (titles.preview_path, voir components/catalog/HoverPreview).
//  • une requête serveur par lot (jusqu'à 24 films), débridage 8 en parallèle, budget Alldebrid (limite : 600/min) ;
//  • liens gardés en mémoire seulement, le temps de la visite (plus aucun cache dans le navigateur).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UNLOCK_BUDGET_PER_MIN = 360 // 60 % de la limite d'Alldebrid (600/min) : le lecteur garde de la marge
const UNLOCK_PARALLEL = 8 // mesuré le 8 nov. : 1 en parallèle = 1,5 lien/s, 3 = 2,4/s, 6 = 5,5/s ; limite d'Alldebrid : 12/s
const UNLOCK_GAP_MS = 80
const OK_TTL_MS = 100 * 60_000 // les liens Alldebrid valent ~2 h : on les jette un peu avant
const FAIL_TTL_MS = 5 * 60_000
const BREAKER_AFTER = 4
const BREAKER_MS = 15 * 60_000

// Ancien cache des liens d'aperçu (localStorage) : effacé chez tous ceux qui l'avaient encore (il n'est plus écrit).
try {
  localStorage.removeItem('sf:preview-links:v1')
} catch {
  /* stockage indisponible */
}

export type PreviewMeta = { quality: string; qualities: string[] }
type Entry = { url: string | null; until: number; meta?: PreviewMeta }
const stale = new Set<string>()
const cache = new Map<string, Entry>()
const inflight = new Map<string, Promise<string | null>>()
let failStreak = 0
let pausedUntil = 0

export type Wanted = { cancelled: boolean }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function remember(titleId: string, url: string | null, meta?: PreviewMeta) {
  cache.set(titleId, { url, until: Date.now() + (url ? OK_TTL_MS : FAIL_TTL_MS), meta })
}

/** Lien déjà connu (null = inconnu ou indisponible). */
export const peekPreviewUrl = (titleId: string): string | null => {
  const hit = cache.get(titleId)
  return hit && hit.until > Date.now() ? hit.url : null
}

/** Qualités connues du film (avec le lien) ; undefined = inconnues. */
export const peekPreviewMeta = (titleId: string): PreviewMeta | undefined => {
  const hit = cache.get(titleId)
  return hit && hit.until > Date.now() ? hit.meta : undefined
}

/** Le lien ne marche plus (expiré) : on l'oublie pour en demander un neuf au prochain besoin. */
export function invalidatePreview(titleId: string) {
  stale.add(titleId) // le lien partagé de ce film est peut-être mort : prochaine demande = nouveau débridage, qui le remplace
  cache.delete(titleId)
}

// ───────── Débridage : 3 en parallèle, le survol d'abord
let unlockActive = 0
let lastUnlockAt = 0
const unlockTimes: number[] = []
let rateLimitedUntil = 0
const waitHigh: (() => void)[] = []
const waitLow: { order: number; go: () => void }[] = []
async function acquireUnlock(high: boolean, order = 0) {
  if (unlockActive < UNLOCK_PARALLEL) {
    unlockActive++
  } else {
    // créneau transmis tel quel ; les aperçus passent dans l'ordre de la page (première ligne d'abord)
    await new Promise<void>((go) => (high ? waitHigh.push(go) : waitLow.push({ order, go })))
  }
  // budget par minute (les aperçus seulement : le survol passe devant)
  const now = Date.now()
  while (unlockTimes.length && unlockTimes[0] < now - 60_000) unlockTimes.shift()
  let at = Math.max(now, lastUnlockAt + UNLOCK_GAP_MS, rateLimitedUntil)
  if (!high && unlockTimes.length >= UNLOCK_BUDGET_PER_MIN) at = Math.max(at, unlockTimes[0] + 60_000)
  lastUnlockAt = at
  unlockTimes.push(at)
  if (at > Date.now()) await sleep(at - Date.now())
}
function releaseUnlock() {
  const hi = waitHigh.shift()
  if (hi) return hi()
  if (waitLow.length) {
    let best = 0
    for (let i = 1; i < waitLow.length; i++) if (waitLow[i].order < waitLow[best].order) best = i
    return waitLow.splice(best, 1)[0].go()
  }
  unlockActive--
}

function noteFailure(message: string) {
  console.warn('[StreamFlex][preview] aperçu indisponible :', message)
  if (message === 'RATE_LIMIT') {
    rateLimitedUntil = Date.now() + 45_000 // Alldebrid répond 429/503 : on lève le pied 45 s
    return
  }
  if (++failStreak >= BREAKER_AFTER) {
    pausedUntil = Date.now() + BREAKER_MS
    failStreak = 0
  }
}

type BatchItem = { titleId: string; sourceId: string; url: string; clientDebrid: ClientDebrid | null; quality?: string; qualities?: string[] }

async function fetchBatch(s: TypedSupabaseClient, profileId: string, ids: string[]): Promise<BatchItem[]> {
  const refreshIds = ids.filter((id) => stale.has(id))
  const { data, error } = await s.functions.invoke<{ items?: BatchItem[] }>('resolve-stream', { body: { profileId, titleIds: ids, preview: true, ...(refreshIds.length ? { refreshIds } : {}) } })
  if (error) throw new StreamError('network')
  return data?.items ?? []
}

/** Résout un lot de titres : un appel serveur, puis débridage espacé. Chaque titre finit dans `inflight` / le cache. */
function resolveBatch(s: TypedSupabaseClient, profileId: string, ids: string[], high: boolean, orders?: Map<string, number>) {
  const done = new Map<string, (u: string | null) => void>()
  for (const id of ids) inflight.set(id, new Promise<string | null>((res) => done.set(id, res)))
  const finish = (id: string, url: string | null, meta?: PreviewMeta) => {
    remember(id, url, meta)
    done.get(id)?.(url)
    done.delete(id)
    inflight.delete(id)
  }

  void (async () => {
    let items: BatchItem[] = []
    try {
      items = await fetchBatch(s, profileId, ids)
      failStreak = 0
    } catch (e) {
      noteFailure((e as Error).message)
    }
    const byId = new Map(items.map((i) => [i.titleId, i]))
    await Promise.all(
      ids.map(async (id) => {
        const it = byId.get(id)
        if (!it) return finish(id, null)
        const meta = it.quality ? { quality: it.quality, qualities: it.qualities ?? [it.quality] } : undefined
        if (!it.clientDebrid) return finish(id, it.url || null, meta)
        await acquireUnlock(high, orders?.get(id) ?? 0)
        try {
          const unlocked = (await unlockInBrowser(it.clientDebrid)).url
          shareLink(s, id, unlocked, stale.delete(id)) // dépôt dans le cache partagé : les autres abonnés n'auront rien à débrider
          finish(id, unlocked, meta)
          failStreak = 0
        } catch (e) {
          // un fichier hors ligne n'est pas une panne d'Alldebrid : on ne coupe pas tous les aperçus pour ça
          if (!(e instanceof DebridClientError && e.failure === 'offline')) noteFailure(e instanceof Error ? e.message : 'débridage')
          if (isGoneError(e)) reportDeadTitle(s, id) // fichier supprimé chez 1fichier : retiré du site au prochain passage de la surveillance
          finish(id, null)
        } finally {
          releaseUnlock()
        }
      }),
    )
  })()
}

/** Liens de plusieurs films d'un coup (montage d'un modèle) : une requête serveur, résultats dans l'ordre demandé. */
export function resolveMany(s: TypedSupabaseClient, profileId: string, ids: string[], high = true): Promise<(string | null)[]> {
  const fresh = (id: string) => (cache.get(id)?.until ?? 0) > Date.now()
  const missing = ids.filter((id) => UUID.test(id) && !fresh(id) && !inflight.has(id))
  if (missing.length && Date.now() >= pausedUntil) resolveBatch(s, profileId, missing, high)
  return Promise.all(ids.map((id) => peekPreviewUrl(id) ?? inflight.get(id) ?? Promise.resolve(null)))
}

/** Lien d'un film (outil admin : moment de la jaquette), prioritaire. */
export function getPreviewUrl(s: TypedSupabaseClient, profileId: string, titleId: string, wanted: Wanted): Promise<string | null> {
  if (!UUID.test(titleId)) return Promise.resolve(null)
  const hit = cache.get(titleId)
  if (hit && hit.until > Date.now()) return Promise.resolve(hit.url)
  if (Date.now() < pausedUntil || wanted.cancelled) return Promise.resolve(null)
  const running = inflight.get(titleId)
  if (running) return running
  resolveBatch(s, profileId, [titleId], true)
  return inflight.get(titleId) ?? Promise.resolve(null)
}
