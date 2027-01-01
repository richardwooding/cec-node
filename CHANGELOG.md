# Changelog

All notable changes to this package. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package
follows [Semantic Versioning](https://semver.org/) (0.x: minor versions may
break the API).

## [Unreleased]

## [0.1.4]

### Added

- `readPhysAddr(path)`: resolves a CEC device node's physical address
  (`'1.0.0.0'`, or `null` when no TV is connected to that HDMI port)
  without opening a `CecDevice`, so nothing is claimed or sent. It tells
  which port of a board with several (a Raspberry Pi 4 has two) the TV is
  on. Rejects with `ERR_CEC_IO` (with `errno`, `systemCode` and `syscall`)
  or `ERR_CEC_UNSUPPORTED`. Backed by cec-playback's `read_phys_addr`; a
  port of the Go library's `ReadPhysAddr`.

### Changed

- Requires cec-playback 0.2.1, which provides `read_phys_addr`.

## [0.1.3]

### Added

- Volume: `device.volumeUp()`, `device.volumeDown()` and `device.mute()`
  press and release the volume keys (`<User Control Pressed>` then
  `<User Control Released>`). They go to the audio system (logical
  address 5) if one has been seen on the bus, otherwise to the TV. The
  `volumeTarget` open option (`'auto'`, the default, `'tv'` or
  `'audioSystem'`) overrides that. Follows the CEC specification; not yet
  tried against a real TV or soundbar.
- `device.audioSystemPresent`: whether a message from logical address 5
  has been received since the HDMI link came up. On connect the device
  now sends `<Give System Audio Mode Status>` to address 5 to find out.
- The `VolumeTarget` type.

### Changed

- Requires cec-playback 0.2.0, which provides the volume support.

## [0.1.2]

- Uses cec-playback 0.1.2's `abi` module, `Key::ALL` (`lib/keys.ts` is
  generated from it) and `Device::state`.

## [0.1.1]

First release: Node.js bindings (napi-rs) for the cec-playback crate.

[Unreleased]: https://github.com/richardwooding/cec-node/compare/v0.1.4...HEAD
[0.1.4]: https://github.com/richardwooding/cec-node/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/richardwooding/cec-node/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/richardwooding/cec-node/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/richardwooding/cec-node/releases/tag/v0.1.1
