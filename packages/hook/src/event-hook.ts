import { type HookController, hookManager } from './function-hook';
import { isFunction, isObject } from './guards';
import { isHookSkipped } from './skip';
import type {
  EventHookOptions,
  EventHookPreCallContext,
  EventHookPreHookContext,
} from './types';

/** All hooks registered for one event type, plus the enabled subset kept in sync on every change so dispatch never has to filter. */
interface EventHookBucket {
  all: Set<EventHookItem>;
  active: EventHookItem[];
}

const eventHookRegistry = new Map<string, EventHookBucket>();
const wrappedListenerMap = new WeakMap<
  EventTarget,
  Map<
    EventListenerOrEventListenerObject,
    Map<string, Map<boolean, EventListener>>
  >
>();

let eventHooksInstalled = false;
let addEventListenerHookController: { remove: () => void } | null = null;
let removeEventListenerHookController: { remove: () => void } | null = null;

const getListenerCallable = (
  listener: EventListenerOrEventListenerObject,
): ((ev: Event) => void) | null => {
  if (isFunction(listener)) return listener;

  if (isObject(listener)) {
    const candidate = listener.handleEvent;
    if (isFunction(candidate)) {
      return (ev: Event) => {
        candidate.call(listener, ev);
      };
    }
  }

  return null;
};

const shouldSkipListenerHook = (
  listener: EventListenerOrEventListenerObject,
): boolean => {
  if (isFunction(listener)) return isHookSkipped(listener);

  if (isObject(listener)) {
    const candidate = listener.handleEvent;
    if (isFunction(candidate)) {
      return isHookSkipped(candidate);
    }
  }

  return false;
};

const getCaptureFlag = (
  options: boolean | AddEventListenerOptions | undefined,
): boolean => {
  if (typeof options === 'boolean') return options;
  return options?.capture ?? false;
};

const getTargetListenerMap = (target: EventTarget) => {
  const perTarget = wrappedListenerMap.get(target) ?? new Map();
  wrappedListenerMap.set(target, perTarget);
  return perTarget;
};

/**
 * Drops a wrapped listener from the bookkeeping maps, cascading up through
 * the now-possibly-empty parent maps - without this, a target that outlives
 * its listeners (e.g. `document`/`window`) would hold every wrapped closure
 * (and whatever it closes over) alive forever, since a `Map`'s keys are
 * strong references.
 */
const forgetWrappedListener = (
  target: EventTarget,
  listener: EventListenerOrEventListenerObject,
  type: string,
  capture: boolean,
) => {
  const perTarget = wrappedListenerMap.get(target);
  const perListener = perTarget?.get(listener);
  const perType = perListener?.get(type);
  if (!perTarget || !perListener || !perType) return;

  perType.delete(capture);
  if (perType.size === 0) perListener.delete(type);
  if (perListener.size === 0) perTarget.delete(listener);
  if (perTarget.size === 0) wrappedListenerMap.delete(target);
};

const getActiveEventHooks = (type: string): EventHookItem[] =>
  eventHookRegistry.get(type)?.active ?? [];

export const initializeEventHooks = (): boolean => {
  if (eventHooksInstalled) return true;

  const maybeEventTarget = globalThis.EventTarget;
  if (!maybeEventTarget?.prototype) {
    return false;
  }

  addEventListenerHookController = hookManager.register(
    maybeEventTarget.prototype,
    'addEventListener',
    function (
      this: EventTarget | undefined,
      original,
      type,
      listener,
      options,
    ) {
      // Unqualified global calls like `addEventListener('pagehide', fn)`
      // (as opposed to `window.addEventListener(...)`) reach native/Proxy
      // functions with `this === undefined` — browsers still accept this
      // for Window's own methods, but we need a real target for our maps.
      const target = this ?? globalThis;

      if (!listener || shouldSkipListenerHook(listener)) {
        return original.call(target, type, listener, options);
      }

      if (!eventHookRegistry.has(type)) {
        return original.call(target, type, listener, options);
      }

      const activeHooks = getActiveEventHooks(type);
      const preHookContext: EventHookPreHookContext = {
        type,
        target,
        listener,
        options,
      };

      if (
        activeHooks.some(
          (hook) => hook.preHookCheck?.(preHookContext) === false,
        )
      ) {
        return original.call(target, type, listener, options);
      }

      const listenerCallable = getListenerCallable(listener);
      if (!listenerCallable) {
        return original.call(target, type, listener, options);
      }

      const capture = getCaptureFlag(options);
      const perTarget = getTargetListenerMap(target);
      const perListener = perTarget.get(listener) ?? new Map();
      const perType = perListener.get(type) ?? new Map();

      const existingWrapped = perType.get(capture);
      if (existingWrapped) {
        return original.call(target, type, existingWrapped, options);
      }

      // A `once` listener is auto-removed by the browser after it fires,
      // without ever going through our `removeEventListener` hook below -
      // clean up our own bookkeeping right after too, or it leaks forever.
      const once =
        typeof options === 'object' &&
        options !== null &&
        options.once === true;

      const wrapped: EventListener = (event) => {
        if (once) forgetWrappedListener(target, listener, type, capture);

        const currentHooks = getActiveEventHooks(type);
        if (currentHooks.length === 0) {
          listenerCallable.call(target, event);
          return;
        }

        const preCallContext: EventHookPreCallContext = {
          type,
          target,
          event,
          listener,
        };

        // A hook with no `preCallCheck` blocks every listener of this event
        // type unconditionally (used by hooks like copy/paste or fullscreen
        // that always want to suppress the event, not just conditionally).
        const shouldBlock = currentHooks.some(
          (hook) => (hook.preCallCheck?.(preCallContext) ?? true) === true,
        );

        if (!shouldBlock) {
          listenerCallable.call(target, event);
        }
      };

      perType.set(capture, wrapped);
      perListener.set(type, perType);
      perTarget.set(listener, perListener);

      return original.call(target, type, wrapped, options);
    },
  );

  removeEventListenerHookController = hookManager.register(
    maybeEventTarget.prototype,
    'removeEventListener',
    function (
      this: EventTarget | undefined,
      original,
      type,
      listener,
      options,
    ) {
      const target = this ?? globalThis;

      if (!listener) {
        return original.call(target, type, listener, options);
      }

      const capture = getCaptureFlag(options);
      const wrapped = wrappedListenerMap
        .get(target)
        ?.get(listener)
        ?.get(type)
        ?.get(capture);

      if (wrapped) forgetWrappedListener(target, listener, type, capture);

      return original.call(target, type, wrapped ?? listener, options);
    },
  );

  eventHooksInstalled = true;
  return true;
};

export const uninstallEventHooks = (): void => {
  if (!eventHooksInstalled) {
    return;
  }

  addEventListenerHookController?.remove();
  removeEventListenerHookController?.remove();

  addEventListenerHookController = null;
  removeEventListenerHookController = null;
  eventHooksInstalled = false;
};

export const registerEventHook = (
  type: string,
  options: EventHookOptions = {},
): HookController => {
  const item: EventHookItem = { ...options, enabled: true };

  let bucket = eventHookRegistry.get(type);
  if (!bucket) {
    bucket = { all: new Set(), active: [] };
    eventHookRegistry.set(type, bucket);
  }
  bucket.all.add(item);
  // Freshly registered and starts out enabled, so appending preserves the
  // registration order `active` promises relative to the existing hooks.
  bucket.active.push(item);

  const setEnabled = (enabled: boolean) => {
    if (item.enabled === enabled) return;
    item.enabled = enabled;
    // Hooks are enabled/disabled far less often than events of this type
    // fire, so re-filtering here (instead of on every dispatch) is the
    // cheap side of the trade-off.
    bucket!.active = [...bucket!.all].filter((h) => h.enabled);
  };

  return {
    enable: () => setEnabled(true),
    disable: () => setEnabled(false),
    isActive: () => item.enabled,
    remove: () => {
      bucket!.all.delete(item);
      bucket!.active = bucket!.active.filter((h) => h !== item);

      if (bucket!.all.size === 0) eventHookRegistry.delete(type);
    },
  };
};

export const createEventHookGroup = (
  events: readonly EventKeys[],
  options: EventHookOptions = {},
): HookController => {
  const controllers = events.map((eventType) =>
    registerEventHook(eventType, options),
  );

  return {
    enable: () => {
      controllers.forEach((controller) => controller.enable());
    },
    disable: () => {
      controllers.forEach((controller) => controller.disable());
    },
    isActive: () => controllers.some((controller) => controller.isActive()),
    remove: () => {
      controllers.forEach((controller) => controller.remove());
    },
  };
};

export const createKeyboardShortcutHook = (
  shouldBlock: (event: KeyboardEvent, meta: ShortcutMeta) => boolean,
) =>
  createEventHookGroup(['keydown', 'keyup', 'keypress'], {
    preCallCheck({ event }) {
      if (!(event instanceof KeyboardEvent)) return false;

      return shouldBlock(event, {
        isMod: event.ctrlKey || event.metaKey,
        key: event.key.toLowerCase(),
      });
    },
  });

interface EventHookItem<
  TEvent extends Event = Event,
  TType extends EventKeys = EventKeys,
  TTarget extends EventTarget = EventTarget,
> extends EventHookOptions<TEvent, TType, TTarget> {
  enabled: boolean;
}

export interface ShortcutMeta {
  isMod: boolean;
  key: string;
}

export type EventKeys =
  | keyof DocumentEventMap
  | keyof WindowEventMap
  | keyof HTMLElementEventMap
  | (string & {});
