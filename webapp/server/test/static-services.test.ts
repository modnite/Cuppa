import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AdvertisedService } from "../src/mdns-internal.js";
import {
  escapeXml,
  planServiceFiles,
  renderServiceFile,
  serviceDirUsable,
  serviceFileName,
  syncServiceDir,
} from "../src/static-services.js";

/**
 * Static service files are how printers reach a host whose D-Bus publishing is
 * refused. A malformed file silently removes a printer from the network, and a
 * file Cuppa deletes that it did not write would damage the host's own config,
 * so both are pinned here.
 */

function service(name: string, extra: Partial<AdvertisedService> = {}): AdvertisedService {
  return {
    name,
    type: "_ipp._tcp",
    port: 631,
    txt: ["rp=printers/Office_Printer", "pdl=application/pdf,image/pwg-raster", "note=A & B <test>"],
    airprint: true,
    ...extra,
  };
}

test("escapeXml escapes every XML special character", () => {
  assert.equal(escapeXml(`a&b<c>"d"'e'`), "a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;");
});

test("renderServiceFile produces the Avahi service-group layout", () => {
  const xml = renderServiceFile(service("Printer (Office)"));
  assert.ok(xml.includes(`<name replace-wildcards="no">Printer (Office)</name>`));
  assert.ok(xml.includes("<type>_ipp._tcp</type>"));
  assert.ok(xml.includes("<subtype>_universal._sub._ipp._tcp</subtype>"));
  assert.ok(xml.includes("<port>631</port>"));
  assert.ok(xml.includes("<txt-record>note=A &amp; B &lt;test&gt;</txt-record>"));
  assert.ok(xml.trimEnd().endsWith("</service-group>"));
});

test("renderServiceFile omits the AirPrint subtype when it is off", () => {
  const xml = renderServiceFile(service("Printer", { airprint: false }));
  assert.ok(!xml.includes("<subtype>"));
});

test("serviceFileName is filesystem-safe, stable and distinct per name", () => {
  const a = serviceFileName(service("Printer (Office)"));
  assert.equal(a, serviceFileName(service("Printer (Office)")));
  assert.match(a, /^cuppa-[a-z0-9-]+-[0-9a-f]{8}\.service$/);
  assert.notEqual(a, serviceFileName(service("Printer Office")), "similar names must not collide");
  assert.notEqual(a, serviceFileName(service("Printer (Office)", { type: "_ipps._tcp" })));
});

test("planServiceFiles writes new and changed files and removes stale ones", () => {
  const desired = new Map([
    ["cuppa-a.service", "same"],
    ["cuppa-b.service", "changed"],
    ["cuppa-c.service", "new"],
  ]);
  const existing = new Map([
    ["cuppa-a.service", "same"],
    ["cuppa-b.service", "old"],
    ["cuppa-gone.service", "stale"],
  ]);
  const plan = planServiceFiles(desired, existing);
  assert.deepEqual(plan.write.sort(), ["cuppa-b.service", "cuppa-c.service"]);
  assert.deepEqual(plan.remove, ["cuppa-gone.service"]);
});

test("syncServiceDir writes our files and never touches foreign ones", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cuppa-avahi-"));
  try {
    writeFileSync(path.join(dir, "ssh.service"), "the host's own service");
    writeFileSync(path.join(dir, "cuppa-stale-deadbeef.service"), "left over from an old printer");

    const first = syncServiceDir(dir, [service("Printer (Office)"), service("Printer (Lobby)")]);
    assert.equal(first.written.length, 2);
    assert.deepEqual(first.removed, ["cuppa-stale-deadbeef.service"]);

    const files = readdirSync(dir).sort();
    assert.ok(files.includes("ssh.service"), "the host's own file is untouched");
    assert.equal(readFileSync(path.join(dir, "ssh.service"), "utf8"), "the host's own service");
    assert.equal(files.filter((file) => file.startsWith("cuppa-")).length, 2);

    const second = syncServiceDir(dir, [service("Printer (Office)"), service("Printer (Lobby)")]);
    assert.deepEqual(second.written, [], "an unchanged set is not rewritten");
    assert.deepEqual(second.removed, []);

    const third = syncServiceDir(dir, []);
    assert.equal(third.removed.length, 2, "stopping removes every file Cuppa wrote");
    assert.ok(readdirSync(dir).includes("ssh.service"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serviceDirUsable is false for a missing or read-only path", () => {
  assert.equal(serviceDirUsable(""), false);
  assert.equal(serviceDirUsable(path.join(os.tmpdir(), "cuppa-no-such-dir-xyz")), false);
  const dir = mkdtempSync(path.join(os.tmpdir(), "cuppa-usable-"));
  try {
    assert.equal(serviceDirUsable(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
