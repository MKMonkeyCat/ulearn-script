import { FunctionHookManager } from '../src/function-hook';

import { describe, expect, test, vi } from 'vitest';

describe('FunctionHookManager', () => {
  test('calling next() more than once re-runs the downstream chain each time, not a shared index', () => {
    const manager = new FunctionHookManager();
    const target = { greet: (name: string) => `hi ${name}` };
    const calls: string[] = [];

    manager.register(target, 'greet', function (next, name) {
      calls.push('A-before');
      const first = next(name);
      const second = next(name);
      calls.push('A-after');
      return `${first}|${second}`;
    });
    manager.register(target, 'greet', function (next, name) {
      calls.push('B');
      return next(name);
    });

    const result = target.greet('world');

    // B must run once per next() call from A, not just the first time -
    // a shared `index` would let the second next() fall straight through
    // to the original instead of re-entering B.
    expect(calls).toEqual(['A-before', 'B', 'B', 'A-after']);
    expect(result).toBe('hi world|hi world');
  });

  test('a hook registered mid-call does not retroactively affect that in-flight call', () => {
    const manager = new FunctionHookManager();
    const target = { run: () => 'original' };
    const bCalls: number[] = [];
    let registeredB = false;

    manager.register(target, 'run', (next) => {
      if (!registeredB) {
        registeredB = true;
        manager.register(target, 'run', (nextB) => {
          bCalls.push(1);
          return nextB();
        });
      }
      return `first:${next()}`;
    });

    // The very call that registers B must not see it as part of its own
    // chain - only calls starting after this one should.
    expect(target.run()).toBe('first:original');
    expect(bCalls).toEqual([]);

    expect(target.run()).toBe('first:original');
    expect(bCalls).toEqual([1]);
  });

  test('hooking a property that is not currently a function throws a clear error', () => {
    const manager = new FunctionHookManager();
    const target = { run: 'not a function' } as unknown as {
      run: () => string;
    };

    expect(() => manager.register(target, 'run', (next) => next())).toThrow(
      /is not currently a function/,
    );

    // The failed attempt must not block a legitimate hook once the
    // property actually becomes a function.
    target.run = () => 'original';
    manager.register(target, 'run', (next) => `hooked:${next()}`);
    expect(target.run()).toBe('hooked:original');
  });

  test('a removed controller cannot affect a later registration on the same target/prop', () => {
    const manager = new FunctionHookManager();
    const target = { run: () => 'original' };

    const first = manager.register(target, 'run', (next) => `first:${next()}`);
    first.remove();
    expect(target.run()).toBe('original');

    manager.register(target, 'run', (next) => `second:${next()}`);
    expect(target.run()).toBe('second:original');

    // Stale double-remove (and enable/disable) on the first controller must
    // be a no-op - it must not tear down the second, unrelated hook.
    first.remove();
    first.enable();
    first.disable();
    expect(target.run()).toBe('second:original');
  });

  test('a force-locked hook keeps intercepting after every hook on it is removed and re-registered', () => {
    const manager = new FunctionHookManager();
    const target = { run: () => 'original' };

    const locked = manager.register(
      target,
      'run',
      (next) => `locked:${next()}`,
      {
        forceLock: true,
      },
    );
    expect(target.run()).toBe('locked:original');

    locked.remove();
    // The real property can never actually be restored once force-locked -
    // the manager must know this and reuse the still-installed proxy.
    expect(target.run()).toBe('original');

    manager.register(target, 'run', (next) => `reattached:${next()}`);
    expect(target.run()).toBe('reattached:original');
  });

  test('preserves the original property descriptor (non-enumerable) across install/remove', () => {
    const manager = new FunctionHookManager();
    const target = {} as { run: () => string };
    Object.defineProperty(target, 'run', {
      value: () => 'original',
      enumerable: false,
      writable: true,
      configurable: true,
    });

    expect(Object.keys(target)).not.toContain('run');

    const controller = manager.register(target, 'run', (next) => next());
    controller.remove();

    expect(Object.keys(target)).not.toContain('run');
    expect(target.run()).toBe('original');
  });

  test('rolls back bookkeeping when installation fails, so a retry can still succeed', () => {
    const manager = new FunctionHookManager();
    const real = { method: () => 'original' } satisfies {
      method: () => string;
    };

    // Non-`forceLock`, so the plain assignment itself has to be the thing
    // that fails - a `set` trap intercepts that directly (a `defineProperty`
    // trap would not: plain assignment on a target without its own `set`
    // trap defers straight to the target's default `[[Set]]`).
    let setAttempts = 0;
    const target = new Proxy(real, {
      set(t, prop, value) {
        setAttempts += 1;
        if (setAttempts === 1) {
          throw new Error('simulated install failure');
        }
        return Reflect.set(t, prop, value);
      },
    });

    expect(() =>
      manager.register(target, 'method', (next) => `hooked:${next()}`),
    ).toThrow('simulated install failure');

    // The failed attempt must not have left an orphaned entry that makes
    // this retry believe a proxy is already installed.
    expect(real.method()).toBe('original');

    manager.register(target, 'method', (next) => `hooked:${next()}`);

    expect(real.method()).toBe('hooked:original');
    expect(setAttempts).toBe(2);
  });

  test('forceLock falls back to a plain, removable install when the lock attempt fails', () => {
    const manager = new FunctionHookManager();
    const real = { method: () => 'original' } satisfies {
      method: () => string;
    };

    // Fail only the lock attempt itself (`writable: false`) - everything
    // after it (the fallback's plain install, and later `remove()`'s
    // restore) goes through the same trap too, but must succeed.
    let defineAttempts = 0;
    const target = new Proxy(real, {
      defineProperty(t, prop, descriptor) {
        defineAttempts += 1;
        if (defineAttempts === 1) {
          throw new Error('cannot lock this one');
        }
        return Reflect.defineProperty(t, prop, descriptor);
      },
    });

    const controller = manager.register(
      target,
      'method',
      (next) => `hooked:${next()}`,
      { forceLock: true },
    );

    expect(real.method()).toBe('hooked:original');

    // Since the lock never actually took effect, `remove()` must still be
    // able to restore the original - a truly-locked entry could not.
    controller.remove();
    expect(real.method()).toBe('original');
  });

  test('installing over an accessor property replaces it outright instead of invoking its setter', () => {
    const manager = new FunctionHookManager();
    const target = {} as { method: () => string };
    let stored: unknown = () => 'original';
    Object.defineProperty(target, 'method', {
      get: () => stored,
      set: (v) => {
        stored = v;
      },
      configurable: true,
      enumerable: true,
    });

    const controller = manager.register(
      target,
      'method',
      (next) => `hooked:${next()}`,
    );
    expect(target.method()).toBe('hooked:original');

    controller.remove();
    // If install had gone through the setter instead of replacing the
    // accessor, `stored` would still be the proxy and this would still
    // read "hooked:..." even after removal.
    expect(target.method()).toBe('original');
  });

  test('a constructor interceptor returning a non-object falls back to the real construction', () => {
    const manager = new FunctionHookManager();
    // A plain function (not an ES class) so it has both a call and a
    // construct signature, matching how `register()`'s types expect it.
    type TargetCtor = { (): { tag: string }; new (): { tag: string } };
    function Target(this: { tag: string }) {
      this.tag = 'real';
    }
    const holder = { Target: Target as unknown as TargetCtor };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // Misbehaving interceptor: forgets to return the constructed object.
      manager.register(holder, 'Target', () => undefined as never);

      const instance = new holder.Target();
      expect(instance.tag).toBe('real');
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
