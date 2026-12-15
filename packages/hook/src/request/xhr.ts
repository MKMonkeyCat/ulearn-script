import {
  httpRequestHookManager,
  type HTTPRequestInfo,
  normalizeHttpMethod,
  resolveRequestUrl,
} from './http-shared';
import { win } from '../env';
import { bound, hookManager, setHiddenProperty } from '../function-hook';
import { isFunction } from '../guards';

export const REQUEST_CONTEXT_SYMBOL = Symbol('XHR_REQUEST_CONTEXT');

const parseResponseHeaders = (xhr: XMLHttpRequest): Record<string, string> => {
  return xhr
    .getAllResponseHeaders()
    .split('\r\n')
    .reduce(
      (acc, line) => {
        const [key, ...value] = line.split(': ');
        if (key) acc[key.toLowerCase()] = value.join(': ');
        return acc;
      },
      {} as Record<string, string>,
    );
};

const defineXHRProperty = <
  T extends XMLHttpRequest,
  K extends keyof XMLHttpRequest,
>(
  xhr: T,
  key: K,
  value: T[K],
) =>
  bound.Object.defineProperty(xhr, key, {
    value,
    configurable: true,
  });

const headersLookupFrom = (response: Response): Record<string, string> => {
  const result: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
};

/**
 * Fakes a complete XHR lifecycle for a `mockResponse` hook result - the real
 * `.send()` never ran, so there's no native completion to piggyback on;
 * this synthesizes everything a caller might read (`status`,
 * `responseText`/`response`, `getResponseHeader(s)`) and fires the events a
 * real request would (`readystatechange`, `load`, `loadend`).
 */
const deliverMockedResponse = async (
  xhr: XMLHttpRequest,
  response: Response,
): Promise<void> => {
  const headers = headersLookupFrom(response);
  const allHeaders = Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\r\n');

  const bodyText = await response.text();
  const responseType = xhr.responseType;

  defineXHRProperty(xhr, 'status', response.status);
  defineXHRProperty(xhr, 'statusText', response.statusText);
  defineXHRProperty(xhr, 'readyState', 4);

  if (responseType === 'json') {
    let parsed: unknown = null;
    try {
      parsed = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      parsed = null;
    }
    defineXHRProperty(xhr, 'response', parsed);
    defineXHRProperty(xhr, 'responseText', bodyText);
  } else {
    defineXHRProperty(xhr, 'response', bodyText);
    defineXHRProperty(xhr, 'responseText', bodyText);
  }

  bound.Object.defineProperty(xhr, 'getResponseHeader', {
    value: (name: string) => headers[name.toLowerCase()] ?? null,
    configurable: true,
  });
  bound.Object.defineProperty(xhr, 'getAllResponseHeaders', {
    value: () => allHeaders,
    configurable: true,
  });

  xhr.dispatchEvent(new Event('readystatechange'));
  xhr.dispatchEvent(new Event('load'));
  xhr.dispatchEvent(new Event('loadend'));
};

const DEFERRED_EVENT_TYPES = new Set(['readystatechange', 'load', 'loadend']);
const DEFERRED_PROPS = ['onreadystatechange', 'onload', 'onloadend'] as const;
type DeferredProp = (typeof DEFERRED_PROPS)[number];

interface QueuedListener {
  type: string;
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
}

interface DeferredCompletion {
  /** Wires up the callback to run once `readyState` reaches DONE(4), before anything is released. */
  setOnReadyStateFour(handler: () => void): void;
  /** Nothing ended up needing interception (no hooks, or no request context) - re-attach everything queued so far to the real target and stop shadowing, so events flow natively from here on. */
  passthrough(): void;
  /** The (possibly rewritten) response is ready on the xhr's own properties - fire the held-back `readystatechange`/`load`/`loadend` in order, then stop shadowing. `fireLoad` is false for a network-level failure (status 0), matching native XHR semantics where `load` never fires on error/abort/timeout. */
  release(fireLoad: boolean): void;
}

/**
 * `onResponse` hooks rewrite the response asynchronously, but the browser
 * fires `readystatechange`(DONE)/`load`/`loadend` synchronously the moment
 * the real request completes - any caller reading `status`/`response` from
 * those (via `addEventListener` *or* `onload`/`onreadystatechange`) would
 * otherwise see the original, unrewritten response. This shadows both
 * delivery mechanisms on the one instance and holds the completion trio
 * back until the rewrite (if any) has actually landed. Earlier
 * `readystatechange` transitions (1-3) pass straight through live, since
 * nothing about them depends on body content.
 *
 * Installed from the `open` hook, so it only shadows listeners/`onX`
 * assignments made from that point on - a listener attached before
 * `open()` is called (uncommon, but legal) attaches directly to the real
 * target and is not covered by this deferral.
 */
const installDeferredCompletion = (xhr: XMLHttpRequest): DeferredCompletion => {
  const proto = bound.Object.getPrototypeOf(xhr) as XMLHttpRequest;
  const protoAddEventListener = proto.addEventListener;
  const protoRemoveEventListener = proto.removeEventListener;

  const queued: QueuedListener[] = [];
  const propHandlers = new Map<DeferredProp, EventListener | null>();
  let onReadyStateFour: (() => void) | null = null;
  let active = true;

  const fire = (type: string) => {
    const event = new Event(type);
    const handler = propHandlers.get(`on${type}` as DeferredProp);
    handler?.call(xhr, event);

    for (const entry of queued) {
      if (entry.type !== type) continue;
      if (isFunction(entry.listener)) entry.listener.call(xhr, event);
      else entry.listener.handleEvent(event);
    }
  };

  const internalReadyStateListener = () => {
    if (xhr.readyState !== 4) {
      fire('readystatechange');
      return;
    }
    onReadyStateFour?.();
  };
  bound.Reflect.apply(protoAddEventListener, xhr, [
    'readystatechange',
    internalReadyStateListener,
  ]);

  bound.Object.defineProperty(xhr, 'addEventListener', {
    configurable: true,
    value: (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (!active || !listener || !DEFERRED_EVENT_TYPES.has(type)) {
        return bound.Reflect.apply(protoAddEventListener, xhr, [
          type,
          listener,
          options,
        ]);
      }

      const capture =
        typeof options === 'boolean' ? options : (options?.capture ?? false);
      const alreadyQueued = queued.some(
        (q) =>
          q.type === type && q.listener === listener && q.capture === capture,
      );
      if (!alreadyQueued) queued.push({ type, listener, capture });
    },
  });

  bound.Object.defineProperty(xhr, 'removeEventListener', {
    configurable: true,
    value: (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => {
      if (!active || !listener || !DEFERRED_EVENT_TYPES.has(type)) {
        return bound.Reflect.apply(protoRemoveEventListener, xhr, [
          type,
          listener,
          options,
        ]);
      }

      const capture =
        typeof options === 'boolean' ? options : (options?.capture ?? false);
      const idx = queued.findIndex(
        (q) =>
          q.type === type && q.listener === listener && q.capture === capture,
      );
      if (idx !== -1) queued.splice(idx, 1);
    },
  });

  for (const prop of DEFERRED_PROPS) {
    propHandlers.set(prop, null);
    bound.Object.defineProperty(xhr, prop, {
      configurable: true,
      get: () => propHandlers.get(prop) ?? null,
      set: (handler: EventListener | null) => propHandlers.set(prop, handler),
    });
  }

  const restoreNativeWiring = () => {
    active = false;
    bound.Reflect.apply(protoRemoveEventListener, xhr, [
      'readystatechange',
      internalReadyStateListener,
    ]);

    for (const prop of DEFERRED_PROPS) {
      bound.Object.defineProperty(xhr, prop, {
        configurable: true,
        writable: true,
        enumerable: true,
        value: propHandlers.get(prop) ?? null,
      });
    }
    bound.Object.defineProperty(xhr, 'addEventListener', {
      configurable: true,
      writable: true,
      value: protoAddEventListener,
    });
    bound.Object.defineProperty(xhr, 'removeEventListener', {
      configurable: true,
      writable: true,
      value: protoRemoveEventListener,
    });
  };

  return {
    setOnReadyStateFour: (handler) => {
      onReadyStateFour = handler;
    },
    passthrough: () => {
      const toReattach = [...queued];
      restoreNativeWiring();
      for (const { type, listener, capture } of toReattach) {
        bound.Reflect.apply(protoAddEventListener, xhr, [
          type,
          listener,
          { capture },
        ]);
      }
    },
    release: (fireLoad) => {
      fire('readystatechange');
      if (fireLoad) fire('load');
      fire('loadend');
      restoreNativeWiring();
    },
  };
};

export const initializeXHRHook = () => {
  const XHR = win.XMLHttpRequest;

  if (!XHR || !XHR.prototype) return;

  const deferredControllers = new WeakMap<XMLHttpRequest, DeferredCompletion>();

  hookManager.register(XHR.prototype, 'open', function (original, ...args) {
    // `open` is always called as `xhr.open(...)` in practice, but the type
    // can't promise that - an unbound/detached call has no instance to
    // track context on, so just pass it through.
    if (!this) return bound.Reflect.apply(original, this, args);

    // A re-opened instance (XHR allows reusing one for another request)
    // might still have a previous controller shadowing it - release that
    // one as a passthrough before installing a fresh one.
    deferredControllers.get(this)?.passthrough();
    deferredControllers.set(this, installDeferredCompletion(this));

    if (args.length < 2) {
      return bound.Reflect.apply(original, this, args);
    }

    // args: method, url, async?, username?, password?
    const [method, url] = args;

    const requestContext = {
      method: normalizeHttpMethod(method),
      url: resolveRequestUrl(url),
      headers: {}, // wait for `setRequestHeader` to populate
    } satisfies HTTPRequestInfo;

    setHiddenProperty(this, REQUEST_CONTEXT_SYMBOL, requestContext);

    return bound.Reflect.apply(original, this, args);
  });

  hookManager.register(
    XHR.prototype,
    'setRequestHeader',
    function (original, ...args) {
      if (!this) return bound.Reflect.apply(original, this, args);

      const context = (this as WithRequestContext<typeof this>)[
        REQUEST_CONTEXT_SYMBOL
      ];

      if (context) {
        const [name, value] = args;

        context.headers[name.toLowerCase()] = value;
      }

      return bound.Reflect.apply(original, this, args);
    },
  );

  hookManager.register(XHR.prototype, 'send', async function (original, body) {
    if (!this) return bound.Reflect.apply(original, this, [body]);

    const context = (this as WithRequestContext<typeof this>)[
      REQUEST_CONTEXT_SYMBOL
    ] as HTTPRequestInfo;
    const deferred = deferredControllers.get(this);

    if (!context || !httpRequestHookManager.hasHooks) {
      deferred?.passthrough();
      return bound.Reflect.apply(original, this, [body]);
    }

    // 處理請求攔截器
    const {
      request,
      body: finalBody,
      mockResponse,
    } = await httpRequestHookManager.handleRequest(context, body);

    if (mockResponse) {
      deferred?.passthrough();
      const finalResponse = await httpRequestHookManager.handleResponse(
        request,
        mockResponse,
      );
      // Real `.send()` never happens, so there's no network latency to wait
      // on - still defer a tick so handlers assigned right after calling
      // `.send()` (a common, if technically backwards, pattern) are in
      // place before we "complete".
      win.setTimeout(() => {
        void deliverMockedResponse(this, finalResponse);
      }, 0);
      return;
    }

    // 如果 Hook 修改了 URL 或 Method，需要重新 open (僅限未發送狀態)
    // 注意：這裡為了簡化，假設主要修改的是 body 與 headers

    // 監聽響應：攔截真正的數據返回，並持有 readystatechange(4)/load/loadend
    // 直到改寫完成才放行，避免呼叫方讀到尚未被攔截修改的原始回應。
    deferred?.setOnReadyStateFour(() => {
      void (async () => {
        // xhr.readyState: UNSET:0, OPENED:1, HEADERS_RECEIVED:2, LOADING:3, DONE:4
        // status === 0 is how XHR represents a network-level failure
        // (error/abort/timeout) - `load` never fires for those natively.
        const fireLoad = this.status !== 0;

        try {
          if (this.status < 200 || this.status > 599) return;

          const responseType = this.responseType;
          if (
            responseType &&
            responseType !== 'text' &&
            responseType !== 'json'
          ) {
            return;
          }

          const originalBody =
            responseType === 'json'
              ? JSON.stringify(this.response)
              : this.response;

          const originalResponse = new Response(originalBody, {
            status: this.status,
            statusText: this.statusText,
            headers: parseResponseHeaders(this),
          });

          const modifiedResponse = await httpRequestHookManager.handleResponse(
            request,
            originalResponse,
          );

          // if response was modified
          if (modifiedResponse !== originalResponse) {
            if (responseType === 'json') {
              const newJson = await modifiedResponse.json();

              defineXHRProperty(this, 'response', newJson);
              defineXHRProperty(this, 'responseText', JSON.stringify(newJson));
            } else {
              const newBody = await modifiedResponse.text();

              defineXHRProperty(this, 'responseText', newBody);
              defineXHRProperty(this, 'response', newBody);
            }
            defineXHRProperty(this, 'status', modifiedResponse.status);
            defineXHRProperty(this, 'statusText', modifiedResponse.statusText);
          }
        } catch (error) {
          console.error('XHR response hook failed:', error);
        } finally {
          deferred?.release(fireLoad);
        }
      })();
    });

    // 執行原始發送
    return bound.Reflect.apply(original, this, [finalBody]);
  });
};

type WithRequestContext<T> = T & {
  [REQUEST_CONTEXT_SYMBOL]?: HTTPRequestInfo;
};
