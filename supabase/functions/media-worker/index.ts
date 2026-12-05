// Travailleur autonome (programme sur le PC de l'admin : pipelines/worker/media_worker.py)
// Alldebrid et 1fichier refusent les IP de serveurs : seul un appareil sur une connexion de particulier peut lire les vidéos.
// Ce point d'entrée lui distribue le travail et reçoit les résultats ; il est protégé par la clé WORKER_SECRET (en-tête
// x-worker-secret), sans session utilisateur (verify_jwt = false).
//  • claim  : lot de vidéos à traiter (durée inconnue / pas d'image de jaquette) + clé Alldebrid pour les débrider ;
//  • report : durées lues, fichiers supprimés (vérifiés ensuite par la surveillance 1fichier), échecs (réessayés plus tard) ;
//  • still  : image de jaquette (WebP, 60 Ko au plus) → bucket « stills », devient la jaquette par défaut du film ;
//  • claim_previews / preview / preview_report : aperçus animés (WebP animé muet de ~2,4 s ; GIF en option) fabriqués une fois
//    par vidéo → Cloudflare R2 (<id>.webp, API S3 signée ici : les clés ne quittent pas Supabase) ; l'adresse publique complète
//    est enregistrée dans titles.preview_path et affichée au survol des jaquettes sans aucun appel d'API.
//    Secrets (npx supabase secrets set) : R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_BASE_URL,
//    PREVIEWS_MAX_MB facultatif (9000 par défaut : sous les 10 Go gratuits de R2).
import { json } from '../_shared/cors.ts'
import { adminClient } from '../_shared/admin-client.ts'
import { getSecret } from '../_shared/secrets.ts'
import { background } from '../_shared/background.ts'
import { AwsClient } from 'npm:aws4fetch@1.0.20'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STILLS_MAX_MB = 850 // offre gratuite Supabase : 1 Go de stockage ; au-delà, durées seulement
const STILL_MAX_BYTES = 60_000
const PREVIEW_MAX_BYTES = 1_572_864
const PREVIEWS_MAX_MB_DEFAULT = 9000 // R2 : 10 Go gratuits ; ~78 Ko × 99 800 vidéos ≈ 7,8 Go

// ───────── Cloudflare R2 (API compatible S3)
type R2 = { client: AwsClient; endpoint: string; publicBase: string }
let r2: R2 | null | undefined
function r2Config(): R2 | null {
  if (r2 !== undefined) return r2
  const account = Deno.env.get('R2_ACCOUNT_ID')
  const accessKeyId = Deno.env.get('R2_ACCESS_KEY_ID')
  const secretAccessKey = Deno.env.get('R2_SECRET_ACCESS_KEY')
  const bucket = Deno.env.get('R2_BUCKET')
  const publicBase = (Deno.env.get('R2_PUBLIC_BASE_URL') ?? '').replace(/\/+$/, '')
  // valeurs d'exemple (« xxx ») = non configuré : un Account ID Cloudflare fait 32 caractères hexadécimaux
  if (!account || !/^[0-9a-f]{32}$/i.test(account) || !accessKeyId || /^x+$/i.test(accessKeyId) || !secretAccessKey || /^x+$/i.test(secretAccessKey) || !bucket || /pub-x+\.r2\.dev/i.test(publicBase) || !/^https:\/\/[a-z0-9.-]+(\/[a-z0-9._~-]+)*$/i.test(publicBase)) {
    r2 = null
    return r2
  }
  r2 = {
    client: new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' }),
    endpoint: `https://${account}.r2.cloudflarestorage.com/${encodeURIComponent(bucket)}`,
    publicBase,
  }
  return r2
}

// Espace occupé par les aperçus dans R2 (somme des tailles enregistrées en base)
let previewsSize: { at: number; mb: number } | null = null
async function previewsMb(): Promise<number> {
  if (previewsSize && Date.now() - previewsSize.at < STORAGE_TTL_MS) return previewsSize.mb
  const { data, error } = await adminClient().rpc('media_worker_previews_mb')
  if (error) return previewsSize?.mb ?? 0
  previewsSize = { at: Date.now(), mb: Number(data ?? 0) }
  return previewsSize.mb
}
const STORAGE_TTL_MS = 2 * 60_000
const STATS_TTL_MS = 10 * 60_000

// Espace occupé par les images (rapide) : décide si l'on distribue encore des images à prendre
let storage: { at: number; mb: number } | null = null
async function storageMb(): Promise<number> {
  if (storage && Date.now() - storage.at < STORAGE_TTL_MS) return storage.mb
  const { data, error } = await adminClient().rpc('media_worker_storage_mb')
  if (error) return storage?.mb ?? 0
  storage = { at: Date.now(), mb: Number(data ?? 0) }
  return storage.mb
}

// Restant à traiter (comptage du catalogue, ~3 s) : pour le journal seulement, recalculé en arrière-plan, jamais attendu
let stats: { at: number; data: Record<string, number> } = { at: 0, data: {} }
let statsRunning = false
function refreshStats() {
  if (statsRunning || Date.now() - stats.at < STATS_TTL_MS) return
  statsRunning = true
  stats.at = Date.now()
  void background(
    adminClient()
      .rpc('media_worker_stats')
      .then(({ data }) => {
        if (data) stats = { at: Date.now(), data: data as Record<string, number> }
      })
      .then(() => (statsRunning = false), () => (statsRunning = false)),
  )
}

// Aperçus restant à fabriquer (pour le journal seulement, en arrière-plan)
let pstats: { at: number; data: Record<string, number> } = { at: 0, data: {} }
let pstatsRunning = false
function refreshPreviewStats() {
  if (pstatsRunning || Date.now() - pstats.at < STATS_TTL_MS) return
  pstatsRunning = true
  pstats.at = Date.now()
  void background(
    adminClient()
      .rpc('media_worker_preview_stats')
      .then(({ data }) => {
        if (data) pstats = { at: Date.now(), data: data as Record<string, number> }
      })
      .then(() => (pstatsRunning = false), () => (pstatsRunning = false)),
  )
}

/** Comparaison à temps constant (la clé ne se devine pas caractère par caractère). */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** Vrai fichier WebP (en-tête RIFF....WEBP) : rien d'autre n'entre dans le bucket public. */
const isWebp = (b: Uint8Array) =>
  b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50

/** Vrai GIF animé (GIF87a / GIF89a). */
const isGif = (b: Uint8Array) => b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  const secret = await getSecret('WORKER_SECRET')
  if (!secret || secret.length < 32 || !sameSecret(req.headers.get('x-worker-secret') ?? '', secret)) return json({ error: 'forbidden' }, 403)

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const db = adminClient()
  try {
    switch (body?.action) {
      case 'claim': {
        const mb = await storageMb()
        const stills = mb < STILLS_MAX_MB
        refreshStats()
        const st = { ...stats.data, stills_mb: mb }
        const n = Math.min(50, Math.max(1, Number(body.n) || 12))
        const { data, error } = await db.rpc('media_worker_claim', { p_n: n, p_stills: stills })
        if (error) return json({ error: 'db_error', message: error.message }, 500)
        const items = (data ?? []) as unknown[]
        const key = items.length ? await getSecret('ALLDEBRID_API_KEY') : undefined
        const agent = (await getSecret('ALLDEBRID_AGENT')) ?? 'streamflex'
        return json({ items, debrid: key ? { key, agent } : null, stills, stats: st })
      }
      case 'report': {
        const items = Array.isArray(body.items) ? body.items.slice(0, 100) : []
        if (!items.length) return json({ ok: true })
        const { data, error } = await db.rpc('media_worker_report', { p_items: items })
        if (error) return json({ error: 'db_error', message: error.message }, 500)
        return json({ ok: true, ...(data as object) })
      }
      case 'still': {
        const id = String(body.id ?? '')
        if (!UUID.test(id) || typeof body.image !== 'string') return json({ error: 'invalid' }, 400)
        const pos = typeof body.pos === 'number' && body.pos >= 0 && body.pos <= 0.95 ? body.pos : null
        let bytes: Uint8Array
        try {
          bytes = b64ToBytes(body.image)
        } catch {
          return json({ error: 'invalid_image' }, 400)
        }
        if (bytes.length > STILL_MAX_BYTES || !isWebp(bytes)) return json({ error: 'invalid_image' }, 400)
        const path = `${id.toLowerCase()}.webp`
        const up = await db.storage.from('stills').upload(path, bytes, { contentType: 'image/webp', upsert: true, cacheControl: '31536000' })
        if (up.error) return json({ error: 'storage_error', message: up.error.message }, 500)
        // ?v= : une image refaite (autre moment choisi dans l'admin) n'est pas servie depuis le cache du navigateur
        const url = `${db.storage.from('stills').getPublicUrl(path).data.publicUrl}?v=${Date.now().toString(36)}`
        const { data, error } = await db.rpc('media_worker_still', { p_title: id, p_url: url, p_pos: pos })
        if (error) return json({ error: 'db_error', message: error.message }, 500)
        return json({ ok: true, applied: data === true })
      }
      case 'claim_previews': {
        const mb = await previewsMb()
        const max = Number(Deno.env.get('PREVIEWS_MAX_MB')) || PREVIEWS_MAX_MB_DEFAULT
        refreshPreviewStats()
        const st = { ...pstats.data, storage_mb: mb, storage_max_mb: max }
        if (!r2Config()) return json({ items: [], debrid: null, room: true, configured: false, stats: st })
        if (mb >= max) return json({ items: [], debrid: null, room: false, stats: st })
        const n = Math.min(50, Math.max(1, Number(body.n) || 12))
        const { data, error } = await db.rpc('media_worker_claim_previews', { p_n: n })
        if (error) return json({ error: 'db_error', message: error.message }, 500)
        const items = (data ?? []) as unknown[]
        const key = items.length ? await getSecret('ALLDEBRID_API_KEY') : undefined
        const agent = (await getSecret('ALLDEBRID_AGENT')) ?? 'streamflex'
        return json({ items, debrid: key ? { key, agent } : null, room: true, stats: st })
      }
      case 'preview': {
        const id = String(body.id ?? '')
        const format = body.format === 'gif' ? 'gif' : 'webp'
        if (!UUID.test(id) || typeof body.image !== 'string') return json({ error: 'invalid' }, 400)
        let bytes: Uint8Array
        try {
          bytes = b64ToBytes(body.image)
        } catch {
          return json({ error: 'invalid_image' }, 400)
        }
        if (bytes.length > PREVIEW_MAX_BYTES || !(format === 'gif' ? isGif(bytes) : isWebp(bytes))) return json({ error: 'invalid_image' }, 400)
        const cfg = r2Config()
        if (!cfg) return json({ error: 'r2_not_configured' }, 503)
        const key = `${id.toLowerCase()}.${format}`
        const put = await cfg.client.fetch(`${cfg.endpoint}/${key}`, {
          method: 'PUT',
          body: bytes as Uint8Array<ArrayBuffer>,
          headers: { 'Content-Type': `image/${format}`, 'Cache-Control': 'public, max-age=31536000, immutable' },
        })
        if (!put.ok) return json({ error: 'storage_error', message: `R2 HTTP ${put.status} ${(await put.text()).slice(0, 200)}` }, 502)
        if (previewsSize) previewsSize.mb += bytes.length / 1e6 // le plafond suit sans attendre le prochain comptage
        const { data, error } = await db.rpc('media_worker_preview', { p_title: id, p_url: `${cfg.publicBase}/${key}`, p_bytes: bytes.length })
        if (error) return json({ error: 'db_error', message: error.message }, 500)
        return json({ ok: true, applied: data === true })
      }
      case 'preview_report': {
        const items = Array.isArray(body.items) ? body.items.slice(0, 100) : []
        if (!items.length) return json({ ok: true })
        const { data, error } = await db.rpc('media_worker_preview_report', { p_items: items })
        if (error) return json({ error: 'db_error', message: error.message }, 500)
        return json({ ok: true, ...(data as object) })
      }
      default:
        return json({ error: 'unknown_action' }, 400)
    }
  } catch (e) {
    console.error('[media-worker]', e)
    return json({ error: 'exception' }, 500)
  }
})
