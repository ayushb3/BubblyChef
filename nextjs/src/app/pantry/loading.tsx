import PageHeader from '@/components/layout/PageHeader'
import { StorageLoading } from '@/components/kitchen/StorageParts'

/** The page's own shape while the route loads, so nothing jumps when it arrives (#952). */
export default function PantryLoading() {
  const block = 'block animate-pulse motion-reduce:animate-none'
  const fill = { background: 'var(--color-border)' }
  return (
    <div className="mx-auto flex w-full max-w-lg flex-col">
      <PageHeader eyebrow="" title="Pantry" />
      <div aria-hidden="true" className="flex flex-col gap-2.5 px-4 pt-1 pb-1">
        <span className={`${block} h-[44px] rounded-xl`} style={fill} />
        <div className="grid grid-cols-5 gap-1.5">
          {[0, 1, 2, 3, 4].map((n) => (
            <span key={n} className={`${block} h-[48px] rounded-2xl`} style={fill} />
          ))}
        </div>
        <div className="h-[46px]" />
      </div>
      <div className="px-4 pb-4">
        <StorageLoading rows={6} />
      </div>
    </div>
  )
}
