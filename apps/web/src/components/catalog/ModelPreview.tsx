import { useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useActiveProfile } from '@/components/profile/ActiveProfileContext'
import { useSiteSettings } from '@/lib/site-settings'
import { randomTitleIds } from '@/lib/playlists'
import { PreviewGif, hoverFit } from '@/components/catalog/HoverPreview'

const CLIPS = 5 // nombre de vidéos mélangées
const STEP_MS = 3200 // durée d'un aperçu animé (4 extraits de 0,8 s)
const known = new Map<string, string[]>() // modèle → vidéos tirées au hasard (gardées : second survol instantané)

/**
 * Aperçu d'un modèle : les aperçus animés stockés (WebP) de quelques-unes de ses vidéos tirées au hasard, l'un après l'autre.
 * Une seule requête (tirage des vidéos, gardé pour la session) ; aucun débridage, aucune vidéo chargée.
 */
export function ModelPreview({ modelId, active }: { modelId: string; active: boolean }) {
  const { activeProfile } = useActiveProfile()
  const { preview: cfg } = useSiteSettings()
  const [ids, setIds] = useState<string[]>(() => known.get(modelId) ?? [])
  const [step, setStep] = useState(0)
  const kids = !!activeProfile?.is_kids_profile

  useEffect(() => {
    if (!active || ids.length || !activeProfile) return
    let alive = true
    void randomTitleIds(supabase, { limit: CLIPS, modelId, kids })
      .catch(() => [])
      .then((r) => {
        known.set(modelId, r)
        if (alive) setIds(r)
      })
    return () => {
      alive = false
    }
  }, [active, ids.length, modelId, kids, activeProfile])

  useEffect(() => {
    if (!active || ids.length < 2) return
    const t = setInterval(() => setStep((s) => s + 1), STEP_MS)
    return () => clearInterval(t)
  }, [active, ids.length])

  if (!active || !ids.length) return null
  // l'aperçu suivant est rendu (masqué) pour être déjà téléchargé au moment de passer ; les autres ne sont pas chargés
  const cur = step % ids.length
  const next = (step + 1) % ids.length
  return (
    <>
      {ids.map((id, i) =>
        i === cur || i === next ? (
          <PreviewGif key={id} titleId={id} active fit={hoverFit(cfg.fit)} position={cfg.hoverPos} className={i === cur ? 'z-[2]' : 'z-[1] !opacity-0'} />
        ) : null,
      )}
    </>
  )
}
