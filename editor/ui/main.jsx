/* Editor UI entry (ES module, compiled by Vite). The engine — runtime, echo-engine and the
   editor bridge — are classic <script>s in editor/index.html that run first; this mounts the
   React app over them. */
import { createRoot } from "react-dom/client";
import { App } from "./app.jsx";
import "./focus-scope.js";
import { initI18n } from "./i18n.js";

// The language is loaded before the first paint, so the editor never flashes English first.
initI18n().then(() => {
  createRoot(document.getElementById("root")).render(<App />);
});
