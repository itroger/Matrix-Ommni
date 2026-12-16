import { QueryClient } from "@tanstack/react-query";

/**
 * Shared QueryClient for the Web app. All request/response server state
 * (health, approvals, sessions, telemetry, settings panels) is cached here;
 * Zustand remains responsible for local UI and high-frequency stream state.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
    mutations: {
      retry: 0,
    },
  },
});

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
