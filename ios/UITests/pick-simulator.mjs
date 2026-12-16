#!/usr/bin/env node
// Picks a simulator for UI tests and prints its UDID: newest installed iOS
// runtime, a regular-sized iPhone (plain "Pro" preferred). Avoids hardcoding
// names, which change with every Xcode release.
//
//   node ios/UITests/pick-simulator.mjs

import { execFileSync } from "node:child_process";

const { devices } = JSON.parse(
  execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], { encoding: "utf8" }),
);

const runtimes = Object.keys(devices)
  .filter((key) => key.includes("SimRuntime.iOS-"))
  .sort((a, b) => versionOf(b) - versionOf(a));

function versionOf(key) {
  const tail = key.split("SimRuntime.iOS-")[1];
  const [major, minor = 0] = tail.split("-").map(Number);
  return major * 100 + minor;
}

function score(name) {
  if (/^iPhone \d+ Pro$/.test(name)) return 0;
  if (/^iPhone \d+$/.test(name)) return 1;
  if (/^iPhone /.test(name)) return 2;
  return 3;
}

for (const runtime of runtimes) {
  const phone = devices[runtime]
    .filter((device) => device.isAvailable && score(device.name) < 3)
    .sort((a, b) => score(a.name) - score(b.name))[0];
  if (phone) {
    console.log(phone.udid);
    process.exit(0);
  }
}

console.error("No available iPhone simulator found");
process.exit(1);
