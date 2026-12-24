import { createRoot } from "react-dom/client";
import "@fontsource/b612/400.css";
import "@fontsource/b612/700.css";
import "@fontsource/b612-mono/400.css";
import "@fontsource/saira-condensed/500.css";
import "@fontsource/saira-condensed/600.css";
import "./ui/style.css";
import { App } from "./ui/App.tsx";

createRoot(document.getElementById("root")!).render(<App />);
