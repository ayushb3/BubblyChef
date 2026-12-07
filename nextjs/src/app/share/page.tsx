import { Suspense } from 'react'
import ShareImport from '@/components/share/ShareImport'

// The Web Share Target's landing page (manifest `share_target.action`). Android
// opens it with the shared title/text/url as query params.
export default function SharePage() {
  return (
    <main className="min-h-screen pb-24" style={{ background: 'var(--color-bg)' }}>
      <div className="max-w-md mx-auto px-4">
        {/* ShareImport reads the query string, which needs a Suspense boundary. */}
        <Suspense>
          <ShareImport />
        </Suspense>
      </div>
    </main>
  )
}
