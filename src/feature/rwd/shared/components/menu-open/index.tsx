import { MK_HIDDEN_SCROLL_CLASS } from '@/constants';
import { body, doc, mount, win } from '@/utils/dom/element';

import { skipHookFunc } from '@better-tronclass/hook';
import { createRef } from 'preact';

type RwdDrawerOptions = {
  name: string;
  breakpoint?: number;
  mountTo?: HTMLElement;
  ariaLabel?: string;
  scrollLock?: boolean;
  backdrop?: boolean;
  panel?: HTMLElement;
  closeOnLinkSelector?: string;
};

export type RwdDrawerController = {
  open: () => void;
  close: () => void;
  toggle: () => void;
  isOpen: () => boolean;
  destroy: () => void;
};

export const createRwdDrawer = ({
  name,
  breakpoint = 768,
  mountTo = body,
  ariaLabel = '開啟選項',
  scrollLock = true,
  backdrop = true,
  panel,
  closeOnLinkSelector,
}: RwdDrawerOptions): RwdDrawerController => {
  const prefix = `mk-tc-rwd-${name}`;
  const openClass = `${prefix}-open`;
  const scrollLockClass = `${MK_HIDDEN_SCROLL_CLASS}-rwd-${name}`;
  const htmlClassList = doc.documentElement.classList;

  const btnRef = createRef<HTMLButtonElement>();
  const btnMount = mount(
    <button
      ref={btnRef}
      type="button"
      className={`${prefix}-toggle`}
      aria-label={ariaLabel}
      aria-expanded="false"
      onClick={() => toggle()}
    >
      <span></span>
      <span></span>
      <span></span>
    </button>,
    mountTo,
  );

  const backdropMount = backdrop
    ? mount(
        <div className={`${prefix}-backdrop`} onClick={() => close()}></div>,
        body,
      )
    : undefined;

  const setOpen = (open?: boolean) => {
    const opened = htmlClassList.toggle(openClass, open);
    if (scrollLock) htmlClassList.toggle(scrollLockClass, opened);
    btnRef.current?.setAttribute('aria-expanded', String(opened));
  };

  const open = () => setOpen(true);
  const close = () => setOpen(false);
  const toggle = () => setOpen();
  const isOpen = () => htmlClassList.contains(openClass);

  const keydownHandler = skipHookFunc((e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !isOpen()) return;
    close();
    btnRef.current?.focus();
  });

  const clickHandler = skipHookFunc((e: MouseEvent) => {
    if (!panel || !isOpen()) return;
    const target = e.target as Node;

    if (!panel.contains(target) && !btnRef.current?.contains(target)) {
      close();
      return;
    }

    if (
      closeOnLinkSelector &&
      target instanceof Element &&
      target.closest(closeOnLinkSelector)
    ) {
      close();
    }
  });

  const mql = win.matchMedia(`(min-width: ${breakpoint + 1}px)`);
  const mqlHandler = skipHookFunc((e: MediaQueryListEvent) => {
    if (e.matches) close();
  });

  doc.addEventListener('keydown', keydownHandler);
  if (panel) doc.addEventListener('click', clickHandler);
  mql.addEventListener('change', mqlHandler);

  let destroyed = false;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;

    doc.removeEventListener('keydown', keydownHandler);
    doc.removeEventListener('click', clickHandler);
    mql.removeEventListener('change', mqlHandler);

    close();
    btnMount.unmount();
    backdropMount?.unmount();
  };

  return { open, close, toggle, isOpen, destroy };
};
