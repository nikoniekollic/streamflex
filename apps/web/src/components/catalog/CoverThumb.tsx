import { useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { useSiteSettings } from '@/lib/site-settings'
import { CSS_FIT } from '@/components/catalog/HoverPreview'
import { stillUrlFor } from '@/lib/cover'

/**
 * Visuel d'un film = l'image de SA vidéo prise par le travailleur autonome (bucket « stills », au moment enregistré),
 * au lieu de l'image du modèle commune à tous ses films. Utilisé dans l'admin (liste du catalogue), la file de lecture et
 * les cartes de modèles. `fallback` s'affiche tant que l'image n'existe pas. Aucun appel d'API, aucune vidéo chargée.
 * (`coverPos`, `order`, `direct` : anciens réglages de l'aperçu vidéo, sans effet.)
 */
export function CoverThumb({ titleId, fallback, className }: { titleId: string; coverPos?: number | null; fallback?: ReactNode; className?: string; order?: number; direct?: boolean }) {
  const fit = CSS_FIT[useSiteSettings().preview.cardFit]
  const [missing, setMissing] = useState<string | null>(null)
  return (
    <div className={cn('relative overflow-hidden bg-neutral-900', className)}>
      {fallback}
      {missing !== titleId && (
        <img src={stillUrlFor(titleId)} alt="" aria-hidden loading="lazy" decoding="async" draggable={false} onError={() => setMissing(titleId)} className="pointer-events-none absolute inset-0 size-full bg-black" style={{ objectFit: fit }} />
      )}
    </div>
  )
}
