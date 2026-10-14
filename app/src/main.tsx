import ReactDOM from "react-dom/client";
import "@xterm/xterm/css/xterm.css";
import "./main.css";
import App from "./App";

// No StrictMode: its double mount would open two daemon connections and spawn two panes.
ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
