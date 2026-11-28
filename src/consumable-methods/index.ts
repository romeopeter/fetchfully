import type {
  FetchfullyInstance,
  RequestBody,
  RequestMethod,
  RequestOptions,
} from "../types";

/* ----------------------------------------------------------------- */

type Query = Record<string, any>;

/**
 * Attaches the shortcut methods. `get` and `delete` take
 * `(path, query?, options?)`; `post`, `put`, and `patch` take
 * `(path, body?, query?, options?)`. Positional arguments win over `options`.
 *
 * @param instance FetchfullyInstance
 */
export function attachActionMethods(instance: FetchfullyInstance) {
  const withoutBody =
    (method: RequestMethod) =>
    <T = any>(path: string, query?: Query, options?: RequestOptions) =>
      instance<T>({ ...options, path, method, query });

  const withBody =
    (method: RequestMethod) =>
    <T = any>(path: string, body?: RequestBody, query?: Query, options?: RequestOptions) =>
      instance<T>({ ...options, path, method, body, query });

  instance.get = withoutBody("GET");
  instance.post = withBody("POST");
  instance.put = withBody("PUT");
  instance.patch = withBody("PATCH");
  instance.delete = withoutBody("DELETE");

  return instance;
}
