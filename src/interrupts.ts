import type {
  FetchfullyConfig,
  FetchfullyResponse,
  Interrupts,
  RequestInterruptHandler,
  RequestInterruptStack,
  ResponseInterruptHandlers,
} from "./types";
import { errorResponse, toError } from "./response";

/* ------------------------------------------------------------ */

// Handlers in the order they were added. `use` returns a function that
// removes exactly the handler it added, even if the same one was added twice.
function createStack<H>() {
  const handlers = new Map<number, H>();
  let nextId = 0;

  return {
    use(handler: H): () => void {
      const id = nextId++;
      handlers.set(id, handler);
      return () => {
        handlers.delete(id);
      };
    },
    all: (): H[] => [...handlers.values()],
  };
}

export function createInterrupts(): Interrupts {
  const response = createStack<ResponseInterruptHandlers>();

  return {
    request: createStack<RequestInterruptHandler>(),
    response: {
      use: (onFulfilled, onRejected) => response.use({ onFulfilled, onRejected }),
      all: response.all,
    },
  };
}

export async function runRequestInterrupts(
  config: FetchfullyConfig,
  stack: RequestInterruptStack,
): Promise<FetchfullyConfig> {
  let current = config;
  for (const handler of stack.all()) {
    current = await handler(current);
  }
  return current;
}

// A handler that throws turns the response into an error response with that
// error, so the promise still resolves, and later handlers get it in
// `onRejected`. The status code, headers, URL and refetch are kept.
export async function runResponseInterrupts<T>(
  response: FetchfullyResponse<T>,
  stack: Interrupts["response"],
): Promise<FetchfullyResponse<T>> {
  let current = response;
  for (const { onFulfilled, onRejected } of stack.all()) {
    const handler = current.isError ? onRejected : onFulfilled;
    if (!handler) continue;

    try {
      current = await handler(current);
    } catch (error) {
      current = {
        ...current,
        ...errorResponse<T>(toError(error), current.statusCode, current.headers),
      };
    }
  }
  return current;
}
