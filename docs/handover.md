# Cuppa webapp — handover

_Last updated 2026-10-20. Written for a fresh Claude Code session with no prior context._

## What this is

Cuppa is a self-hosted CUPS print-server control panel. There are two front ends
for the same product:

- `app/` — the original Android app (Kotlin, Jetpack Compose, a native CUPS
  implementation). **Do not change it.** It is the reference for behaviour and
  it works reliably; several problems below are solved there and not yet here.
- `webapp/` — the Dockerized web version. **This is what is being worked on.**

The webapp is a control plane over a real Linux CUPS + Avahi, not a port of the
Android native engine. Backend: Node.js + TypeScript (`webapp/server`). Frontend:
React + Vite + TS (`webapp/web`). Image: `ghcr.io/modnite/cuppa-web`, built by
GitHub Actions on `webapp-v*` tags, `linux/amd64` only.

## The deployment being supported

Office NAS, UGREEN DXP4800 Plus (Intel x86_64), host networking, `privileged:
true`, host runs Avahi.

- NAS: `192.168.1.101`, hostname `DXP4800PLUS-B52.local`. Web UI on `:8631`,
  IPP on `:631`.
- Two Brother MFC-L2717DW, IPP Everywhere: Lobby `192.168.1.136`, Office
  `192.168.1.180`. Served as `Lobby Printer (Lobby)` and `Office Printer
  (Office)`, queues `Lobby_Printer`, `Office_Printer`.
- One Rollo X1038 thermal label printer over USB (VID:PID `09c5:0588`, serial
  `588U2822732`), served as `Label Printer (Office)`, queue `Label_Printer`.
  TSPL **BITMAP only** — the Rollo accepts TEXT/BOX/BARCODE and silently prints
  nothing, so all label output is rasterised.

Compose file in use (mounts matter — see below):

```yaml
    volumes:
      - ./data:/data
      - ./data/cups:/etc/cups
      - /run/dbus:/host-dbus
      - /run/avahi-daemon:/host-avahi
      - /etc/avahi/services:/host-avahi-services
      - /dev/bus/usb:/dev/bus/usb
```

`docker compose up -d` alone does **not** recreate the container on a new image.
Always `docker compose pull && docker compose up -d --force-recreate`.

## Current state — what works

- Two Brothers print from macOS, Android and Windows.
- Rollo prints from Android and Windows.
- Printers are discoverable on macOS, Android and Windows. This was broken for a
  long time and is now fixed — see "Resolved: discovery" below.
- 178 server tests (176 pass, 2 skipped on win32 because the paced USB backend
  needs POSIX). `npx tsc --noEmit` clean. Lighthouse 100/100/100 on every page.

## Resolved: discovery (do not undo this)

Symptoms were: printers visible on macOS only; Android's Default Print Service
and Windows never saw them, while the Brothers' own Bonjour entries worked
everywhere.

Two independent faults:

1. **Host Avahi refused D-Bus publishing** — `Failed to create entry group: Not
   permitted`. Cuppa fell back to its own mDNS responder, whose records Android
   and Windows do not reliably see. Fixed in `0.2.33`: Cuppa writes one
   `cuppa-*.service` file per shared printer into the host's
   `/etc/avahi/services` (mounted at `/host-avahi-services`), and the host's own
   Avahi publishes them. Implementation: `webapp/server/src/static-services.ts`,
   wired in via `publishStatic()` in `webapp/server/src/mdns.ts`. Only
   `cuppa-*` files are ever written or deleted; stopping Cuppa removes them.
2. A private SRV target (`<hostname>-cuppa.local`) that clients could not
   resolve. In host mode the entrypoint now asks the host's Avahi for its own
   name and passes `CUPPA_HOST_MDNS_NAME`; the responder uses that instead.

Expected Diagnostics output: `mode: host Avahi, static service files (3 file(s)
in /host-avahi-services)`. If that ever reads `built-in responder` again, the
static-file path has failed and Android/Windows discovery will regress.

Also in place: `ippfind` spam is collapsed out of the CUPS error log (CUPS' own
Bonjour discovery needs a local Avahi socket; Cuppa doesn't), the LPINFO scan
runs every 30 s not 8 s, and `/usr/lib/cups/backend/usb` is chmod 0755 (it ships
0744, which made the libusb fallback fail with EACCES).

## Open bug: macOS cannot print to the Rollo

Android and Windows print to `Label_Printer` fine. macOS does not.

Evidence from `cuppa-log-2026-10-20T20-02-35-225Z.txt`:

```
Office_Printer-1    LENDOWS\User          266240   # Windows, printed
Label_Printer-2     LENDOWS\User          287744   # Windows, printed
Label_Printer-3     affordableimportstt        0   # macOS, printed nothing
Label_Printer-4     SM-S911B              587776   # Android, printed
```

Key point: the Mac job's size is **0**. Nothing reached the backend, so this is
not the USB path, the pacing, the TSPL encoding or the filter — all of which the
Windows and Android jobs exercised successfully.

Ruled out:

- **Paper size not matching.** Wrong. 4×6 exists in the Mac print dialog.
- **URF.** The Brother queues also advertise `URF=none`, and print from macOS.
- **The queue being disabled.** `ensureEnabled` runs before every print; the
  queue was re-enabled at 20:01:46 after the Mac attempt.

Current hypothesis (unconfirmed): the Mac is sending an **empty document**, most
likely because the label queue's **default** paper size is not the 4×6 one.
Note the secondary detail: on the Mac, 4×6 was listed but was **not** the
default. On Android and Windows it *was* the default. A default of Letter/A4 on
a queue that only defines a small custom page could plausibly produce a
zero-byte job.

Relevant code: `webapp/server/src/thermal/ppd.ts` generates the thermal PPD with
a single `*PageSize` entry (`w288h432`, i.e. 288×432 pt = 4×6 in) and
`*DefaultPageSize: ${pageName}`. `webapp/server/src/cups.ts` builds and installs
that PPD in the add-printer path.

### Next step (waiting on the user)

The user is back home; the Mac is at the office. Ask for, then act on:

1. `ipptool` output for both queues, or if macOS lacks the sample test files,
   `lpoptions -p Label_Printer -l` and `lpoptions -p Lobby_Printer -l`.
   Compare `media-default` (and `media-supported`) between `Label_Printer` and a
   Brother queue.
2. `lpstat -l -t` on the Mac for the Labels printer's state and reasons, plus the
   Console app's `cups`/`Printing` lines around a failed print.
3. Which app the label was printed from (Preview, Safari, Pages, Chrome) and
   whether the source was a PDF or a web page.

Only then change code. The likely fix, **if** `media-default` is wrong, is to
make the thermal PPD advertise the label's media as the default with a standard
name the Mac recognises, rather than only a custom `wNNNhNNN` size.

## Other known issues (lower priority)

- **Brother jobs report errors but print.** CUPS logs PDF filter warnings
  (`object has offset 0`) for PDFs generated by macOS; the job completes but the
  Mac shows it as an error. Cosmetic, but it looks broken. Could be suppressed
  by treating those warnings as benign in the job view.
- The `jobs` section of the diagnostics dump shows no per-job state reasons, so
  a 0-byte job is hard to diagnose. Adding `job-state-reasons` per job to the
  dump would shorten the next round.
- `avahi-browse` also lists the printers on `docker0` and `lo`; harmless, but it
  means the host's Avahi is advertising on those interfaces too.
- CUPS logs `ColorManager` D-Bus warnings on every printer change; harmless.

## How to verify a change

```
cd webapp/server && npm run build && npm test
cd webapp/web   && npx tsc --noEmit && npm run build
```

Server tests: 178 total, 176 pass, 2 skipped on win32. Do not let the count drop.

For UI work, a local stub server plus the browser tools works well: serve
`webapp/web/dist`, stub `/api/*`, and check every page with Lighthouse
(accessibility, best practices and SEO should all be 100) and at 390 px and
768 px for horizontal overflow. `node dist/index.js` alone serves the source
directory, not `dist`, unless `CUPPA_WEB_ROOT` is set to the dist folder.

## Shipping

```
git tag -a webapp-vX.Y.Z -m "..."
git push origin main webapp-vX.Y.Z
```

CI builds in about a minute and publishes both `latest` and the version tag with
`CUPPA_VERSION` baked in. Commit with `git commit -F <file>` — PowerShell mangles
quotes in inline messages. Pushes print a spurious `Exited with code 1` but
succeed. `latest` can be checked without pulling the image via the GHCR registry
API (anonymous token, then the manifest and config blob) to confirm
`CUPPA_VERSION`.

## Environment notes for the next session

- The development machine is **not** on the office LAN (`192.168.100.x` vs
  `192.168.1.x`), so the NAS, the printers and the Mac are unreachable from
  here. Every deployment check has to go through the user.
- Docker Desktop may not be running; if it is, the image can be pulled and
  inspected, but it cannot reproduce USB or multicast behaviour.
- The user has OpenCode/Claude Code on a Windows laptop that is on the office
  network; that is the useful remote probe. A previous probe script exists at
  `C:\Users\User\AppData\Local\Temp\opencode\cuppa-windows-probe.txt` on that
  machine.

## Tone note

The user has been patient through a long, frustrating discovery debugging
session. Two concrete lessons: verify a hypothesis before presenting it as the
likely cause, and say plainly what cannot be tested from the current machine
rather than implying a fix is confirmed. Keep replies short and factual.
