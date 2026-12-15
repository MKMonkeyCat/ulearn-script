import type { WinType } from './env';
import { win } from './env';

const targets = [
  'Object',
  'Function',
  'Symbol',
  'Reflect',
  'performance',
  'setTimeout',
  'Proxy',
] as const;

type TargetName = (typeof targets)[number];
type TargetMap = { [K in TargetName]: WinType[K] };

/**
 * `original` holds the untouched references captured at module init, before
 * anything (ours or the page's) can have tampered with them - reach for it
 * only where a *reference* to the real thing is needed (e.g. `new
 * original.Proxy(...)`), since `.call`/`.apply`/`.bind` on an `original.*`
 * function would route through whatever `Function.prototype.call` etc. are
 * *right now*, which could itself be hostile.
 *
 * `bound` holds the same references pre-bound to their own `this`, so every
 * method call on them (`bound.Reflect.apply(...)`, `bound.Object.
 * defineProperty(...)`) is immune to that - this is what nearly everything
 * in this file and its siblings should use. Never fall back to the bare
 * global (`Object.defineProperty` instead of `bound.Object.defineProperty`)
 * for anything that runs after this module has initialized; the bare
 * global can have been monkey-patched by the very page this hook is trying
 * to stay invisible to.
 */
export const original = {} as TargetMap;
export const bound = {} as TargetMap;

const BINDABLE_TYPES = new Set(['object', 'function']);

for (const target of targets) {
  const source = win[target];
  (original as Record<TargetName, unknown>)[target] = source;
  if (source !== null && BINDABLE_TYPES.has(typeof source)) {
    const objBound = Object.create(Object.getPrototypeOf(source));
    for (const key of Reflect.ownKeys(source)) {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (!descriptor) continue;

      const cloned = { ...descriptor };
      if ('value' in cloned && typeof cloned.value === 'function') {
        cloned.value = cloned.value.bind(source);
      }

      Object.defineProperty(objBound, key, cloned);
    }

    bound[target] = objBound;
  } else (bound as Record<TargetName, unknown>)[target] = source;
}

type SetHiddenPropertyFn = <T extends object, K extends PropertyKey, V>(
  obj: T,
  prop: K,
  value: V,
) => asserts obj is T & Record<K, V>;
export const setHiddenProperty: SetHiddenPropertyFn = (obj, prop, value) => {
  bound.Object.defineProperty(obj, prop, {
    value,
    writable: true,
    configurable: false,
    enumerable: false,
  });
};

type AnyFn = (...args: any[]) => unknown;

type MethodKeys<T> = {
  [K in keyof T]: T[K] extends AnyFn ? K : never;
}[keyof T];

export class FunctionHookManager {
  #hooks = new Set<HookState<object, AnyFn>>();
  #map = new WeakMap<object, Map<PropertyKey, PropHooks<AnyFn>>>();

  register<
    T extends object,
    K extends MethodKeys<T>,
    F extends Extract<T[K], AnyFn>,
  >(
    targetObj: T,
    propName: K,

    interceptor: (
      this: T | undefined,
      originalFn: F,
      ...args: Parameters<F>
    ) => ReturnType<F>,
    options: FunctionHookManagerOptions = {},
  ): HookController {
    const { forceLock = false } = options;

    let propMap = this.#map.get(targetObj);
    if (!propMap) {
      propMap = new Map();
      this.#map.set(targetObj, propMap);
    }

    const isFreshEntry = !propMap.has(propName);
    let propHooks = propMap.get(propName) as PropHooks<F> | undefined;
    if (!propHooks) {
      propHooks = {
        list: [],
        active: [],
        originalFn: null,
        originalDescriptor: null,
        installedProxy: null,
        locked: false,
      };
      propMap.set(propName, propHooks);
    }

    const needsInstall = propHooks.installedProxy === null;

    if (needsInstall) {
      const freshOriginalFn = targetObj[propName] as F;
      if (typeof freshOriginalFn !== 'function') {
        if (isFreshEntry) propMap.delete(propName);
        throw new TypeError(
          `[feature-plugin.hook] cannot hook "${String(propName)}" - it is not currently a function (got ${typeof freshOriginalFn}).`,
        );
      }

      const originalDescriptor =
        bound.Object.getOwnPropertyDescriptor(targetObj, propName) ?? null;

      const reflectApply = bound.Reflect.apply;
      const reflectConstruct = bound.Reflect.construct;
      const proxy = new original.Proxy(freshOriginalFn, {
        apply(_target, thisArg, args) {
          const activeHooks = propHooks!.active;
          if (activeHooks.length === 0) {
            return reflectApply(freshOriginalFn, thisArg, args);
          }

          const dispatch = (
            position: number,
            currentArgs: unknown[],
          ): unknown => {
            if (position >= activeHooks.length) {
              return reflectApply(freshOriginalFn, thisArg, currentArgs);
            }

            const currentHook = activeHooks[position];
            const next = (...forwardedArgs: unknown[]): unknown =>
              dispatch(
                position + 1,
                forwardedArgs.length > 0 ? forwardedArgs : currentArgs,
              );

            return currentHook.interceptor.call(thisArg, next, ...currentArgs);
          };

          return dispatch(0, args);
        },
        construct(_target, args, newTarget) {
          const activeHooks = propHooks!.active;
          if (activeHooks.length === 0) {
            return reflectConstruct(freshOriginalFn, args, newTarget) as object;
          }

          const dispatch = (
            position: number,
            currentArgs: unknown[],
          ): object => {
            if (position >= activeHooks.length) {
              return reflectConstruct(
                freshOriginalFn,
                currentArgs,
                newTarget,
              ) as object;
            }

            const currentHook = activeHooks[position];
            const next = (...forwardedArgs: unknown[]): object =>
              dispatch(
                position + 1,
                forwardedArgs.length > 0 ? forwardedArgs : currentArgs,
              );

            const result = currentHook.interceptor.call(
              undefined,
              next,
              ...currentArgs,
            );

            const isConstructable =
              result !== null &&
              (typeof result === 'object' || typeof result === 'function');
            if (!isConstructable) {
              console.error(
                `[feature-plugin.hook] constructor interceptor for "${String(propName)}" returned a non-object (${typeof result}) - falling back to the real constructor.`,
              );
              return reflectConstruct(
                freshOriginalFn,
                currentArgs,
                newTarget,
              ) as object;
            }

            return result;
          };

          return dispatch(0, args);
        },
        get(target, key, receiver) {
          if (key === 'toString') {
            return () => {
              return bound.Reflect.apply(
                bound.Function.prototype.toString,
                freshOriginalFn,
                [],
              );
            };
          }

          return bound.Reflect.get(target, key, receiver);
        },
      });

      // If the original was an accessor (getter/setter), a plain `=`
      // assignment would invoke the *original* setter with our proxy -
      // whatever that setter does with it is opaque to us and can't be
      // undone by later restoring the descriptor (the get/set functions
      // would be unchanged, but their backing state wouldn't be). Replace
      // the accessor outright instead, so install never touches it.
      const installPlainly = () => {
        if (originalDescriptor?.get || originalDescriptor?.set) {
          // A non-configurable accessor can never actually be replaced
          // this way (converting accessor<->data while non-configurable
          // is rejected outright, regardless of what's requested here) -
          // this then throws, same as any other install failure.
          bound.Object.defineProperty(targetObj, propName, {
            value: proxy,
            writable: true,
            configurable: originalDescriptor.configurable,
            enumerable: originalDescriptor.enumerable,
          });
        } else {
          targetObj[propName] = proxy;
        }
      };

      try {
        if (forceLock) {
          try {
            bound.Object.defineProperty(targetObj, propName, {
              value: proxy,
              writable: false,
              configurable: false,
              enumerable: true,
            });
            propHooks.locked = true;
          } catch {
            // Couldn't truly lock it (e.g. the property was already
            // non-configurable for some other reason) - fall back to a
            // plain, removable install rather than failing outright.
            // `locked` stays false, so `remove()` later tries to restore
            // it normally instead of assuming it's permanently stuck.
            installPlainly();
          }
        } else {
          installPlainly();
        }
      } catch (error) {
        if (isFreshEntry) propMap.delete(propName);
        throw error;
      }

      propHooks.originalFn = freshOriginalFn;
      propHooks.originalDescriptor = originalDescriptor;
      propHooks.installedProxy = proxy as unknown as AnyFn;
    }

    const originalFn = propHooks.originalFn as F;

    const state: HookState<T, F> = {
      target: targetObj,
      prop: propName,
      original: originalFn,
      interceptor: interceptor as AnyFn,
      active: true,
      removed: false,
    };

    propHooks.list.push(state);

    propHooks.active = [...propHooks.active, state];
    this.#hooks.add(state);

    const setActive = (active: boolean) => {
      if (state.removed || state.active === active) return;
      state.active = active;

      propHooks!.active = propHooks!.list.filter((h) => h.active);
    };

    return {
      enable: () => setActive(true),
      disable: () => setActive(false),
      isActive: () => state.active,
      remove: () => this.#removeState(state),
    };
  }

  clear() {
    for (const state of [...this.#hooks]) {
      this.#removeState(state);
    }
  }

  #removeState(state: HookState<object, AnyFn>) {
    if (state.removed) return;
    state.removed = true;
    state.active = false;
    this.#hooks.delete(state);

    const propMap = this.#map.get(state.target);
    const propHooks = propMap?.get(state.prop);
    if (!propMap || !propHooks) return;

    removeFromPropHooks(propHooks, state);
    if (propHooks.list.length > 0) return;

    if (propHooks.locked) {
      return;
    }

    const currentValue = (state.target as Record<PropertyKey, unknown>)[
      state.prop
    ];
    if (currentValue === propHooks.installedProxy) {
      try {
        if (propHooks.originalDescriptor) {
          bound.Object.defineProperty(
            state.target,
            state.prop,
            propHooks.originalDescriptor,
          );
        } else {
          delete (state.target as Record<PropertyKey, unknown>)[state.prop];
        }
      } catch {}
    }

    propMap.delete(state.prop);
  }
}

const removeFromPropHooks = (
  propHooks: PropHooks<AnyFn>,
  state: HookState<object, AnyFn>,
) => {
  const idx = propHooks.list.indexOf(state);
  if (idx === -1) return;

  propHooks.list.splice(idx, 1);
  propHooks.active = propHooks.list.filter((h) => h.active);
};

export const hookManager = new FunctionHookManager();

export interface HookController {
  enable(): void;
  disable(): void;
  isActive(): boolean;
  remove(): void;
}

interface HookState<T extends object = object, F extends AnyFn = AnyFn> {
  target: T;
  prop: PropertyKey;
  original: F;
  interceptor: AnyFn;
  active: boolean;
  /** Set once by `remove()`/`clear()`; makes every further call on this
   * hook's controller (`enable`/`disable`/`remove`) a no-op. */
  removed: boolean;
}

/** All hooks registered for one target/prop, plus the active subset kept in sync on every change so the hot `apply` trap never has to filter. */
interface PropHooks<F extends AnyFn = AnyFn> {
  list: HookState<object, F>[];
  active: HookState<object, F>[];
  /** The function being wrapped, captured once when the proxy for this
   * target/prop was first installed. */
  originalFn: F | null;
  /** The property's descriptor right before that first install, so it can
   * be restored faithfully (accessor-ness, enumerability, ...) instead of
   * assuming it was always a plain writable data property. */
  originalDescriptor: PropertyDescriptor | null;
  /** The proxy currently wired to `target[prop]`, or `null` if nothing is
   * installed right now (fresh entry, or fully removed). */
  installedProxy: AnyFn | null;
  /** True once `forceLock` successfully made the property non-configurable
   * - `installedProxy` can then never actually be uninstalled again. */
  locked: boolean;
}

export interface FunctionHookManagerOptions {
  forceLock?: boolean;
}
