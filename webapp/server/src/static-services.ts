import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AdvertisedService } from "./mdns-internal.js";

/**
 * Publishes printers by writing Avahi static service files into the host's
 * `/etc/avahi/services`, instead of asking the host's Avahi over D-Bus.
 *
 * The D-Bus route is refused on some NAS firmware ("Failed to create entry
 * group: Not permitted"), and Cuppa then falls back to its own responder, whose
 * records Android and Windows do not reliably pick up. Static files are read by
 * the host's own Avahi daemon, which advertises them the same way it advertises
 * the printers' own records.
 *
 * Cuppa only ever creates, changes or deletes files named `cuppa-*.service`.
 */

const PREFIX = "cuppa-";
const SUFFIX = ".service";

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** A stable, filesystem-safe file name for one advertised service. */
export function serviceFileName(service: AdvertisedService): string {
  const slug = `${service.name}-${service.type}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  // A short hash of the exact name keeps "Printer (Office)" and "Printer Office"
  // from sharing a file.
  const hash = createHash("sha1").update(`${service.name}\u0000${service.type}`).digest("hex").slice(0, 8);
  return `${PREFIX}${slug}-${hash}${SUFFIX}`;
}

/** The Avahi service-group XML for one service, the same records as the built-in responder. */
export function renderServiceFile(service: AdvertisedService): string {
  const lines = [
    `<?xml version="1.0" standalone="no"?>`,
    `<!DOCTYPE service-group SYSTEM "avahi-service.dtd">`,
    `<service-group>`,
    `  <name replace-wildcards="no">${escapeXml(service.name)}</name>`,
    `  <service>`,
    `    <type>${escapeXml(service.type)}</type>`,
  ];
  if (service.airprint) {
    lines.push(`    <subtype>${escapeXml(`_universal._sub.${service.type}`)}</subtype>`);
  }
  lines.push(`    <port>${service.port}</port>`);
  for (const entry of service.txt) {
    lines.push(`    <txt-record>${escapeXml(entry)}</txt-record>`);
  }
  lines.push(`  </service>`, `</service-group>`, ``);
  return lines.join("\n");
}

/** Which files to write (new or changed) and which to delete (no longer wanted). */
export function planServiceFiles(
  desired: Map<string, string>,
  existing: Map<string, string>
): { write: string[]; remove: string[] } {
  const write = [...desired.keys()].filter((file) => existing.get(file) !== desired.get(file));
  const remove = [...existing.keys()].filter((file) => !desired.has(file));
  return { write, remove };
}

/** True when the directory exists and Cuppa can write to it. */
export function serviceDirUsable(dir: string): boolean {
  if (!dir) return false;
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export interface StaticSyncResult {
  written: string[];
  removed: string[];
}

/**
 * Makes the directory hold exactly one `cuppa-*.service` file per service. Files
 * are written atomically, and nothing that is not ours is touched.
 */
export function syncServiceDir(dir: string, services: AdvertisedService[]): StaticSyncResult {
  const desired = new Map<string, string>();
  for (const service of services) {
    desired.set(serviceFileName(service), renderServiceFile(service));
  }

  const existing = new Map<string, string>();
  for (const file of readdirSync(dir)) {
    if (!file.startsWith(PREFIX) || !file.endsWith(SUFFIX)) continue;
    existing.set(file, readFileSync(path.join(dir, file), "utf8"));
  }

  const plan = planServiceFiles(desired, existing);
  for (const file of plan.write) {
    const target = path.join(dir, file);
    const temporary = `${target}.tmp`;
    writeFileSync(temporary, desired.get(file)!, "utf8");
    renameSync(temporary, target);
  }
  for (const file of plan.remove) {
    unlinkSync(path.join(dir, file));
  }
  return { written: plan.write, removed: plan.remove };
}
