import { win } from '../env';
import { isFunction, type MaybePromise } from '../guards';

//#region Types
export class HTTPRequestHookManager {
  #hooks = new Set<HTTPRequestHook>();

  /** Whether any hook is registered at all - lets callers skip request/response work entirely when nothing could possibly intercept it. */
  get hasHooks() {
    return this.#hooks.size > 0;
  }

  register(hook: HTTPRequestHook) {
    this.#hooks.add(hook);

    return () => this.#hooks.delete(hook);
  }

  async #shouldTrigger(
    hook: HTTPRequestHook,
    info: HTTPRequestInfo,
  ): Promise<boolean> {
    const { test } = hook;

    try {
      if (isFunction(test)) return await test(info);
      if (typeof test === 'boolean') return test;

      const { url } = info;
      const urlStr =
        url.origin === win.location.origin ? url.pathname : url.href;

      if (test instanceof RegExp) return test.test(urlStr);
      if (typeof test === 'string') return urlStr.includes(test);
      return false;
    } catch (error) {
      // A throwing/rejecting `test` shouldn't take down every other hook in
      // the loop - treat it as "doesn't match" and still surface the error.
      await hook.onError?.(
        info,
        error instanceof Error ? error : new Error(String(error)),
      );
      return false;
    }
  }

  async handleRequest(info: HTTPRequestInfo, body?: any) {
    let currentInfo = { ...info };
    let currentBody = body;
    // First hook to produce one wins - once set, later hooks still run
    // `onRequest` (harmless) but are no longer asked for a mock of their own.
    let mockResponse: Response | null = null;

    for (const hook of this.#hooks) {
      if (await this.#shouldTrigger(hook, currentInfo)) {
        try {
          const result = await hook.onRequest?.(currentInfo, currentBody);
          if (result) {
            if (result.request) currentInfo = result.request;
            if (result.body !== undefined) currentBody = result.body;
          }

          if (!mockResponse && hook.mockResponse) {
            const mocked = await hook.mockResponse(currentInfo, currentBody);
            if (mocked !== undefined) {
              mockResponse =
                typeof mocked === 'string'
                  ? new Response(mocked, { status: 200 })
                  : mocked;
            }
          }
        } catch (error) {
          await hook.onError?.(
            currentInfo,
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    }
    return { request: currentInfo, body: currentBody, mockResponse };
  }

  async handleResponse(info: HTTPRequestInfo, response: Response) {
    let currentResponse = response;
    let cachedBody: unknown = null;
    let lastProcessedResponse: Response | null = null;

    for (const hook of this.#hooks) {
      if (!hook.onResponse) continue;

      if (await this.#shouldTrigger(hook, info)) {
        if (currentResponse !== lastProcessedResponse) {
          const contentType = currentResponse.headers.get('Content-Type') || '';
          const lowerContentType = contentType.toLowerCase();

          const isJSON = lowerContentType.includes('application/json');
          const isText =
            isJSON ||
            lowerContentType.includes('text/') ||
            lowerContentType.includes('application/xml') ||
            lowerContentType.includes('application/javascript');

          if (isText) {
            const rawText = await currentResponse.clone().text();
            try {
              cachedBody =
                isJSON && rawText.trim() ? JSON.parse(rawText) : rawText;
            } catch {
              cachedBody = rawText;
            }
          } else {
            // TODO handle other types like blob, arrayBuffer, formData if needed
            cachedBody = null;
          }

          lastProcessedResponse = currentResponse;
        }

        try {
          const modifiedResponse = await hook.onResponse(
            info,
            currentResponse,
            cachedBody,
          );

          if (modifiedResponse instanceof Response) {
            currentResponse = modifiedResponse;
          } else if (typeof modifiedResponse === 'string') {
            currentResponse = new Response(modifiedResponse, {
              headers: currentResponse.headers,
              status: currentResponse.status,
              statusText: currentResponse.statusText,
            });
          }
        } catch (error) {
          await hook.onError?.(
            info,
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    }
    return currentResponse;
  }
}

const instance = new HTTPRequestHookManager();
export { instance as httpRequestHookManager };
//#endregion

//#region Types

export interface HTTPRequestHook {
  test?:
    | ((request: HTTPRequestInfo) => MaybePromise<boolean>)
    | RegExp
    | string
    | boolean;

  onRequest?(
    request: HTTPRequestInfo,
    body?: any,
  ): MaybePromise<{ request?: HTTPRequestInfo; body?: any } | void>;

  /**
   * Checked right after `onRequest`. Returning anything other than
   * `undefined` skips the real network call entirely - no `fetch`/
   * `XHR.send` ever goes out - and synthesizes this as the response
   * instead. A bare `string` becomes a 200 response with that body.
   */
  mockResponse?(
    request: HTTPRequestInfo,
    body?: any,
  ): MaybePromise<Response | string | void>;

  onResponse?(
    request: HTTPRequestInfo,
    response: Response,
    body: any,
  ): MaybePromise<Response | string | void>;

  onError?(request: HTTPRequestInfo, error: Error): void | MaybePromise<void>;
}

export interface HTTPRequestInfo {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS';
  url: URL;
  headers: Record<string, string>;
}
//#endregion

//#region Shared request-info helpers (fetch.ts and xhr.ts both build an
// `HTTPRequestInfo` from their own raw args - these two bits were
// previously duplicated between them)

export const normalizeHttpMethod = (
  method: string,
): HTTPRequestInfo['method'] =>
  method.toUpperCase() as HTTPRequestInfo['method'];

export const resolveRequestUrl = (url: string | URL): URL =>
  url instanceof URL ? url : new URL(url, win.location.href);
//#endregion
