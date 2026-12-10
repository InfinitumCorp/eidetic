// © Infinitum Corporation®. All rights reserved.
// Persists the geo-routing toggle. Default is off.
// INFINITUM_GEO_ENABLED must also be true before the hook runs.

import { geoRoutingActive, readGeoRoutingSettings, writeGeoRoutingSettings } from "../packages/geo/src/index.js";
import { loadEnvFile, readFlag, readGeoSettingsPath } from "../apps/api/src/env.js";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const on = args.includes("on") || args.includes("--on");
const off = args.includes("off") || args.includes("--off");
if (on && off) {
  console.error("Pass only one of --on or --off.");
  process.exit(2);
}
if (args.some((arg) => !["on", "off", "status", "--on", "--off", "--status"].includes(arg))) {
  console.error("Usage: geo-routing.ts [--on | --off | --status]");
  process.exit(2);
}

// The same settings as the API: its .env file, GEO_SETTINGS_PATH, and INFINITUM_GEO_ENABLED read as an on/off flag.
// Before, this always used data/settings.json, so with GEO_SETTINGS_PATH set "--on" changed a file the API never
// reads, and INFINITUM_GEO_ENABLED=TRUE (on for the API) or a value from .env was reported as off.
loadEnvFile();
let processOptIn: boolean;
try {
  processOptIn = readFlag("INFINITUM_GEO_ENABLED", process.env.INFINITUM_GEO_ENABLED, false);
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}
const file = readGeoSettingsPath(process.env.GEO_SETTINGS_PATH);
const settings = on ? writeGeoRoutingSettings(file, true) : off ? writeGeoRoutingSettings(file, false) : readGeoRoutingSettings(file);
if (on || off) {
  // The purpose desk (PUT /v1/settings/geo-routing) records every change in the audit log and puts the old value back
  // if it cannot. This script writes the file directly and has no audit log to write to, so it says so.
  console.error("Geo routing changed from the command line. This change is not in the audit log; use the purpose desk for an audited change.");
}
console.log(
  JSON.stringify(
    {
      geoRouting: settings.geoRouting,
      processOptIn,
      active: geoRoutingActive(processOptIn, settings),
      settings: file,
      identityMatch: false,
    },
    null,
    2,
  ),
);
