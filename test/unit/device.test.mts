// Unit tests: the whole stack (TypeScript wrapper, napi binding, device
// thread, cec-playback's Device) against a scripted MockBus transport.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { afterEach, describe, test } from 'node:test'

import {
  AUDIO_SYSTEM,
  BROADCAST,
  cec,
  frame,
  nativePath,
  Op,
  PLAYBACK,
  Recorder,
  sleep,
  testBinding,
  TV,
  type VolumeTarget,
  waitFor,
} from '../helpers.mts'

const {
  CecDevice,
  CecError,
  KEY_CODES,
  KEY_NAMES,
  keyName,
  readPhysAddr,
  VENDOR_LG,
  VENDOR_PANASONIC,
  VENDOR_PHILIPS,
  VENDOR_SAMSUNG,
  VENDOR_TOSHIBA,
} = cec
type Device = import('../helpers.mts').CecDevice

const open: Device[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((d) => d.close()))
})

const GIVE_AUDIO_STATUS = frame(PLAYBACK, AUDIO_SYSTEM, Op.GiveSystemAudioModeStatus)
const GIVE_VENDOR_ID = frame(PLAYBACK, TV, Op.GiveDeviceVendorId)

/**
 * A mock bus and a device opened on it. Once connected, the device asks
 * the audio system for its status and the TV for its vendor ID; `setup`
 * waits for those and (without `wakeTV`, whose frames come first) clears
 * them.
 */
async function setup(
  options: {
    osdName?: string
    wakeTV?: boolean
    volumeTarget?: VolumeTarget
    matchTvVendor?: boolean
    connect?: boolean
  } = {},
) {
  const bus = new testBinding.MockBus()
  const device = await CecDevice.open({ path: bus.path, ...options })
  open.push(device)
  const rec = new Recorder(device)
  if (options.connect !== false) {
    bus.setState(0x1000, PLAYBACK)
    await rec.waitFor('connected')
    await waitFor(() => bus.transmitted().some((f) => f[1] === Op.GiveDeviceVendorId), 2000, 'vendor ID query')
    if (!options.wakeTV) bus.clearTransmitted()
  }
  return { bus, device, rec }
}

/** Waits until the device has transmitted `n` frames and returns them. */
async function transmitted(bus: { transmitted(): number[][] }, n: number) {
  return waitFor(() => (bus.transmitted().length >= n ? bus.transmitted() : null), 2000, `${n} transmitted frames`)
}

/**
 * Waits until the device has processed everything delivered so far: it
 * handles messages in order, so once it answers a fresh power status query
 * it has seen all earlier ones.
 */
async function sync(bus: InstanceType<typeof testBinding.MockBus>) {
  bus.clearTransmitted()
  bus.deliver(frame(TV, PLAYBACK, Op.GiveDevicePowerStatus))
  await waitFor(() => bus.transmitted().some((f) => f[1] === Op.ReportPowerStatus), 2000, 'power status reply')
  bus.clearTransmitted()
}

describe('module', () => {
  test('exports the API from ESM and CJS, sharing one implementation', () => {
    const cjs = createRequire(import.meta.url)('../../dist/index.js')
    assert.equal(cjs.CecDevice, CecDevice)
    assert.equal(cjs.CecError, CecError)
    assert.equal(typeof CecDevice.open, 'function')
  })

  test('key table', () => {
    assert.equal(KEY_CODES.Select, 0x00)
    assert.equal(KEY_CODES.RootMenu, 0x09)
    assert.equal(KEY_CODES['0'], 0x20)
    assert.equal(KEY_CODES.Back, 0x91)
    assert.equal(keyName(0x44), 'Play')
    assert.equal(keyName(0xee), null)
    assert.equal(KEY_NAMES.size, Object.keys(KEY_CODES).length)
  })
})

describe('open', () => {
  test('rejects with ERR_CEC_IO / ENOENT for a missing node', async () => {
    const err = await CecDevice.open({ path: 'mock:999999' }).catch((e: unknown) => e)
    assert.ok(err instanceof CecError)
    assert.equal(err.code, 'ERR_CEC_IO')
    assert.equal(err.errno, 2)
    assert.equal(err.systemCode, 'ENOENT')
    assert.equal(err.syscall, 'open')
    assert.match(err.message, /cec: open: /)
  })

  test('a second open of the same adapter fails (EBUSY)', async () => {
    const { bus } = await setup({ connect: false })
    const err = await CecDevice.open({ path: bus.path }).catch((e: unknown) => e)
    assert.ok(err instanceof CecError)
    assert.equal(err.systemCode, 'EBUSY')
  })

  test(`a real path on ${process.platform}`, async () => {
    const err = await CecDevice.open({ path: '/dev/cec-does-not-exist' }).catch((e: unknown) => e)
    assert.ok(err instanceof CecError)
    if (process.platform === 'linux') {
      assert.equal(err.code, 'ERR_CEC_IO')
      assert.equal(err.systemCode, 'ENOENT')
    } else {
      assert.equal(err.code, 'ERR_CEC_UNSUPPORTED')
      assert.equal(err.message, 'cec: only supported on Linux')
    }
  })

  test('connected, addresses and OSD name', async () => {
    const { device, rec } = await setup({ osdName: 'Living room' })
    assert.deepEqual(rec.names(), ['connected'])
    assert.equal(device.connected, true)
    assert.equal(device.physicalAddress, '1.0.0.0')
    assert.equal(device.logicalAddress, 4)
    assert.equal(device.osdName, 'Living room')
    assert.equal(device.active, false)
    assert.equal(device.closed, false)
  })

  test('not connected until the adapter has addresses', async () => {
    const { device, rec } = await setup({ connect: false })
    await sleep(50)
    assert.deepEqual(rec.names(), [])
    assert.equal(device.connected, false)
    assert.equal(device.physicalAddress, null)
    assert.equal(device.logicalAddress, null)
  })

  test('a device already connected at open reports it to listeners added after the await', async () => {
    const bus = new testBinding.MockBus()
    bus.setState(0x2100, 8)
    const device = await CecDevice.open({ path: bus.path })
    open.push(device)
    const rec = new Recorder(device)
    await rec.waitFor('connected')
    assert.equal(device.physicalAddress, '2.1.0.0')
    assert.equal(device.logicalAddress, 8)
  })

  test('OSD name: default and truncation', async () => {
    const a = await setup({ connect: false })
    assert.equal(a.device.osdName, 'Linux')
    const b = await setup({ osdName: 'Living room TV box', connect: false })
    assert.equal(b.device.osdName, 'Living room TV')
    assert.equal(b.bus.osdName, 'Living room TV')
  })

  test('answers <Give OSD Name>, power status and menu request', async () => {
    const { bus } = await setup({ osdName: 'Kiosk' })
    bus.deliver(frame(TV, PLAYBACK, Op.GiveOsdName))
    bus.deliver(frame(TV, PLAYBACK, Op.GiveDevicePowerStatus))
    bus.deliver(frame(TV, PLAYBACK, Op.MenuRequest, 0x02))
    const sent = await transmitted(bus, 3)
    assert.deepEqual(sent, [
      frame(PLAYBACK, TV, Op.SetOsdName, ...Buffer.from('Kiosk')),
      frame(PLAYBACK, TV, Op.ReportPowerStatus, 0x00),
      frame(PLAYBACK, TV, Op.MenuStatus, 0x00),
    ])
  })

  test('feature-aborts unknown directed opcodes', async () => {
    const { bus } = await setup()
    bus.deliver(frame(TV, PLAYBACK, 0x05))
    assert.deepEqual(await transmitted(bus, 1), [frame(PLAYBACK, TV, Op.FeatureAbort, 0x05, 0x00)])
  })
})

describe('readPhysAddr', () => {
  test('is exported from ESM and CJS', () => {
    const cjs = createRequire(import.meta.url)('../../dist/index.js')
    assert.equal(cjs.readPhysAddr, readPhysAddr)
    assert.equal(typeof readPhysAddr, 'function')
  })

  test(`a missing node on ${process.platform}`, async () => {
    const promise = readPhysAddr('/dev/cec-does-not-exist')
    assert.ok(promise instanceof Promise)
    const err = await promise.catch((e: unknown) => e)
    assert.ok(err instanceof CecError)
    if (process.platform === 'linux') {
      assert.equal(err.code, 'ERR_CEC_IO')
      assert.equal(err.errno, 2)
      assert.equal(err.systemCode, 'ENOENT')
      assert.equal(err.syscall, 'open')
      assert.match(err.message, /^cec: open: /)
    } else {
      assert.equal(err.code, 'ERR_CEC_UNSUPPORTED')
      assert.equal(err.message, 'cec: only supported on Linux')
    }
  })

  test('a node that is not a CEC device', { skip: process.platform !== 'linux' && 'Linux only' }, async () => {
    const err = await readPhysAddr('/dev/null').catch((e: unknown) => e)
    assert.ok(err instanceof CecError)
    assert.equal(err.code, 'ERR_CEC_IO')
    assert.equal(err.systemCode, 'ENOTTY')
    assert.equal(err.syscall, 'read physical address')
    assert.match(err.message, /^cec: read physical address: /)
  })
})

describe('keys', () => {
  test('press and release', async () => {
    const { bus, rec } = await setup()
    rec.clear()
    bus.deliver(frame(TV, PLAYBACK, Op.UserControlPressed, KEY_CODES.Up))
    bus.deliver(frame(TV, PLAYBACK, Op.UserControlReleased))
    await rec.waitCount(2)
    assert.deepEqual(rec.events, [
      { name: 'key', arg: { key: 'Up', code: 1, pressed: true } },
      { name: 'key', arg: { key: 'Up', code: 1, pressed: false } },
    ])
  })

  test('a different key without a release releases the first', async () => {
    const { bus, rec } = await setup()
    rec.clear()
    bus.deliver(frame(TV, PLAYBACK, Op.UserControlPressed, KEY_CODES.Select))
    bus.deliver(frame(TV, PLAYBACK, Op.UserControlPressed, KEY_CODES.Down))
    bus.deliver(frame(TV, PLAYBACK, Op.UserControlReleased))
    await rec.waitCount(4)
    assert.deepEqual(
      rec.events.map((e) => e.arg),
      [
        { key: 'Select', code: 0, pressed: true },
        { key: 'Select', code: 0, pressed: false },
        { key: 'Down', code: 2, pressed: true },
        { key: 'Down', code: 2, pressed: false },
      ],
    )
  })

  test('a code without a name has key null and its code', async () => {
    const { bus, rec } = await setup()
    rec.clear()
    bus.deliver(frame(TV, PLAYBACK, Op.UserControlPressed, 0xee))
    await rec.waitCount(1)
    assert.deepEqual(rec.events[0]?.arg, { key: null, code: 0xee, pressed: true })
  })

  test('KEY_CODES is the native key table (lib/keys.ts is generated from it)', () => {
    // Sorted by code: object keys that look like integers ('0'-'9')
    // enumerate first.
    const ours = Object.entries(KEY_CODES)
      .map(([name, code]) => ({ name, code }))
      .sort((a, b) => a.code - b.code)
    assert.deepEqual(ours, testBinding.keyNames())
  })
})

describe('commands', () => {
  test('oneTouchPlay wakes the TV, announces the active source and emits activeSource', async () => {
    const { bus, device, rec } = await setup()
    rec.clear()
    device.oneTouchPlay()
    assert.deepEqual(await transmitted(bus, 2), [
      frame(PLAYBACK, TV, Op.ImageViewOn),
      frame(PLAYBACK, BROADCAST, Op.ActiveSource, 0x10, 0x00),
    ])
    await rec.waitFor('activeSource')
    assert.equal(device.active, true)
  })

  test('standbyTV sends <Standby> and emits nothing', async () => {
    const { bus, device, rec } = await setup()
    device.oneTouchPlay()
    await rec.waitFor('activeSource')
    bus.clearTransmitted()
    rec.clear()
    device.standbyTV()
    assert.deepEqual(await transmitted(bus, 1), [frame(PLAYBACK, TV, Op.Standby)])
    await sync(bus)
    assert.deepEqual(rec.names(), [])
    assert.equal(device.active, true)
  })

  test('wakeTV: One Touch Play on connect', async () => {
    const { bus, device, rec } = await setup({ wakeTV: true })
    assert.deepEqual(await transmitted(bus, 4), [
      frame(PLAYBACK, TV, Op.ImageViewOn),
      frame(PLAYBACK, BROADCAST, Op.ActiveSource, 0x10, 0x00),
      GIVE_AUDIO_STATUS,
      GIVE_VENDOR_ID,
    ])
    await rec.waitFor('activeSource')
    assert.deepEqual(rec.names(), ['connected', 'activeSource'])
    assert.equal(device.active, true)
  })
})

describe('volume', () => {
  /** The pressed/released pair a volume method sends. */
  const keyFrames = (to: number, key: number) => [
    frame(PLAYBACK, to, Op.UserControlPressed, key),
    frame(PLAYBACK, to, Op.UserControlReleased),
  ]

  test('exact frames for each method, to the TV with no audio system', async () => {
    const { bus, device, rec } = await setup()
    rec.clear()
    assert.equal(device.audioSystemPresent, false)
    device.volumeUp()
    device.volumeDown()
    device.mute()
    assert.deepEqual(await transmitted(bus, 6), [
      ...keyFrames(TV, KEY_CODES.VolumeUp),
      ...keyFrames(TV, KEY_CODES.VolumeDown),
      ...keyFrames(TV, KEY_CODES.Mute),
    ])
    assert.deepEqual(bus.transmitted()[0], [0x40, 0x44, 0x41])
    assert.deepEqual(bus.transmitted()[1], [0x40, 0x45])
    await sync(bus)
    assert.deepEqual(rec.names(), [], 'volume keys produced events')
  })

  test('auto: to the audio system once a message from address 5 arrives', async () => {
    for (const msg of [
      frame(AUDIO_SYSTEM, PLAYBACK, Op.SystemAudioModeStatus, 0x01),
      frame(AUDIO_SYSTEM, BROADCAST, Op.ReportPhysicalAddr, 0x20, 0x00, 0x05),
      frame(AUDIO_SYSTEM, BROADCAST, Op.SetSystemAudioMode, 0x01),
      frame(AUDIO_SYSTEM, BROADCAST, Op.ActiveSource, 0x20, 0x00),
    ]) {
      const { bus, device } = await setup()
      bus.deliver(msg)
      await sync(bus)
      assert.equal(device.audioSystemPresent, true, `after ${msg}`)
      device.mute()
      assert.deepEqual(await transmitted(bus, 2), keyFrames(AUDIO_SYSTEM, KEY_CODES.Mute), `after ${msg}`)
    }
  })

  test('asks the audio system for its status on each connect', async () => {
    const { bus, rec } = await setup({ connect: false })
    bus.setState(0x1000, PLAYBACK)
    await rec.waitFor('connected')
    assert.deepEqual(await transmitted(bus, 2), [GIVE_AUDIO_STATUS, GIVE_VENDOR_ID])
    bus.clearTransmitted()
    bus.setState(0xffff, 15)
    await rec.waitFor('disconnected')
    bus.setState(0x1000, PLAYBACK)
    await rec.waitCount(3)
    assert.deepEqual(await transmitted(bus, 2), [GIVE_AUDIO_STATUS, GIVE_VENDOR_ID])
  })

  test('disconnect forgets the audio system', async () => {
    const { bus, device, rec } = await setup()
    bus.deliver(frame(AUDIO_SYSTEM, PLAYBACK, Op.SystemAudioModeStatus, 0x01))
    await sync(bus)
    assert.equal(device.audioSystemPresent, true)
    rec.clear()
    bus.setState(0xffff, 15)
    await rec.waitFor('disconnected')
    assert.equal(device.audioSystemPresent, false)
    bus.setState(0x1000, PLAYBACK)
    await rec.waitFor('connected')
    await sync(bus)
    device.volumeUp()
    assert.deepEqual(await transmitted(bus, 2), keyFrames(TV, KEY_CODES.VolumeUp))
  })

  test("volumeTarget 'tv' ignores an audio system", async () => {
    const { bus, device } = await setup({ volumeTarget: 'tv' })
    bus.deliver(frame(AUDIO_SYSTEM, PLAYBACK, Op.SystemAudioModeStatus, 0x01))
    await sync(bus)
    assert.equal(device.audioSystemPresent, true)
    device.volumeUp()
    assert.deepEqual(await transmitted(bus, 2), keyFrames(TV, KEY_CODES.VolumeUp))
  })

  test("volumeTarget 'audioSystem' sends to address 5 without having seen one", async () => {
    const { bus, device } = await setup({ volumeTarget: 'audioSystem' })
    assert.equal(device.audioSystemPresent, false)
    device.volumeDown()
    assert.deepEqual(await transmitted(bus, 2), keyFrames(AUDIO_SYSTEM, KEY_CODES.VolumeDown))
  })

  test('an unknown volumeTarget rejects with a TypeError', async () => {
    const bus = new testBinding.MockBus()
    await assert.rejects(
      CecDevice.open({ path: bus.path, volumeTarget: 'soundbar' as VolumeTarget }),
      { name: 'TypeError', message: /volumeTarget/ },
    )
  })

  test('closed: throws ERR_CEC_CLOSED; audioSystemPresent is false', async () => {
    const { device } = await setup()
    await device.close()
    assert.throws(() => device.volumeUp(), { code: 'ERR_CEC_CLOSED' })
    assert.throws(() => device.volumeDown(), { code: 'ERR_CEC_CLOSED' })
    assert.throws(() => device.mute(), { code: 'ERR_CEC_CLOSED' })
    assert.equal(device.audioSystemPresent, false)
  })
})

// Ports of the Go library's vendor_test.go (and cec-rs's tests/vendor.rs),
// through the binding: the quirks themselves live in cec-playback.
describe('TV brands', () => {
  type Bus = InstanceType<typeof testBinding.MockBus>
  const VC = Op.VendorCommand
  const VCID = Op.VendorCommandWithId
  /** The TV's `<Device Vendor ID>` broadcast. */
  const vendorFrame = (v: number) => [0x0f, Op.DeviceVendorId, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]
  const press = (key: string, code: number) => ({ name: 'key', arg: { key, code, pressed: true } })
  const release = (key: string, code: number) => ({ name: 'key', arg: { key, code, pressed: false } })
  const US = [0x10, 0x00]
  const CAPS = [0x10, 0x02, 0xff, 0xff, 0x00, 0x05, 0x05, 0x45, 0x55, 0x5c, 0x58, 0x32]

  /** A connected device whose TV has reported vendor `v` (none if 0), with traffic and events cleared. */
  async function setupVendor(v: number, options: { matchTvVendor?: boolean; wakeTV?: boolean } = {}) {
    const t = await setup(options)
    if (v !== 0) {
      t.bus.deliver(vendorFrame(v))
      await waitFor(() => t.device.tvVendorId === v, 2000, 'TV vendor')
    }
    await sync(t.bus)
    t.rec.clear()
    return t
  }

  /**
   * Delivers raw frames, waits until they are handled, and returns what
   * the device sent meanwhile. The marker is a `<Menu Request>` query,
   * answered with `<Menu Status>`, which no vendor handler sends.
   */
  async function handleAll(bus: Bus, frames: number[][]): Promise<number[][]> {
    bus.clearTransmitted()
    for (const f of frames) bus.deliver(f)
    bus.deliver(frame(TV, PLAYBACK, Op.MenuRequest, 0x02))
    const sent = await waitFor(
      () => {
        const t = bus.transmitted()
        return t.at(-1)?.[1] === Op.MenuStatus ? t.slice(0, -1) : null
      },
      2000,
      'frames handled',
    )
    bus.clearTransmitted()
    // Events reach JS through a queue of their own: let it drain.
    await sleep(20)
    return sent
  }

  test('vendor constants match cec-playback', () => {
    assert.equal(VENDOR_SAMSUNG, 0x0000f0)
    assert.equal(VENDOR_TOSHIBA, 0x000039)
    assert.equal(VENDOR_PHILIPS, 0x00903e)
    assert.equal(VENDOR_LG, 0x00e091)
    assert.equal(VENDOR_PANASONIC, 0x008045)
    assert.deepEqual(testBinding.vendorIds(), { VENDOR_SAMSUNG, VENDOR_TOSHIBA, VENDOR_PHILIPS, VENDOR_LG, VENDOR_PANASONIC })
  })

  test('asks the TV for its vendor ID on connect, after the audio system query', async () => {
    const { bus, rec } = await setup({ connect: false })
    bus.setState(0x1000, PLAYBACK)
    await rec.waitFor('connected')
    assert.deepEqual(await transmitted(bus, 2), [GIVE_AUDIO_STATUS, GIVE_VENDOR_ID])
  })

  test('tvVendorId: only from the TV, forgotten on disconnect', async () => {
    const { bus, device, rec } = await setup()
    assert.equal(device.tvVendorId, null)
    bus.deliver([0x5f, Op.DeviceVendorId, 0x00, 0xe0, 0x91]) // not the TV
    bus.deliver([0x0f, Op.DeviceVendorId, 0x00, 0xe0]) // too short
    assert.deepEqual(await handleAll(bus, []), [])
    assert.equal(device.tvVendorId, null)
    bus.deliver([0x04, Op.DeviceVendorId, 0x00, 0xe0, 0x91]) // the reply to our query
    assert.deepEqual(await handleAll(bus, []), [])
    assert.equal(device.tvVendorId, VENDOR_LG)
    bus.setState(0xffff, 15)
    await rec.waitFor('disconnected')
    assert.equal(device.tvVendorId, null)
    await device.close()
    assert.equal(device.tvVendorId, null, 'closed')
  })

  test('Samsung: <Vendor Remote Button Down/Up> are key presses and releases', async () => {
    // For any TV: no vendor check, as in Go v0.1.5.
    const { bus, rec } = await setupVendor(0)
    assert.deepEqual(
      await handleAll(bus, [
        frame(TV, PLAYBACK, Op.VendorRemoteButtonDown, KEY_CODES.Back),
        frame(TV, PLAYBACK, Op.VendorRemoteButtonUp),
        frame(TV, PLAYBACK, Op.VendorRemoteButtonDown, KEY_CODES.Up),
        frame(TV, PLAYBACK, Op.VendorRemoteButtonDown, KEY_CODES.Down),
        frame(TV, PLAYBACK, Op.UserControlReleased),
      ]),
      [],
      'feature-aborted a vendor remote button',
    )
    await rec.waitCount(6)
    assert.deepEqual(rec.events, [
      press('Back', 0x91),
      release('Back', 0x91),
      press('Up', 0x01),
      release('Up', 0x01),
      press('Down', 0x02),
      release('Down', 0x02),
    ])
  })

  test('Toshiba: Top Menu and DVD Menu vendor commands are keys', async () => {
    const { bus, rec } = await setupVendor(0)
    await handleAll(bus, [
      [0x04, VCID, 0x00, 0x00, 0x39, 0x44, 0x10],
      [0x04, VCID, 0x00, 0x00, 0x39, 0x45],
      [0x04, VCID, 0x00, 0x00, 0x39, 0x44, 0x11],
      [0x04, VCID, 0x00, 0x00, 0x39, 0x45],
    ])
    await rec.waitCount(4)
    assert.deepEqual(rec.events, [
      press('MediaTopMenu', 0x10),
      release('MediaTopMenu', 0x10),
      press('MediaContextMenu', 0x11),
      release('MediaContextMenu', 0x11),
    ])
    rec.clear()
    // Other keys, wrong lengths and other vendors' IDs are ignored, and
    // vendor commands are never feature-aborted.
    const sent = await handleAll(bus, [
      [0x04, VCID, 0x00, 0x00, 0x39, 0x44, 0x01],
      [0x04, VCID, 0x00, 0x00, 0x39, 0x44, 0x10, 0x00],
      [0x04, VCID, 0x00, 0x00, 0x39, 0x44],
      [0x04, VCID, 0x00, 0x00, 0x39],
      [0x04, VCID, 0x00, 0x00, 0xf0, 0x44, 0x10],
      [0x04, VCID, 0x00, 0x80, 0x45, 0x44, 0x10],
    ])
    assert.deepEqual(sent, [])
    assert.deepEqual(rec.events, [])
  })

  test('Philips: a repeat is a release and a new press for navigation keys, dropped for others', async () => {
    const { bus, rec } = await setupVendor(VENDOR_PHILIPS)
    const P = (code: number) => frame(TV, PLAYBACK, Op.UserControlPressed, code)
    const R = frame(TV, PLAYBACK, Op.UserControlReleased)
    for (const name of ['Up', 'LeftDown', '5', 'Blue', 'F5', 'Exit'] as const) {
      const code = KEY_CODES[name]
      await handleAll(bus, [P(code), P(code), R])
      await rec.waitCount(4)
      assert.deepEqual(rec.events, [press(name, code), release(name, code), press(name, code), release(name, code)], name)
      rec.clear()
    }
    for (const name of ['DisplayInfo', 'Play', 'RootMenu', 'Back'] as const) {
      const code = KEY_CODES[name]
      await handleAll(bus, [P(code), P(code), P(code), R])
      await rec.waitCount(2)
      assert.deepEqual(rec.events, [press(name, code), release(name, code)], name)
      rec.clear()
    }
    // After a release the same key is a new press.
    await handleAll(bus, [P(KEY_CODES.Play), R, P(KEY_CODES.Play), R])
    await rec.waitCount(4)
    assert.equal(rec.events.length, 4)
  })

  test('other TVs: a repeated press is another press', async () => {
    for (const v of [0, VENDOR_SAMSUNG, VENDOR_LG]) {
      const { bus, rec } = await setupVendor(v)
      const info = KEY_CODES.DisplayInfo
      await handleAll(bus, [
        frame(TV, PLAYBACK, Op.UserControlPressed, info),
        frame(TV, PLAYBACK, Op.UserControlPressed, info),
        frame(TV, PLAYBACK, Op.UserControlPressed, KEY_CODES.Up),
        frame(TV, PLAYBACK, Op.UserControlPressed, KEY_CODES.Up),
      ])
      await rec.waitCount(5)
      assert.deepEqual(
        rec.events,
        [
          press('DisplayInfo', info),
          press('DisplayInfo', info),
          release('DisplayInfo', info),
          press('Up', 0x01),
          press('Up', 0x01),
        ],
        `vendor ${v.toString(16)}`,
      )
    }
  })

  test('LG: answers the SimpLink handshake and becomes active on power on', async () => {
    const { bus, device, rec } = await setupVendor(VENDOR_LG)
    assert.deepEqual(await handleAll(bus, [[0x04, VC, 0x01]]), [frame(PLAYBACK, TV, VC, 0x02, 0x05)])
    assert.deepEqual(await handleAll(bus, [[0x04, VC, 0x04, 0x01]]), [frame(PLAYBACK, TV, VC, 0x05, 0x01)])
    const on = frame(PLAYBACK, TV, Op.ReportPowerStatus, 0x00)
    assert.deepEqual(await handleAll(bus, [[0x04, VC, 0x0b], [0x04, VC, 0xa0]]), [on, on])
    assert.equal(device.active, false)
    assert.deepEqual(await handleAll(bus, [[0x04, VC, 0x03, 0x00]]), [frame(PLAYBACK, BROADCAST, Op.ActiveSource, ...US)])
    assert.equal(device.active, true)
    await rec.waitFor('activeSource')
    assert.deepEqual(rec.names(), ['activeSource'])
    // Broadcasts, unknown commands, wrong lengths and other initiators are ignored.
    const sent = await handleAll(bus, [
      [0x0f, VC, 0x01],
      [0x0f, VC, 0x04, 0x01],
      [0x0f, VC, 0xa0],
      [0x04, VC, 0x01, 0x00],
      [0x04, VC, 0x04],
      [0x04, VC, 0x42],
      [0x54, VC, 0x01],
    ])
    assert.deepEqual(sent, [])
  })

  test('Panasonic: capabilities on request and on power-up', async () => {
    const caps = frame(PLAYBACK, TV, VC, ...CAPS)
    const active = frame(PLAYBACK, BROADCAST, Op.ActiveSource, ...US)
    const { bus, device, rec } = await setupVendor(VENDOR_PANASONIC)
    assert.deepEqual(await handleAll(bus, [[0x04, VC, 0x10, 0x01, 0x05]]), [caps])
    // Power-up broadcast: capabilities, and Active Source only while active.
    const powerUp = [0x0f, VCID, 0x00, 0x80, 0x45, 0x20, 0x00]
    assert.deepEqual(await handleAll(bus, [powerUp]), [caps])
    device.oneTouchPlay()
    await rec.waitFor('activeSource')
    await sync(bus)
    assert.deepEqual(await handleAll(bus, [powerUp]), [caps, active])
    assert.deepEqual(await handleAll(bus, [[0x04, VC, 0x10, 0x01, 0x03]]), [caps, active])
    const sent = await handleAll(bus, [
      [0x0f, VC, 0x10, 0x01, 0x05], // broadcast
      [0x04, VC, 0x10, 0x01], // short
      [0x04, VC, 0x10, 0x02, 0x05], // not a request
      [0x0f, VCID, 0x00, 0x80, 0x45, 0x20, 0x01], // powered down
      [0x04, VCID, 0x00, 0x80, 0x45, 0x20, 0x00], // not broadcast
      [0x5f, VCID, 0x00, 0x80, 0x45, 0x20, 0x00], // not the TV
      [0x0f, VCID, 0x00, 0xe0, 0x91, 0x20, 0x00], // LG's ID
      [0x54, VC, 0x10, 0x01, 0x05], // not the TV
      [0x04, VC, 0x10, 0x01, 0x05, 0x00], // long
      [0x04, VC, 0x01], // LG init
      [0x04, VC, 0x03, 0x00], // LG power on
      [0x0f, VCID, 0x00, 0x80, 0x45, 0x20, 0x00, 0x00], // long power change: answered
    ])
    assert.deepEqual(sent, [caps, active])
  })

  test('LG and Panasonic replies need the TV to report that vendor', async () => {
    const lg = [
      [0x04, VC, 0x01],
      [0x04, VC, 0x04, 0x01],
      [0x04, VC, 0x03, 0x00],
      [0x04, VC, 0x0b],
      [0x04, VC, 0xa0],
    ]
    const panasonic = [
      [0x04, VC, 0x10, 0x01, 0x05],
      [0x0f, VCID, 0x00, 0x80, 0x45, 0x20, 0x00],
    ]
    const cases: Array<[number, number[][]]> = [
      [0, lg],
      [VENDOR_SAMSUNG, lg],
      [VENDOR_PANASONIC, lg],
      [VENDOR_PHILIPS, lg],
      [0, panasonic],
      [VENDOR_SAMSUNG, panasonic],
      [VENDOR_LG, panasonic],
      [VENDOR_TOSHIBA, panasonic],
    ]
    for (const [tv, frames] of cases) {
      const { bus, device, rec } = await setupVendor(tv)
      assert.deepEqual(await handleAll(bus, frames), [], `TV vendor ${tv.toString(16)}`)
      assert.deepEqual(rec.events, [], `TV vendor ${tv.toString(16)}`)
      assert.equal(device.active, false, `TV vendor ${tv.toString(16)}`)
    }
  })

  test('matchTvVendor: re-claims with the vendor, silently', async () => {
    const { bus, device, rec } = await setupVendor(0, { matchTvVendor: true, wakeTV: true })
    bus.clearTransmitted()
    bus.deliver(vendorFrame(VENDOR_LG))
    await waitFor(() => bus.vendorIdCalls().length === 1, 2000, 'set_vendor_id')
    assert.deepEqual(bus.vendorIdCalls(), [VENDOR_LG])
    // The re-claim drops the address and claims it again (at 8 here): no
    // disconnect, no connect, no second One Touch Play, vendor kept.
    bus.setState(0x1000, 15)
    bus.setState(0x1000, 8)
    bus.deliver(frame(TV, 8, Op.GiveDevicePowerStatus))
    await waitFor(() => bus.transmitted().some((f) => f[1] === Op.ReportPowerStatus), 2000, 'power status reply')
    assert.deepEqual(bus.transmitted(), [frame(8, TV, Op.ReportPowerStatus, 0x00)], 'sent during the re-claim')
    assert.deepEqual(rec.names(), [], 'events during the re-claim')
    assert.equal(device.tvVendorId, VENDOR_LG)
    assert.equal(device.logicalAddress, 8)
    assert.equal(device.connected, true)
    // The kernel broadcasts the same vendor again: no second re-claim.
    bus.deliver(vendorFrame(VENDOR_LG))
    bus.clearTransmitted()
    bus.deliver(frame(TV, 8, Op.GiveDevicePowerStatus))
    await waitFor(() => bus.transmitted().length > 0, 2000, 'power status reply')
    assert.deepEqual(bus.vendorIdCalls(), [VENDOR_LG])
    // A real unplug during a later re-claim is still reported.
    bus.deliver(vendorFrame(VENDOR_PANASONIC))
    await waitFor(() => bus.vendorIdCalls().length === 2, 2000, 'second set_vendor_id')
    bus.setState(0xffff, 15)
    await rec.waitFor('disconnected')
    assert.equal(device.tvVendorId, null)
    // After reconnecting to the LG TV, it is claimed again.
    bus.setState(0x1000, 8)
    await rec.waitFor('connected')
    bus.deliver(vendorFrame(VENDOR_LG))
    await waitFor(() => bus.vendorIdCalls().length === 3, 2000, 'third set_vendor_id')
    assert.deepEqual(bus.vendorIdCalls(), [VENDOR_LG, VENDOR_PANASONIC, VENDOR_LG])
  })

  test('matchTvVendor: only for LG, Panasonic, Toshiba and Philips', async () => {
    for (const v of [VENDOR_LG, VENDOR_PANASONIC, VENDOR_TOSHIBA, VENDOR_PHILIPS]) {
      const { bus } = await setupVendor(v, { matchTvVendor: true })
      assert.deepEqual(bus.vendorIdCalls(), [v], `vendor ${v.toString(16)}`)
    }
    for (const v of [VENDOR_SAMSUNG, 0x080046 /* Sony */, 0x123456]) {
      const { bus } = await setupVendor(v, { matchTvVendor: true })
      assert.deepEqual(bus.vendorIdCalls(), [], `vendor ${v.toString(16)}`)
    }
  })

  test('matchTvVendor: off by default', async () => {
    const { bus } = await setupVendor(VENDOR_LG)
    assert.deepEqual(bus.vendorIdCalls(), [])
    assert.deepEqual(bus.transmitted(), [])
  })

  test('matchTvVendor: a failed re-claim leaves a lost address a disconnect', async () => {
    const { bus, rec } = await setupVendor(0, { matchTvVendor: true })
    bus.setVendorIdFails(true)
    bus.deliver(vendorFrame(VENDOR_LG))
    await waitFor(() => bus.vendorIdCalls().length === 1, 2000, 'set_vendor_id')
    bus.setState(0x1000, 15)
    await rec.waitFor('disconnected')
    assert.deepEqual(rec.names(), ['disconnected'])
    // And it tries again next time.
    bus.setVendorIdFails(false)
    bus.setState(0x1000, PLAYBACK)
    await rec.waitFor('connected')
    bus.deliver(vendorFrame(VENDOR_LG))
    await waitFor(() => bus.vendorIdCalls().length === 2, 2000, 'second set_vendor_id')
  })
})

describe('state events', () => {
  test('standby from the TV, directed and broadcast', async () => {
    const { bus, device, rec } = await setup()
    device.oneTouchPlay()
    await rec.waitFor('activeSource')
    rec.clear()
    bus.deliver(frame(TV, PLAYBACK, Op.Standby))
    bus.deliver(frame(TV, BROADCAST, Op.Standby))
    await rec.waitCount(3)
    assert.deepEqual(rec.names(), ['inactiveSource', 'standby', 'standby'])
    assert.equal(device.active, false)
  })

  test('active source tracking', async () => {
    const { bus, device, rec } = await setup()
    rec.clear()
    bus.deliver(frame(TV, BROADCAST, Op.SetStreamPath, 0x10, 0x00))
    await rec.waitFor('activeSource')
    assert.equal(device.active, true)
    assert.deepEqual(await transmitted(bus, 1), [frame(PLAYBACK, BROADCAST, Op.ActiveSource, 0x10, 0x00)])
    bus.deliver(frame(TV, BROADCAST, Op.ActiveSource, 0x20, 0x00))
    bus.deliver(frame(TV, BROADCAST, Op.RoutingChange, 0x20, 0x00, 0x10, 0x00))
    bus.deliver(frame(TV, BROADCAST, Op.RoutingChange, 0x10, 0x00, 0x30, 0x00))
    await rec.waitCount(4)
    assert.deepEqual(rec.names(), ['activeSource', 'inactiveSource', 'activeSource', 'inactiveSource'])
    assert.equal(device.active, false)
  })

  test('disconnect and reconnect', async () => {
    const { bus, device, rec } = await setup()
    rec.clear()
    bus.setState(0xffff, 15)
    await rec.waitFor('disconnected')
    assert.equal(device.connected, false)
    assert.equal(device.physicalAddress, null)
    bus.setState(0x1000, PLAYBACK)
    await rec.waitFor('connected')
    assert.deepEqual(rec.names(), ['disconnected', 'connected'])
  })
})

describe('close and errors', () => {
  test('close stops the device, emits close once, and is idempotent', async () => {
    const { device, rec } = await setup()
    rec.clear()
    const started = Date.now()
    await device.close()
    assert.ok(Date.now() - started < 1000, 'close took too long')
    assert.deepEqual(rec.names(), ['close'])
    assert.equal(device.closed, true)
    assert.equal(device.active, false)
    assert.equal(device.connected, false)
    await device.close()
    assert.deepEqual(rec.names(), ['close'])
    assert.throws(() => device.oneTouchPlay(), { name: 'CecError', code: 'ERR_CEC_CLOSED' })
    assert.throws(() => device.standbyTV(), { code: 'ERR_CEC_CLOSED' })
  })

  test('an adapter failure emits error, then close', async () => {
    const { bus, device, rec } = await setup()
    rec.clear()
    bus.fail()
    await rec.waitFor('close')
    assert.deepEqual(rec.names(), ['error', 'close'])
    const err = rec.events[0]?.arg
    assert.ok(err instanceof CecError)
    assert.equal(err.code, 'ERR_CEC_DEVICE')
    assert.equal(device.closed, true)
    await device.close()
  })

  // `await using` calls [Symbol.asyncDispose](). The syntax needs Node 24+
  // and the package supports Node 22, so call the protocol directly.
  test('Symbol.asyncDispose closes the device (await using)', async () => {
    const bus = new testBinding.MockBus()
    const device: Device = await CecDevice.open({ path: bus.path })
    assert.equal(device.closed, false)
    await device[Symbol.asyncDispose]()
    assert.equal(device.closed, true)
  })
})

describe('events()', () => {
  test('yields events until close', async () => {
    const { bus, device } = await setup()
    const seen: unknown[] = []
    const loop = (async () => {
      for await (const ev of device) seen.push(ev)
    })()
    bus.deliver(frame(TV, PLAYBACK, Op.UserControlPressed, KEY_CODES.Play))
    bus.deliver(frame(TV, PLAYBACK, Op.UserControlReleased))
    bus.deliver(frame(TV, PLAYBACK, Op.Standby))
    await waitFor(() => seen.length >= 3)
    await device.close()
    await loop
    assert.deepEqual(seen, [
      { type: 'key', key: 'Play', code: 0x44, pressed: true },
      { type: 'key', key: 'Play', code: 0x44, pressed: false },
      { type: 'standby' },
    ])
  })

  test('throws an adapter error', async () => {
    const { bus, device } = await setup()
    const it = device.events()
    bus.fail()
    await assert.rejects(it.next(), { code: 'ERR_CEC_DEVICE' })
    assert.deepEqual(await it.next(), { value: undefined, done: true })
  })

  test('break stops listening without closing the device', async () => {
    const { bus, device } = await setup()
    const listeners = device.listenerCount('standby')
    bus.deliver(frame(TV, PLAYBACK, Op.Standby))
    for await (const ev of device.events()) {
      assert.deepEqual(ev, { type: 'standby' })
      break
    }
    assert.equal(device.closed, false)
    assert.equal(device.listenerCount('standby'), listeners)
  })
})

describe('process lifetime', () => {
  const script = (close: boolean) => `
    const { CecDevice } = require(${JSON.stringify(new URL('../../dist/index.js', import.meta.url).pathname)})
    const { MockBus } = require(${JSON.stringify(nativePath)})
    const bus = new MockBus()
    CecDevice.open({ path: bus.path }).then((d) => { ${close ? 'd.close()' : ''} })
  `
  function run(close: boolean, waitMs: number): Promise<'exited' | 'running'> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script(close)], {
        env: { ...process.env, NAPI_RS_NATIVE_LIBRARY_PATH: nativePath },
        stdio: ['ignore', 'inherit', 'inherit'],
      })
      const timer = setTimeout(() => {
        child.kill()
        resolve('running')
      }, waitMs)
      child.on('error', reject)
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (code === 0 || code === null) resolve('exited')
        else reject(new Error(`child exited with ${code}`))
      })
    })
  }

  test('an open device keeps the process alive', async () => {
    assert.equal(await run(false, 1500), 'running')
  })

  test('a closed device lets the process exit', async () => {
    assert.equal(await run(true, 5000), 'exited')
  })
})
