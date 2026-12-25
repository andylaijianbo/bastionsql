import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import "./index.css";
import "./i18n";
import { BastionApiError } from "./api/client";
import { createAppRouter } from "./router";
import { legacyHashPath } from "./components/app/route";

// Old bookmarks used hash routes (#catalog?api=orders). Rewrite them to paths
// once before the router reads the location.
if (typeof window !== "undefined" && window.location.hash.startsWith("#")) {
  const legacy = legacyHashPath(window.location.hash);
  if (legacy) {
    window.history.replaceState(null, "", legacy);
  }
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
      // Reads are idempotent, so transient failures are retried; client 4xx
      // errors (except 429) will not succeed on retry.
      retry: (failureCount, error) =>
        error instanceof BastionApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429
          ? false
          : failureCount < 3,
    },
    mutations: {
      // Writes are not idempotent: never retry automatically.
      retry: 0,
    },
  },
});

const router = createAppRouter();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>
);
