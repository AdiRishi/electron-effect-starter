import {
  type AnyRouter,
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act as reactAct, createContext, type ReactNode, use } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";
import { type Locator, type LocatorSelectors, page, utils } from "vitest/browser";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

// React warns about every update outside act() while this flag is on, and a real
// browser drives updates from userEvent and network that act() cannot wrap.
// So it is on only while act() runs, and nested calls restore the outer value.
async function act<T>(callback: () => T | Promise<T>): Promise<T> {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    return await reactAct(async () => await callback());
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

export interface RenderOptions {
  /** The test router's initial location, or `false` to render without one. */
  readonly router?: string | false;
}

/** Queries are scoped to the container; use `page` for top-layer content such as dialogs. */
export interface Screen extends LocatorSelectors, AsyncDisposable {
  readonly container: HTMLElement;
  readonly locator: Locator;
  readonly router: AnyRouter | undefined;
  readonly rerender: (ui: ReactNode) => Promise<void>;
}

const RoutedUi = createContext<ReactNode>(null);

function RoutedUiOutlet() {
  return use(RoutedUi);
}

// Links, blockers and navigation hooks need a router even when the test is not about routing.
function createTestRouter(path: string): AnyRouter {
  return createRouter({
    routeTree: createRootRoute({ component: RoutedUiOutlet }),
    history: createMemoryHistory({ initialEntries: [path] }),
    // The router's error UI would otherwise turn a crash into a passing negative assertion.
    disableGlobalCatchBoundary: true,
  });
}

/**
 * Renders `ui` for one test. Acquire it with `await using` so the tree unmounts and
 * the container goes away when the test ends, pass or fail.
 */
export async function render(
  ui: ReactNode,
  { router: path = "/" }: RenderOptions = {},
): Promise<Screen> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const router = path === false ? undefined : createTestRouter(path);
  // Resolved before the first render, so the first commit shows the matched route.
  await router?.load();
  // Created once, so a rerender updates the tree instead of remounting the router.
  const routerElement = router && <RouterProvider router={router} />;
  const wrap = (node: ReactNode) =>
    routerElement === undefined ? node : <RoutedUi value={node}>{routerElement}</RoutedUi>;

  const screen: Screen = {
    ...utils.getElementLocatorSelectors(container),
    container,
    locator: page.elementLocator(container),
    router,
    rerender: (next) => act(() => root.render(wrap(next))),
    async [Symbol.asyncDispose]() {
      try {
        await act(() => root.unmount());
      } finally {
        container.remove();
      }
    },
  };

  try {
    await screen.rerender(ui);
  } catch (error) {
    await screen[Symbol.asyncDispose]();
    throw error;
  }
  return screen;
}

/** Fake timers for one test: `using _timers = fakeTimers()`. */
export function fakeTimers(): Disposable {
  vi.useFakeTimers();
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}

/** Replaces one global for one test and restores exactly that global on dispose. */
export function stubGlobal(name: string, value: unknown): Disposable {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  return {
    [Symbol.dispose]() {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    },
  };
}
