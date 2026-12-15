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
      this: T,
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

    let propHooks = propMap.get(propName);
    if (!propHooks) {
      propHooks = { list: [], active: [] };
      propMap.set(propName, propHooks);
    }

    const isFirstHook = propHooks.list.length === 0;
    const originalFn = (
      isFirstHook ? targetObj[propName] : propHooks.list[0].original
    ) as F;

    const state: HookState<T, F> = {
      target: targetObj,
      prop: propName,
      original: originalFn,
      interceptor: interceptor as AnyFn,
      active: true,
    };

    propHooks.list.push(state);
    // Freshly registered and starts out active, so appending preserves the
    // registration order `active` promises relative to the existing hooks.
    propHooks.active.push(state);
    this.#hooks.add(state);

    if (isFirstHook) {
      const reflectApply = bound.Reflect.apply;
      const reflectConstruct = bound.Reflect.construct;
      const proxy = new original.Proxy(originalFn, {
        apply(_target, thisArg, args) {
          const activeHooks = propHooks!.active;
          if (activeHooks.length === 0) {
            return reflectApply(originalFn, thisArg, args);
          }

          let index = 0;
          const runner = function (
            this: unknown,
            ...currentArgs: unknown[]
          ): unknown {
            if (index >= activeHooks.length) {
              return reflectApply(originalFn, thisArg, currentArgs);
            }

            const currentHook = activeHooks[index++];
            return currentHook.interceptor.call(
              thisArg,
              runner,
              ...currentArgs,
            );
          };

          return runner(...args);
        },
        construct(_target, args, newTarget) {
          const activeHooks = propHooks!.active;
          if (activeHooks.length === 0) {
            return reflectConstruct(originalFn, args, newTarget) as object;
          }

          let index = 0;
          const runner = function (
            this: unknown,
            ...currentArgs: unknown[]
          ): object {
            if (index >= activeHooks.length) {
              return reflectConstruct(
                originalFn,
                currentArgs,
                newTarget,
              ) as object;
            }

            const currentHook = activeHooks[index++];
            return currentHook.interceptor.call(
              undefined,
              runner,
              ...currentArgs,
            ) as object;
          };

          return runner(...args);
        },
        get(target, key, receiver) {
          if (key === 'toString') {
            return () => {
              return bound.Reflect.apply(
                bound.Function.prototype.toString,
                originalFn,
                [],
              );
            };
          }

          return bound.Reflect.get(target, key, receiver);
        },
      });

      if (forceLock) {
        try {
          Object.defineProperty(targetObj, propName, {
            value: proxy,
            writable: false,
            configurable: false,
            enumerable: true,
          });
        } catch {
          try {
            targetObj[propName] = proxy;
          } catch {}
        }
      } else targetObj[propName] = proxy;
    }

    const setActive = (active: boolean) => {
      if (state.active === active) return;
      state.active = active;
      // Hooks are enabled/disabled far less often than the hooked function is
      // called, so re-filtering here (instead of on every call) is the cheap
      // side of the trade-off.
      propHooks!.active = propHooks!.list.filter((h) => h.active);
    };

    return {
      enable: () => setActive(true),
      disable: () => setActive(false),
      isActive: () => state.active,
      remove: () => {
        this.#hooks.delete(state);
        removeFromPropHooks(propHooks!, state);

        if (propHooks!.list.length === 0) {
          try {
            targetObj[propName] = originalFn;
          } catch {}
          propMap!.delete(propName);
        }
      },
    };
  }

  clear() {
    for (const state of this.#hooks) {
      this.removeState(state);
    }
    this.#hooks.clear();
  }

  private removeState(state: HookState<object, AnyFn>) {
    const propMap = this.#map.get(state.target);
    const propHooks = propMap?.get(state.prop);
    if (!propMap || !propHooks) return;

    removeFromPropHooks(propHooks, state);
    if (propHooks.list.length === 0) {
      try {
        state.target[state.prop as keyof object] = state.original as never;
      } catch {}
      propMap.delete(state.prop);
    }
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
}

/** All hooks registered for one target/prop, plus the active subset kept in sync on every change so the hot `apply` trap never has to filter. */
interface PropHooks<F extends AnyFn = AnyFn> {
  list: HookState<object, F>[];
  active: HookState<object, F>[];
}

export interface FunctionHookManagerOptions {
  forceLock?: boolean;
}
