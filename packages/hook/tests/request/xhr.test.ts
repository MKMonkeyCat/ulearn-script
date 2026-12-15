import { hookManager } from '../../src/function-hook';
import { httpRequestHookManager } from '../../src/request/http-shared';
import { initializeXHRHook } from '../../src/request/xhr';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * A bare-bones XHR stand-in: just enough surface (`open`/`send`/
 * `setRequestHeader`/readyState & response fields/response-header
 * accessors) for `initializeXHRHook`'s hooks to operate on, built on the
 * real `EventTarget` so `addEventListener`/`dispatchEvent` behave exactly
 * like the browser's. `send()` completes synchronously for determinism -
 * timing of the *rewrite* (which is genuinely async) is what's under test,
 * not network latency.
 */
class FakeXHR extends EventTarget {
  readyState = 0;
  status = 0;
  statusText = '';
  response: unknown = '';
  responseText = '';
  responseType = '';
  #headers: Record<string, string> = {};

  open(_method: string, _url: string) {
    this.readyState = 1;
  }

  setRequestHeader(_name: string, _value: string) {}

  /** Mirrors a real browser: fires `readystatechange` then, synchronously
   * in the same call, `load`/`loadend` - the exact ordering that races an
   * async rewrite if nothing holds it back. */
  send(_body?: unknown) {
    this.#headers = { 'content-type': 'application/json' };
    this.status = 200;
    this.statusText = 'OK';
    this.response = '{"a":1}';
    this.responseText = '{"a":1}';
    this.readyState = 4;
    this.dispatchEvent(new Event('readystatechange'));
    this.dispatchEvent(new Event('load'));
    this.dispatchEvent(new Event('loadend'));
  }

  getAllResponseHeaders() {
    return Object.entries(this.#headers)
      .map(([key, value]) => `${key}: ${value}`)
      .join('\r\n');
  }

  getResponseHeader(name: string) {
    return this.#headers[name.toLowerCase()] ?? null;
  }
}

describe('XHR response-rewrite timing', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'location', {
      value: new URL('https://example.test/'),
      configurable: true,
    });
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeXHR;
    initializeXHRHook();
  });

  afterEach(() => {
    hookManager.clear();
    delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  });

  test('load/loadend only fire once a rewritten response has landed on the instance', async () => {
    const unregister = httpRequestHookManager.register({
      test: true,
      async onResponse() {
        return new Response('{"a":999}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    try {
      const xhr = new FakeXHR() as unknown as XMLHttpRequest;
      const order: string[] = [];
      let responseTextAtLoad: string | undefined;

      xhr.open('GET', 'https://example.test/api');

      const loadFired = new Promise<void>((resolve) => {
        xhr.addEventListener('load', () => {
          responseTextAtLoad = xhr.responseText;
          order.push('load');
        });
        xhr.addEventListener('loadend', () => {
          order.push('loadend');
          resolve();
        });
      });

      void xhr.send();

      await loadFired;

      expect(responseTextAtLoad).toBe('{"a":999}');
      expect(order).toEqual(['load', 'loadend']);
    } finally {
      unregister();
    }
  });

  test('onreadystatechange property handler also sees the rewritten response', async () => {
    const unregister = httpRequestHookManager.register({
      test: true,
      async onResponse() {
        return new Response('{"a":999}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    try {
      const xhr = new FakeXHR() as unknown as XMLHttpRequest;
      const doneStates: Array<{ readyState: number; responseText: string }> =
        [];

      xhr.open('GET', 'https://example.test/api');

      const loadEndFired = new Promise<void>((resolve) => {
        xhr.onreadystatechange = () => {
          if (xhr.readyState === 4) {
            doneStates.push({
              readyState: xhr.readyState,
              responseText: xhr.responseText,
            });
          }
        };
        xhr.addEventListener('loadend', () => resolve());
      });

      void xhr.send();

      await loadEndFired;

      expect(doneStates).toEqual([
        { readyState: 4, responseText: '{"a":999}' },
      ]);
    } finally {
      unregister();
    }
  });

  test('passes through natively with no hooks registered', async () => {
    const xhr = new FakeXHR() as unknown as XMLHttpRequest;
    const loadSpy = vi.fn();

    const loadEndFired = new Promise<void>((resolve) => {
      xhr.addEventListener('load', loadSpy);
      xhr.addEventListener('loadend', () => resolve());
    });

    xhr.open('GET', 'https://example.test/api');
    void xhr.send();

    await loadEndFired;

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(xhr.responseText).toBe('{"a":1}');
  });
});
