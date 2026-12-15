import { MK_HIDDEN_SCROLL_CLASS } from '@/constants';
import type {
  CategoryTranslationRegistry,
  FeatureGroupTranslation,
  GroupBuilder,
} from '@/core';
import { doc, injectStyle, win } from '@/utils';

import type { GlobalGroupI18nType } from '.';
import { skipHookFunc } from '@better-tronclass/hook';

export const createGlobalMiscPlugins = <
  TI18n extends CategoryTranslationRegistry = CategoryTranslationRegistry,
>(
  tab: GroupBuilder<
    FeatureGroupTranslation<GlobalGroupI18nType['misc']>,
    TI18n
  >,
) => {
  tab.append({
    id: 'hidden-footer',
    onEnable() {
      const style = injectStyle(`$css
        [data-category=tronclass-footer] {
          display: none !important;
        }
      `);
      return () => style.remove();
    },
  });
  tab.append({
    id: 'init-hide-scrollbar',
    onEnable() {
      const toggleHideScroll = (hide: boolean) => {
        doc.body?.classList.toggle(`${MK_HIDDEN_SCROLL_CLASS}-init`, hide);
      };
      const fixScrollStyleHandle = skipHookFunc(() => {
        if (doc.readyState !== 'complete') {
          toggleHideScroll(true);
          win.addEventListener(
            'load',
            skipHookFunc(() => toggleHideScroll(false)),
            { once: true },
          );
        }
      });

      fixScrollStyleHandle();
      doc.addEventListener('DOMContentLoaded', fixScrollStyleHandle);
      return () => {
        toggleHideScroll(false);
        doc.removeEventListener('DOMContentLoaded', fixScrollStyleHandle);
      };
    },
  });
  tab.append({
    id: 'fix-tooltip-remain',
    onEnable() {
      // 修復 tooltip 殘留: 觸發元素被 display:none / ng-if 移除時不會觸發 mouseleave 導致 tooltip 殘留
      const TRIGGER_SELECTOR = '[tipsy], [original-title], .tipsy';

      const tips = doc.getElementsByClassName('tipsy');

      const mouseoverHandler = skipHookFunc((e: MouseEvent) => {
        if (tips.length === 0) return;

        const target = e.target as Element | null;
        if (
          typeof target?.closest === 'function' &&
          target.closest(TRIGGER_SELECTOR)
        ) {
          return;
        }

        for (const el of Array.from(tips)) {
          if (el.parentElement === doc.body) el.remove();
        }
      });

      mouseoverHandler(new MouseEvent('mouseover', { bubbles: true }));

      const options: AddEventListenerOptions = { capture: true, passive: true };
      doc.addEventListener('mouseover', mouseoverHandler, options);
      return () => {
        doc.removeEventListener('mouseover', mouseoverHandler, options);
      };
    },
  });
};
