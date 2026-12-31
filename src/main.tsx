import { createRoot } from "react-dom/client";
import { App } from "./app";
import { installDiagnostics } from "./diagnostics";
import { ignoreMiddlePaste } from "./middle-paste";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("Root element #root not found");
}
installDiagnostics();
ignoreMiddlePaste();
createRoot(root).render(<App />);
