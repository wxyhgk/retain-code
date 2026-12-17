import { useTranslation } from 'react-i18next'
import { BrandIcon } from '@renderer/components/brand'
import { Spinner } from '@renderer/components/ui/spinner'

/** While the account's computers are looked up and added, right after the sign-in. */
export function JoiningPage() {
  const { t } = useTranslation('web')
  return (
    <main className="flex min-h-dvh items-center justify-center bg-app px-5 py-10 text-primary">
      <div className="flex w-full max-w-sm flex-col items-start gap-4">
        <BrandIcon size={48} />
        <h1 className="text-xl font-semibold">{t('hosted.joining.title')}</h1>
        <p className="flex items-center gap-2 text-sm text-secondary" aria-live="polite">
          <Spinner />
          {t('hosted.joining.body')}
        </p>
      </div>
    </main>
  )
}
