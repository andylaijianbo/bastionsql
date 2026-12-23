import { createMemoryHistory, createRouter } from "@tanstack/react-router";
import { RouterProvider } from "@tanstack/react-router";
import { render, type RenderResult } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "./helpers";
import { routeTree } from "../router";

/** Renders the full app behind an in-memory TanStack Router at the given path. */
export function renderAppAt(path = "/", queryClient = createTestQueryClient()): RenderResult & { router: ReturnType<typeof makeTestRouter> } {
  const router = makeTestRouter(path);
  const result = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  return { ...result, router };
}

export function makeTestRouter(path = "/") {
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
}
