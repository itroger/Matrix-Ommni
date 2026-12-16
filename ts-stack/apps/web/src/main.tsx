import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Workbench } from "./components/workbench/Workbench.tsx";
import "./styles.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("#root missing in index.html");
}

createRoot(root).render(
  <StrictMode>
    <Workbench />
  </StrictMode>,
);
