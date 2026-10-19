/* Editor UI entry (ES module, compiled by Vite). The engine — runtime, echo-engine and the
   editor bridge — are classic <script>s in editor/index.html that run first; this mounts the
   React app over them. */
import { createRoot } from "react-dom/client";
import { App } from "./app.jsx";
import "./focus-scope.js";

createRoot(document.getElementById("root")).render(<App />);
