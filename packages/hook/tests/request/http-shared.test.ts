import {
  HTTPRequestHookManager,
  type HTTPRequestInfo,
} from '../../src/request/http-shared';

import { beforeEach, describe, expect, test, vi } from 'vitest';

const setLocationOrigin = (origin: string) => {
  Object.defineProperty(globalThis, 'location', {
    value: { origin },
    configurable: true,
  });
};

describe('HTTPRequestHookManager', () => {
  beforeEach(() => {
    setLocationOrigin('https://example.test');
  });

  test('supports boolean test guards', async () => {
    const manager = new HTTPRequestHookManager();
    const onRequest = vi.fn();

    manager.register({ test: false, onRequest });
    manager.register({ test: true, onRequest });

    await manager.handleRequest({
      method: 'GET',
      url: new URL('https://example.test/api'),
      headers: {},
    } satisfies HTTPRequestInfo);

    expect(onRequest).toHaveBeenCalledTimes(1);
  });

  test('routes thrown hook errors into onError', async () => {
    const manager = new HTTPRequestHookManager();
    const onError = vi.fn();

    manager.register({
      test: true,
      onRequest() {
        throw new Error('boom');
      },
      onError,
    });

    await manager.handleRequest({
      method: 'POST',
      url: new URL('https://example.test/api'),
      headers: {},
    } satisfies HTTPRequestInfo);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0]?.[1] as Error).message).toBe('boom');
  });

  test('a throwing test() is routed to onError without blocking other hooks', async () => {
    const manager = new HTTPRequestHookManager();
    const onError = vi.fn();
    const otherOnRequest = vi.fn();

    manager.register({
      test: () => {
        throw new Error('bad test');
      },
      onError,
    });
    manager.register({ test: true, onRequest: otherOnRequest });

    await manager.handleRequest({
      method: 'GET',
      url: new URL('https://example.test/api'),
      headers: {},
    } satisfies HTTPRequestInfo);

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[1] as Error).message).toBe('bad test');
    expect(otherOnRequest).toHaveBeenCalledTimes(1);
  });

  test('skips body buffering entirely for hooks with no onResponse', async () => {
    const manager = new HTTPRequestHookManager();
    const response = new Response('{"a":1}', {
      headers: { 'Content-Type': 'application/json' },
    });
    const cloneSpy = vi.spyOn(response, 'clone');

    manager.register({ test: true, onRequest: vi.fn() });

    const info = {
      method: 'GET',
      url: new URL('https://example.test/api'),
      headers: {},
    } satisfies HTTPRequestInfo;

    const result = await manager.handleResponse(info, response);

    expect(result).toBe(response);
    expect(cloneSpy).not.toHaveBeenCalled();
  });
});
