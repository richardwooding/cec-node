# cec-playback

[![CI](https://github.com/richardwooding/cec-node/actions/workflows/ci.yml/badge.svg)](https://github.com/richardwooding/cec-node/actions/workflows/ci.yml)
[![vivid](https://github.com/richardwooding/cec-node/actions/workflows/vivid.yml/badge.svg)](https://github.com/richardwooding/cec-node/actions/workflows/vivid.yml)
[![npm](https://img.shields.io/npm/v/cec-playback.svg)](https://www.npmjs.com/package/cec-playback)

A small HDMI-CEC playback device for Linux, for Node.js: no libcec and no
`cec-client`. It drives the kernel's CEC framework (`/dev/cecN`) with
ioctls, so it works with any adapter that has a kernel driver: the
Raspberry Pi's HDMI ports, other single-board computers, and Pulse-Eight
USB adapters (`pulse8-cec`). Prebuilt binaries, nothing to compile, and no
install scripts.

```sh
npm install cec-playback
```

Node.js bindings, built with [napi-rs](https://napi.rs), for the Rust crate
[`cec-playback`](https://crates.io/crates/cec-playback), a port of the Go
package [github.com/richardwooding/cec](https://github.com/richardwooding/cec)
(there is also a [Python port](https://github.com/richardwooding/cec-py)),
with the same scope and behaviour. Written with MagicMirror² modules,
Node-RED nodes, Homebridge plugins and kiosk apps in mind.

## What it does

A `CecDevice` claims a playback logical address and handles what a media
player needs:

- **Remote keys:** the TV forwards its remote's buttons; you get a `key`
  event for each press and each release, with the key's name (`'Select'`,
  `'Up'`, `'RootMenu'`, `'Back'`, `'Play'`…) and its code. Codes without a
  name arrive with `key: null`. Samsung TVs send some buttons, Return among
  them, as vendor remote buttons; those arrive as keys too, as do a few
  other brands' quirks (see [TV brands](#tv-brands)).
- **One Touch Play:** wake the TV and switch it to your input, on demand
  (`oneTouchPlay()`) or automatically when the TV is connected
  (`wakeTV: true`).
- **Standby:** put the TV to sleep (`standbyTV()`), and get a `standby`
  event when the TV goes to standby.
- **Active source:** `activeSource` / `inactiveSource` events when the TV
  switches to or away from your input; `device.active` is the current
  state.
- **Volume:** `volumeUp()`, `volumeDown()` and `mute()` press and release
  the volume keys on the audio system, or on the TV when there is none
  (see [Volume](#volume)).
- **Connection:** `connected` / `disconnected` as the HDMI link comes and
  goes (the TV is turned off and on, the cable is replugged).
- Answers the TV's queries: OSD name (the name the TV shows for your
  device), power status and menu status, and feature-aborts the rest.

It isn't a full libcec replacement: no recording devices, tuners or bus
scanning, and audio-system support stops at the volume keys (no System
Audio Control, no volume level or mute status).

## Example

```js
import { CecDevice } from 'cec-playback' // or: const { CecDevice } = require('cec-playback')

const device = await CecDevice.open({ path: '/dev/cec0', osdName: 'Living room', wakeTV: true })

device.on('key', ({ key, pressed }) => {
  if (pressed) console.log('pressed', key)
})
device.on('standby', () => console.log('the TV went to standby'))
device.on('error', (err) => console.error(err)) // the adapter went away; 'close' follows

// later
device.oneTouchPlay()
device.standbyTV()
await device.close()
```

Or as an async iterator, which ends when the device closes:

```js
for await (const ev of device) {
  if (ev.type === 'key' && ev.pressed) console.log('pressed', ev.key)
  if (ev.type === 'standby') console.log('the TV went to standby')
}
```

The name you pass as `osdName` (at most 14 bytes, default `Linux`) is the
name the TV shows: the kernel answers the TV's `<Give OSD Name>` with it,
and `device.osdName` is the name actually claimed (after truncation).

The CEC protocol runs on a native thread, never on the event loop; events
are queued to JavaScript without blocking it. Listeners added right after
`await CecDevice.open()` see every event, including the first `connected`.
An open device keeps the process alive, like a listening socket:
`close()` it (or, on Node 24+, `await using device = await CecDevice.open()`) to let the
process exit.

[`examples/remote.mjs`](examples/remote.mjs) prints the keys you press:

```sh
node examples/remote.mjs --wake --name "Living room"
```

## API

TypeScript types are included.

| Name | What it is |
| --- | --- |
| `CecDevice.open({ path?, osdName?, wakeTV?, volumeTarget?, matchTvVendor? })` | Opens the adapter (default `/dev/cec0`) and starts the device. Resolves to a `CecDevice`; rejects with a `CecError`. |
| `device.on(event, listener)` | A typed `EventEmitter`. Events: `'key'` (`{ key, code, pressed }`), `'activeSource'`, `'inactiveSource'`, `'standby'`, `'connected'`, `'disconnected'`, `'error'` (`CecError`), `'close'`. |
| `device.events()`, `for await (const ev of device)` | The same events as `{ type, ... }` objects; an `error` is thrown, `close` ends the loop. |
| `device.oneTouchPlay()`, `device.standbyTV()` | Wake and switch the TV to this input (emits `activeSource`); put the TV to standby. |
| `device.volumeUp()`, `device.volumeDown()`, `device.mute()` | Press and release a volume key on the audio system or the TV (see [Volume](#volume)). |
| `device.audioSystemPresent` | Whether an audio system (logical address 5) has been seen on the bus. |
| `device.active`, `device.connected` | Whether this device is the active source; whether a TV is connected and an address claimed. |
| `device.physicalAddress`, `device.logicalAddress` | E.g. `'1.0.0.0'` and `4`, or `null` while not connected. |
| `device.osdName`, `device.closed` | The name the TV shows; whether the device has stopped. |
| `device.tvVendorId` | The TV's vendor ID (e.g. `VENDOR_LG`), or `null` until the TV reports it (see [TV brands](#tv-brands)). |
| `device.close()` | Stops the device and closes the adapter. Resolves within about 250 ms, after `close` is emitted. |
| `CecError` | `code` is `'ERR_CEC_UNSUPPORTED'`, `'ERR_CEC_IO'` (with `errno`, `systemCode` such as `'EACCES'`, and `syscall`), `'ERR_CEC_DEVICE'`, `'ERR_CEC_CLOSED'`, `'ERR_CEC_NATIVE_LOAD'` or `'ERR_CEC'`. |
| `readPhysAddr(path)` | Resolves a device node's physical address (`'1.0.0.0'`, or `null` when no TV is on that port) without claiming anything (see [Which HDMI port?](#which-hdmi-port)). |
| `KEY_CODES`, `KEY_NAMES`, `keyName(code)`, `KeyName` | The key names and codes (the names the Rust and Go libraries use). |
| `VENDOR_SAMSUNG`, `VENDOR_TOSHIBA`, `VENDOR_PHILIPS`, `VENDOR_LG`, `VENDOR_PANASONIC` | TV vendor IDs, to compare with `device.tvVendorId`. |

An `'error'` event means the adapter failed (for example a USB adapter was
unplugged); the device stops and `'close'` follows. As with any
EventEmitter, an `'error'` with no listener is thrown.

## Which HDMI port?

A board can have more than one HDMI port, each with its own CEC device (a
Raspberry Pi 4 has `/dev/cec0` and `/dev/cec1`). `readPhysAddr(path)`
reads a device's physical address without claiming anything or sending on
the bus; it resolves `null` (the address is `f.f.f.f`) when no TV is
connected to that port, like `device.physicalAddress`:

```js
import { readdirSync } from 'node:fs'
import { readPhysAddr } from 'cec-playback'

for (const name of readdirSync('/dev').filter((n) => n.startsWith('cec'))) {
  const addr = await readPhysAddr(`/dev/${name}`).catch(() => null)
  if (addr) console.log(`the TV is on /dev/${name} at ${addr}`)
}
```

It rejects with a `CecError` like `CecDevice.open()`: `ERR_CEC_IO` with
`syscall: 'open'` and a `systemCode` such as `'ENOENT'` or `'EACCES'` if
the node can't be opened, and `ERR_CEC_UNSUPPORTED` on macOS. The Go
library's `ReadPhysAddr`, which this mirrors, was checked on a Raspberry
Pi 4 with the TV on the second port; this package's version is tested
against vivid.

## Volume

`volumeUp()`, `volumeDown()` and `mute()` each send `<User Control
Pressed>` with the key (Volume Up, Volume Down or Mute), then `<User
Control Released>`, as a remote would. Mute is a toggle. Like
`standbyTV()`, they don't wait for an answer.

Where the keys go follows the CEC specification: to the audio system
(logical address 5, an AV receiver or soundbar) if one is on the bus,
otherwise to the TV (address 0), which usually passes them on to an ARC
soundbar itself. The device learns of an audio system from any message
the audio system sends, and asks once each time it connects (`<Give
System Audio Mode Status>` to address 5). `device.audioSystemPresent`
says whether it has seen one; losing the HDMI link forgets it. The
`volumeTarget` option overrides the choice: `'auto'` (the default),
`'tv'` or `'audioSystem'`.

```js
const device = await CecDevice.open({ volumeTarget: 'tv' })
device.volumeUp()
```

Caveat: this follows the CEC specification but hasn't been tried against
a real TV or soundbar yet, and TVs and soundbars differ in what they
accept. If the keys do nothing, try the other target.

The package ships CommonJS and an ES module entry point; the ES module
re-exports the CommonJS build, so mixing `import` and `require` in one app
still gives one `CecDevice` class.

## TV brands

Some TVs send remote keys, or expect a handshake, in their own
vendor-specific way. The device asks the TV for its vendor ID each time it
connects (`device.tvVendorId` reports it, as `VENDOR_LG`, `VENDOR_SAMSUNG`
and so on, or `null` until the TV answers) and handles these, following
[libcec](https://github.com/Pulse-Eight/libcec)'s vendor handlers:

| TV | What the device does | Automatic? |
| --- | --- | --- |
| Samsung (Anynet+) | Reads `<Vendor Remote Button Down/Up>` as key presses and releases: Return arrives as `'Back'`. | Yes |
| Toshiba | Reads the Top Menu and DVD Menu buttons, which arrive as vendor commands, as `'MediaTopMenu'` and `'MediaContextMenu'` (libcec calls them Top Menu and DVD Menu). | Yes |
| Philips | The TV repeats a held key's press without a release, and some keys (Info) keep repeating after one press. For navigation, number, colour and Exit keys a repeat becomes a release and a new press; repeats of other keys are dropped. | Yes, when the TV reports Philips |
| LG (SimpLink) | Answers the SimpLink handshake: init, connect and power-status requests. When the TV asks to power the device on, it becomes the active source (and emits `activeSource`). | When the TV reports LG; the TV may only start SimpLink with `matchTvVendor` |
| Panasonic | Answers the TV's request, and its power-up broadcast, with the capabilities that enable more buttons on its remote. | When the TV reports Panasonic; may need `matchTvVendor` |

The `matchTvVendor` option (off by default) makes the device claim the
TV's vendor ID for an LG, Panasonic, Toshiba or Philips TV, as libcec
does: some of these only start their handshakes with a device of their
own brand.

```js
const device = await CecDevice.open({ matchTvVendor: true })
```

The adapter drops and re-claims its logical address to do so, which is
not reported as a disconnect (no `disconnected` or `connected`, and no
second One Touch Play with `wakeTV`); the address can change (vivid hands
out 8 instead of 4), so read `device.logicalAddress` again if you use it.
If the re-claim fails, the device carries on with the vendor ID it has
and a lost address is reported as a disconnect as usual (the Rust crate
logs a warning through the `log` crate, which this package does not
surface).

Other TVs are unaffected: without the TV reporting that vendor, these
vendor commands are ignored as before.

All of this is done by the Rust crate cec-playback, which ports it from
the Go library. Only Samsung has been tried with a real TV, and that was
with the Go library; the other brands follow libcec's handlers and have
been tested only against vivid, in the Go and Rust libraries and in this
package, so reports are welcome. Compared with libcec this is simpler: an
LG power-on claims the active source at once instead of after 3 s, the
device always reports its power as on (libcec sometimes says standby or
"turning on" to an LG), and libcec's timers and power-state tracking for
these brands are left out.

## Requirements

- Node.js 22 or later.
- Linux with the CEC framework (`CONFIG_CEC_CORE`, present in Raspberry Pi
  OS and most distribution kernels) and a CEC device node, usually
  `/dev/cec0`. On a Raspberry Pi 4 or 5 that's the HDMI port nearest the
  power socket.
- Read/write access to the device: on Raspberry Pi OS, membership of the
  `video` group (otherwise `open()` rejects with `systemCode: 'EACCES'`).
- Nothing else may hold the adapter in exclusive mode: stop `cec-client`,
  Kodi or other CEC software first.

Prebuilt binaries, all in the one package (about 2 MB to download,
4 MB installed): Linux x64, arm64 and 32-bit ARM (armv7, `gnueabihf`:
32-bit Raspberry Pi OS) with glibc 2.17 or later, Linux x64 and arm64 with
musl (Alpine), and macOS. The loader picks the right one at run time
(glibc or musl, arm or arm64), so the package works the same with npm,
pnpm, yarn, offline mirrors and `--omit=optional`.

**Linux only at runtime.** On macOS (and any other platform) the package
installs and imports normally, so you can develop and type-check your app
on a Mac, but `CecDevice.open()` rejects with `ERR_CEC_UNSUPPORTED`.

## Development

You need Rust (stable) and Node.js 22+.

```sh
npm install
npm run build              # release native binding (native/) and TypeScript (dist/)
npm run build:native:test  # the test binding (build/test/), see below
npm test                   # unit tests
npm run lint && npm run typecheck
```

The unit tests run the whole stack, TypeScript wrapper, native binding,
device thread and the Rust crate's protocol logic, against a mock CEC
transport. That transport lives behind the Rust feature `test-helpers`,
which only the test binding (`build/test/`) is built with; the tests point
the napi-rs loader at it with `NAPI_RS_NATIVE_LIBRARY_PATH`. Published
binaries don't contain it. They run on macOS too.

`lib/keys.ts` (`KEY_CODES`, `KEY_NAMES`) is generated from the Rust
crate's key table (`Key::ALL`), which the test binding exports as
`keyNames()`: after a cec-playback upgrade, run
`npm run build:native:test && npm run gen:keys`. CI fails if the
committed file differs (`node scripts/gen-keys.mjs --check`).

## Testing against vivid

The kernel's `vivid` test driver emulates HDMI inputs and outputs with
working CEC adapters, wired together like a TV and a player on one HDMI
cable. `test/vivid/` uses that: a small TV emulator (`VividTv` in the test
binding, raw ioctls with the kernel ABI from cec-playback's `abi`
feature, ported from the Rust crate's tests) claims the TV
address on vivid's HDMI input, and `CecDevice` runs on the output, exactly
as it would on a Raspberry Pi. The tests cover the address claim and
`connected`, the TV's queries (OSD name, power status, menu status,
physical address), remote keys, One Touch Play and `wakeTV`, `standbyTV()`
(without a `standby` event of its own), standby from the TV, Set Stream
Path / Routing Change / Active Source, the volume keys (to the TV, and to
an audio system the emulator claims as a second logical address), the
async iterator, `close()` releasing the adapter, hotplug, and the TV
brands: the emulator claims with a vendor ID, and the tests check that
the device learns it, Toshiba's keys, LG's SimpLink handshake,
Panasonic's capabilities, no answer for a Samsung, and `matchTvVendor`
re-claiming with LG's vendor ID without a disconnect (the playback
adapter is put back at address 4 with no vendor ID afterwards).

They are skipped unless these are set:

| Variable | What it is |
| --- | --- |
| `CEC_TEST_TV` | The CEC node of vivid's HDMI input (the TV), e.g. `/dev/cec0`. |
| `CEC_TEST_PLAYBACK` | The CEC node of vivid's HDMI output (the device under test), e.g. `/dev/cec1`. |
| `CEC_TEST_VIDEO` | Optional, for the hotplug tests: the HDMI input's capture node, e.g. `/dev/video0`. |
| `CEC_TEST_CONNECT` | With `CEC_TEST_VIDEO`: the value of its `..._is_connected_to` control that connects the output (`1` is "None"). |
| `CEC_TEST_CTRL` | Optional: that control's id, if not `0x00f0f071` (vivid's first HDMI input). |
| `CEC_TEST_REQUIRE` | Fail instead of skipping when the first two are unset (for CI). |

On a Linux host (vivid comes with `linux-modules-extra` on Ubuntu up to
24.04 and in the base modules from 26.04; you also need `v4l-utils`):

```sh
eval "$(sudo VIVID_CHMOD=1 scripts/vivid-setup.sh)"   # load vivid, connect the pair, print the variables
npm run build:ts && npm run build:native:test
npm run test:vivid
```

From macOS, or to keep the tests in a container, load vivid in the
container host (for example the podman machine VM) and run
`scripts/test-vivid.sh`. It compiles the TypeScript on the host, then, in
a `rust:1` container with the device nodes passed through, builds the test
binding with cargo and runs the tests with Node.js (downloaded once from
nodejs.org into a named volume; nothing is fetched from npm in the
container):

```sh
CEC_TEST_TV=/dev/cec0 CEC_TEST_PLAYBACK=/dev/cec1 \
CEC_TEST_VIDEO=/dev/video0 CEC_TEST_CONNECT=2 scripts/test-vivid.sh
```

`CONTAINER_ARGS` adds options to the container engine, e.g.
`CONTAINER_ARGS="-v $PWD/../cec-rs:/cec-rs"` to test against a local
cec-playback checkout through a `[patch.crates-io]` path of `../cec-rs`.

The hotplug tests unplug and replug the pair and leave it connected. CI
runs the same tests on `ubuntu-latest` (the `vivid` workflow).

## Publishing

`.github/workflows/publish.yml` runs when a GitHub release is published.
It builds the binding for the seven targets, loads each binary on its
platform (an older glibc, musl and 32-bit ARM in containers), puts them
all in `native/` next to the napi-rs loader, and publishes the single
package `cec-playback` (no per-platform packages or optionalDependencies).
Running the workflow by hand (`workflow_dispatch`) does everything with
`npm publish --dry-run`.

It publishes with npm Trusted Publishing (OIDC, no stored token; npm adds
provenance). A trusted publisher can only be configured on a package that
already exists, so the first release is bootstrapped with a token:

1. Add an npm automation token as the `NPM_TOKEN` repository secret and
   publish the first release; the workflow uses the token (with
   `--provenance`) whenever that secret is set.
2. On npmjs.com, add a trusted publisher to `cec-playback`: repository
   `richardwooding/cec-node`, workflow `publish.yml`, environment `npm`.
3. Delete the `NPM_TOKEN` secret (and revoke the token). Later releases
   publish through OIDC.

## Status

v0.x: the API may still change. The protocol logic is the Rust crate's
(ported from, and tested like, the Go package, which was tested on a
Raspberry Pi 4 with a Skyworth TV); these bindings are tested with a mock
transport and against the kernel CEC framework through vivid's virtual
adapters (above). They have **not yet been run against real CEC
hardware**. Reports from TVs and adapters are welcome.

## Licence

MIT
