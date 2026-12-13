// © Infinitum Corporation®. All rights reserved.
// Persists the geo-routing toggle. Default is off.
// INFINITUM_GEO_ENABLED must also be true before the hook runs.

import {
  defaultGeoSettingsPath,
  geoRoutingActive,
  infinitumGeoEnabled,
  readGeoRoutingSettings,
  writeGeoRoutingSettings,
} from "../packages/geo/src/index.js";

const USAGE = "Usage: pnpm geo:routing [-- --on | --off | --status]";
const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.length > 0 && args.every((arg) => arg === "--help" || arg === "-h")) {
  console.log(USAGE);
  process.exit(0);
}
if (args.some((arg) => !["on", "off", "status", "--on", "--off", "--status"].includes(arg))) {
  console.error(USAGE);
  process.exit(2);
}
// Exactly one action. `--on --status` or a repeated flag is ambiguous, and a write must never ride along with a read.
if (args.length > 1) {
  console.error("Pass only one of --on, --off or --status.");
  console.error(USAGE);
  process.exit(2);
}
const on = args[0] === "on" || args[0] === "--on";
const off = args[0] === "off" || args[0] === "--off";

const file = defaultGeoSettingsPath();
const settings = on ? writeGeoRoutingSettings(file, true) : off ? writeGeoRoutingSettings(file, false) : readGeoRoutingSettings(file);
const processOptIn = infinitumGeoEnabled();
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
