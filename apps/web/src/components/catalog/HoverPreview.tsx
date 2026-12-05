import { useEffect, useState } from 'react'
import type { CatalogTitle } from '@/lib/catalog'
import { cn } from '@/lib/utils'
import { supabase } from '@/lib/supabase'
import { useActiveProfile } from '@/components/profile/ActiveProfileContext'
import { CSS_POS, useSiteSettings, type CardFit, type Fit, type Pos } from '@/lib/site-settings'
import { usePreviewUrl } from '@/lib/model-names'
import { prefetchWatch } from '@/lib/prefetch'

export const CSS_FIT: Record<CardFit, 'cover' | 'contain' | 'fill'> = { cover: 'cover', contain: 'contain', stretch: 'fill' }
/** Réglage « ajustement » de l'admin → mode CSS (adapté = vidéo entière, remplir = rogne, étirer = déforme) */
export const hoverFit = (f: Fit): CardFit => (f === 'auto' ? 'contain' : f === 'cover' ? 'cover' : 'stretch')

// Aperçus animés : un WebP animé (ou GIF) muet de ~2,4 s par vidéo, fabriqué UNE fois par le travailleur autonome et stocké
// sur Cloudflare R2 (adresse publique dans titles.preview_path). Son adresse arrive avec le nom du modèle et la durée (lib/model-names) :
// aucun appel d'API, aucun débridage, aucun cache local. L'image n'est téléchargée qu'au survol (puis gardée par le navigateur).

/** Aperçu animé d'une vidéo, posé par-dessus la jaquette tant que `active` est vrai. Rien si la vidéo n'en a pas encore. */
export function PreviewGif({ titleId, active, fit, position, className }: { titleId: string; active: boolean; fit: CardFit; position: Pos; className?: string }) {
  const src = usePreviewUrl(titleId)
  const [loaded, setLoaded] = useState<string | null>(null)
  const [broken, setBroken] = useState<string | null>(null)
  if (!active || !src || broken === src) return null
  return (
    <img
      src={src}
      alt=""
      aria-hidden
      decoding="async"
      draggable={false}
      onLoad={() => setLoaded(src)}
      onError={() => setBroken(src)}
      style={{ objectFit: CSS_FIT[fit], objectPosition: CSS_POS[position] }}
      className={cn('pointer-events-none absolute inset-0 size-full bg-black transition-opacity duration-300', loaded === src ? 'opacity-100' : 'opacity-0', className)}
    />
  )
}

/** Fond animé d'une page (titre, bannière) : l'aperçu stocké en boucle, réglages de la bannière (Apparence). */
export function PreviewClip({ titleId, active, className }: { titleId: string; active: boolean; className?: string }) {
  const { preview: cfg } = useSiteSettings()
  const [motionOk, setMotionOk] = useState(false)
  useEffect(() => setMotionOk(!window.matchMedia('(prefers-reduced-motion: reduce)').matches), [])
  return <PreviewGif titleId={titleId} active={active && cfg.bannerVideo && motionOk} fit={hoverFit(cfg.bannerFit)} position={cfg.bannerPos} className={className} />
}

/** Jaquette du catalogue : au survol, l'aperçu animé reste DANS la miniature (cœur et liste de lecture restent cliquables). */
export function HoverPreview({ title, active }: { title: CatalogTitle; active: boolean }) {
  const titleId = title.id
  const { activeProfile } = useActiveProfile()
  const profileId = activeProfile?.id
  const { preview: cfg } = useSiteSettings()

  // Survol : les données de la page de lecture (titre, position, sous-titres) sont demandées d'avance → le clic ouvre le lecteur sans attente
  useEffect(() => {
    if (!active || !profileId) return
    const t = setTimeout(() => prefetchWatch(supabase, profileId, titleId, 'saved'), 150)
    return () => clearTimeout(t)
  }, [active, profileId, titleId])

  return <PreviewGif titleId={titleId} active={active} fit={hoverFit(cfg.fit)} position={cfg.hoverPos} className="z-[1]" />
}
