import { createRoot } from "react-dom/client";
import { App } from "./app";
import { installDiagnostics } from "./diagnostics";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("Root element #root not found");
}
installDiagnostics();
createRoot(root).render(<App />);
