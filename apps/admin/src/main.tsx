// © Infinitum Corporation®. All rights reserved.

import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import "./index.css";
import "./i18n/start.js";
import { initEideticAmplitude, initEideticHrvst } from "@eidetic/analytics";
import { cidToken } from "./cid";

initEideticAmplitude("purpose-desk");
// HRVST usage collection (the operator's desk actions only); off unless VITE_HRVST_USAGE_URL is set.
initEideticHrvst("purpose-desk", cidToken);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
