import type { Metadata } from 'next'
import { sheet } from '@/components/ui/margin-sheet'
import { BRAND_NAME } from '@/config/brand'
import { AUTHOR, CONTACT_EMAIL, DEFAULT_DESCRIPTION, GITHUB_URL, SITE_HOST, SITE_URL } from '@/config/site'
import { StartButton } from '@/features/marketing/auth-actions'
import { FAQ_ITEMS, FEATURES, LANDING, LINKS } from '@/features/marketing/content'
import { Questions, UpToTheExam, WriteWhatYouRemember, YourFiles } from '@/features/marketing/landing-sections'
import { SectionArrival } from '@/features/marketing/section-link'
import { TryIt } from '@/features/marketing/try-it'

export const metadata: Metadata = {
  // "Margins" alone is a common word, so the home title also says what the product does.
  title: { absolute: `${BRAND_NAME}: turn your notes and past exams into questions` },
  alternates: { canonical: '/' },
}

const ids = {
  website: `${SITE_URL}/#website`,
  organization: `${SITE_URL}/#organization`,
  app: `${SITE_URL}/#app`,
  author: `${AUTHOR.url}#person`,
}

/** One graph so search engines and AI answers can tie the product, its code and its author together. */
const jsonLd = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebSite',
      '@id': ids.website,
      url: SITE_URL,
      name: BRAND_NAME,
      alternateName: SITE_HOST,
      description: DEFAULT_DESCRIPTION,
      inLanguage: 'en',
      publisher: { '@id': ids.organization },
    },
    {
      '@type': 'Organization',
      '@id': ids.organization,
      name: BRAND_NAME,
      url: SITE_URL,
      logo: { '@type': 'ImageObject', url: `${SITE_URL}/icon-512.png`, width: 512, height: 512 },
      email: CONTACT_EMAIL,
      founder: { '@id': ids.author },
      sameAs: [GITHUB_URL],
    },
    {
      '@type': 'Person',
      '@id': ids.author,
      name: AUTHOR.name,
      url: AUTHOR.url,
      sameAs: AUTHOR.sameAs,
    },
    {
      '@type': 'SoftwareApplication',
      '@id': ids.app,
      name: BRAND_NAME,
      url: SITE_URL,
      description: DEFAULT_DESCRIPTION,
      applicationCategory: 'EducationalApplication',
      operatingSystem: 'Web',
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: 0, priceCurrency: 'USD' },
      featureList: FEATURES,
      screenshot: `${SITE_URL}/screens/today-light-1920.webp`,
      author: { '@id': ids.author },
      publisher: { '@id': ids.organization },
    },
    {
      '@type': 'SoftwareSourceCode',
      name: BRAND_NAME,
      codeRepository: GITHUB_URL,
      license: LINKS.license,
      programmingLanguage: ['TypeScript', 'Python'],
      author: { '@id': ids.author },
      targetProduct: { '@id': ids.app },
    },
    {
      '@type': 'FAQPage',
      '@id': `${SITE_URL}/#faq`,
      mainEntity: FAQ_ITEMS.map((item) => ({
        '@type': 'Question',
        name: item.question,
        acceptedAnswer: { '@type': 'Answer', text: item.answer.join(' ') },
      })),
    },
  ],
}

/** The landing page: static. The question at the top and the signed-in state are small client islands. */
export default function LandingPage() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <SectionArrival />
      <div className="px-4 md:px-8">
        <div className={`${sheet.landing.root} pb-16 lg:pb-[88px]`}>
          <TryIt
            intro={
              <>
                <h1 className="max-w-[11ch] text-hero text-fg">{LANDING.heading}</h1>
                <p className="mt-3 max-w-[54ch] text-pretty text-[16px] leading-[25px] text-fg-2 sm:mt-[22px] sm:text-[18px] sm:leading-[29px]">
                  {LANDING.lede}
                </p>
              </>
            }
            start={<StartButton note="Free. You need a Google account." />}
          />
          <WriteWhatYouRemember />
          <UpToTheExam />
          <YourFiles />
          <Questions />
        </div>
      </div>
    </>
  )
}
