import React, { useState } from 'react';
import { X } from 'lucide-react';
import { useLang } from '@/contexts/LanguageContext';
import { useCmsSection } from '@/hooks/useCmsSection';
import { useSiteSettings } from '@/hooks/useSiteSettings';
import { useDiscounts } from '@/contexts/DiscountContext';

export default function AnnouncementBar() {
  const { lang } = useLang();
  const settings = useSiteSettings();
  const [dismissed, setDismissed] = useState(false);
  const { getCampaignForPlacement } = useDiscounts() || {};
  // A live sale campaign aimed at the bar takes it over for its dates, then the
  // normal CMS message comes back on its own when the campaign ends.
  const campaign = getCampaignForPlacement?.('announcement_bar') || null;
  const { section: primarySection, isLoading: loadingPrimary } = useCmsSection('announcement_bar');
  const { section: legacySection, isLoading: loadingLegacy } = useCmsSection('announcement');
  const isLoading = loadingPrimary || loadingLegacy;
  const sectionCandidates = [primarySection, legacySection].filter(Boolean);
  const section = sectionCandidates.find((s) => s.is_active !== false && (s.title || s.title_ar)) || sectionCandidates[0] || null;

  // CLS: while the CMS fetch is in flight, reserve the exact bar height (text-xs
  // + py-2 = 32px) so the bar appearing below the header doesn't shove the hero
  // and the rest of the page down after first paint. The placeholder is
  // invisible to assistive tech and matches the default bar color.
  if (campaign && !dismissed && (campaign.hero_headline || campaign.hero_headline_ar)) {
    const ctext = lang === 'ar' ? (campaign.hero_headline_ar || campaign.hero_headline) : (campaign.hero_headline || campaign.hero_headline_ar);
    return (
      <div className="bg-accent text-accent-foreground text-center text-xs font-semibold py-2 px-10 font-body relative">
        {campaign.banner_link
          ? <a href={campaign.banner_link} className="underline underline-offset-2 hover:opacity-80">{ctext}</a>
          : <span>{ctext}</span>}
        <button onClick={() => setDismissed(true)} aria-label={lang === 'ar' ? 'إغلاق الإعلان' : 'Dismiss announcement'} className="absolute right-3 top-1/2 -translate-y-1/2 opacity-70 hover:opacity-100 transition-opacity">
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  if (isLoading && !dismissed) {
    return <div aria-hidden="true" className="bg-primary text-center text-xs py-2 px-10 font-body select-none">&nbsp;</div>;
  }

  if (dismissed || !section?.is_active || (!section.title && !section.title_ar)) return null;
  const text = lang === 'ar'
    ? (section.title_ar || section.title)
    : (section.title || section.title_ar);
  const threshold = Number(settings.freeShippingThreshold || 80).toFixed(0);
  const withThreshold = String(text || '')
    .replace(/\{threshold\}/gi, threshold)
    .replace(/\$Y/gi, `$${threshold}`);
  // section.body stores the chosen color class
  const colorClass = section.body || 'bg-primary text-primary-foreground';

  const textEl = section.link_url
    ? <a href={section.link_url} className="underline underline-offset-2 hover:opacity-80">{withThreshold}</a>
    : <span>{withThreshold}</span>;

  return (
    <div className={`${colorClass} text-center text-xs py-2 px-10 font-body relative`}>
      {textEl}
      <button onClick={() => setDismissed(true)} aria-label={lang === 'ar' ? 'إغلاق الإعلان' : 'Dismiss announcement'} className="absolute right-3 top-1/2 -translate-y-1/2 opacity-70 hover:opacity-100 transition-opacity">
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}