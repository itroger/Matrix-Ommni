import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Workbench } from "./components/workbench/Workbench.tsx";
import { queryClient } from "./lib/query-client.ts";
import "./styles.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("#root missing in index.html");
}

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <Workbench />
    </QueryClientProvider>
  </StrictMode>,
);
