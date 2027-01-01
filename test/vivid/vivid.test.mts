// Integration tests against real kernel CEC adapters: the vivid test
// driver's virtual HDMI input (acting as the TV, 0.0.0.0) wired to its HDMI
// output (the device under test, 1.0.0.0). See "Testing against vivid" in
// the README. The TV is the test binding's VividTv (raw ioctls, ported from
// cec-rs's src/vivid_tests.rs).
//
// Skipped unless CEC_TEST_TV and CEC_TEST_PLAYBACK name the two CEC nodes
// (CEC_TEST_REQUIRE=1 makes that a failure, for CI). The hotplug tests also
// need CEC_TEST_VIDEO (the input's capture node) and CEC_TEST_CONNECT (the
// value of its is_connected_to control that connects the output);
// CEC_TEST_CTRL overrides the control id (default 0x00f0f071).
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'

import {
  AUDIO_SYSTEM,
  BROADCAST,
  cec,
  type CecDevice,
  frame,
  Op,
  PLAYBACK,
  Recorder,
  testBinding,
  TV,
  type VividTv,
  waitFor,
} from '../helpers.mts'

const { CecDevice: Device, KEY_CODES, readPhysAddr, VENDOR_LG, VENDOR_PANASONIC, VENDOR_SAMSUNG, VENDOR_TOSHIBA } = cec

const env = process.env
const tvPath = env.CEC_TEST_TV
const playbackPath = env.CEC_TEST_PLAYBACK
const hotplug =
  env.CEC_TEST_VIDEO && env.CEC_TEST_CONNECT
    ? { video: env.CEC_TEST_VIDEO, ctrl: Number(env.CEC_TEST_CTRL ?? 0x00f0f071), connect: Number(env.CEC_TEST_CONNECT) }
    : undefined
const DISCONNECT = 1
/** How long to wait for anything that should happen "now": the bus is slow (~100 ms a frame). */
const TIMEOUT = 5000
const ADAPTER_OSD_NAME = 'vivid adapter'

if (!tvPath || !playbackPath) {
  if (env.CEC_TEST_REQUIRE) throw new Error('CEC_TEST_REQUIRE is set but CEC_TEST_TV/CEC_TEST_PLAYBACK are not')
}
const skip = !tvPath || !playbackPath ? 'set CEC_TEST_TV and CEC_TEST_PLAYBACK to run' : false
const skipHotplug = skip || (!hotplug ? 'set CEC_TEST_VIDEO and CEC_TEST_CONNECT to run' : false)

function setConnected(value: number) {
  if (!hotplug) return
  const set = testBinding.vividSetControl
  if (!set) throw new Error('test binding has no vividSetControl (not built on Linux?)')
  set(hotplug.video, hotplug.ctrl, value)
}

/** The TV side, with helpers modelled on cec-rs's vivid tests. */
class Tv {
  readonly tv: VividTv
  constructor(tv: VividTv) {
    this.tv = tv
  }

  /**
   * With `audioSystem`, the TV adapter also claims logical address 5 as an
   * audio system. With `vendorId`, it claims with that vendor ID, which
   * its kernel then reports in `<Device Vendor ID>` (default: none).
   */
  static async open(audioSystem = false, vendorId?: number): Promise<Tv> {
    const open = testBinding.VividTv?.open
    if (!open) throw new Error('test binding has no VividTv (not built on Linux?)')
    return new Tv(await open(tvPath!, audioSystem, vendorId))
  }

  async send(op: number, to: number, ...operands: number[]) {
    await this.sendFrom(TV, op, to, ...operands)
  }

  async sendFrom(from: number, op: number, to: number, ...operands: number[]) {
    const f = frame(from, to, op, ...operands)
    assert.ok(await this.tv.transmit(f), `TV: ${hex(f)} was not acked`)
  }

  /** Waits for a message with opcode `op` from `from` to `to`, skipping anything else. */
  async expect(from: number, to: number, op: number): Promise<number[]> {
    const deadline = Date.now() + TIMEOUT
    const skipped: string[] = []
    for (;;) {
      const left = deadline - Date.now()
      const m = left > 0 ? await this.tv.recv(left) : null
      if (!m) throw new Error(`TV: no opcode 0x${op.toString(16)} ${from}->${to} within ${TIMEOUT} ms; saw ${skipped}`)
      if (m[0] === ((from << 4) | to) && m[1] === op) return m.slice(2)
      skipped.push(hex(m))
    }
  }

  /** Waits for a message that satisfies `pred`, skipping anything else. */
  async expectWhere(what: string, pred: (m: number[]) => boolean): Promise<number[]> {
    const deadline = Date.now() + TIMEOUT
    const skipped: string[] = []
    for (;;) {
      const left = deadline - Date.now()
      const m = left > 0 ? await this.tv.recv(left) : null
      if (!m) throw new Error(`TV: no ${what} within ${TIMEOUT} ms; saw ${skipped}`)
      if (pred(m)) return m
      skipped.push(hex(m))
    }
  }

  /** Discards whatever has arrived so far. */
  async drain() {
    while (await this.tv.recv(0)) {
      /* discard */
    }
  }

  /** Waits until the device (at `at`, default 4) has handled everything sent before now. */
  async sync(at = PLAYBACK) {
    await this.drain()
    await this.send(Op.GiveDevicePowerStatus, at)
    await this.expect(at, TV, Op.ReportPowerStatus)
  }

  close() {
    this.tv.close()
  }
}

const hex = (f: number[]) => f.map((b) => b.toString(16).padStart(2, '0')).join(':')

interface Bench {
  tv: Tv
  device: CecDevice
  rec: Recorder
}

const cleanup: Array<() => unknown> = []

async function start(options: { osdName?: string; wakeTV?: boolean } = {}): Promise<Bench> {
  const tv = await Tv.open()
  cleanup.push(() => tv.close())
  const device = await Device.open({ path: playbackPath!, osdName: ADAPTER_OSD_NAME, ...options })
  cleanup.push(() => device.close())
  const rec = new Recorder(device)
  await rec.waitFor('connected', TIMEOUT)
  await tv.drain()
  return { tv, device, rec }
}

/** Asserts that the next events (from now, after clearing) are exactly `names`. */
async function nextEvents(rec: Recorder, names: string[]) {
  await rec.waitCount(names.length, TIMEOUT)
  assert.deepEqual(rec.names(), names)
}

describe('vivid', { skip, concurrency: false }, () => {
  beforeEach(() => {
    // A failed hotplug test could have left the output unplugged.
    if (hotplug) setConnected(hotplug.connect)
  })
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn()
    if (hotplug) setConnected(hotplug.connect)
  })

  test('claims a playback address and reports connected', async () => {
    const { device } = await start()
    assert.equal(device.connected, true)
    assert.equal(device.physicalAddress, '1.0.0.0')
    assert.equal(device.logicalAddress, PLAYBACK)
    assert.equal(device.osdName, ADAPTER_OSD_NAME)
  })

  test('answers the TV: OSD name (from the adapter), power, menu, physical address', async () => {
    const { tv } = await start()
    // The kernel answers <Give OSD Name> itself with the adapter's name, and
    // doesn't pass the query on: exactly one reply.
    await tv.send(Op.GiveOsdName, PLAYBACK)
    await tv.send(Op.GiveDevicePowerStatus, PLAYBACK)
    const names: string[] = []
    for (;;) {
      const m = await tv.tv.recv(TIMEOUT)
      assert.ok(m, 'no <Report Power Status>')
      if (m[0]! >> 4 !== PLAYBACK) continue
      if (m[1] === Op.SetOsdName) names.push(Buffer.from(m.slice(2)).toString())
      if (m[1] === Op.ReportPowerStatus) {
        assert.deepEqual(m.slice(2), [0x00], 'power status: on')
        break
      }
    }
    assert.deepEqual(names, [ADAPTER_OSD_NAME])

    await tv.send(Op.MenuRequest, PLAYBACK, 0x02)
    assert.deepEqual(await tv.expect(PLAYBACK, TV, Op.MenuStatus), [0x00], 'menu: activated')

    await tv.send(Op.GivePhysicalAddr, PLAYBACK)
    assert.deepEqual(await tv.expect(PLAYBACK, BROADCAST, Op.ReportPhysicalAddr), [0x10, 0x00, 0x04])
  })

  test('remote keys', async () => {
    const { tv, rec } = await start()
    rec.clear()
    await tv.send(Op.UserControlPressed, PLAYBACK, KEY_CODES.Up)
    await tv.send(Op.UserControlReleased, PLAYBACK)
    // A different key without a release releases the first.
    await tv.send(Op.UserControlPressed, PLAYBACK, KEY_CODES.Select)
    await tv.send(Op.UserControlPressed, PLAYBACK, KEY_CODES.RootMenu)
    await tv.send(Op.UserControlReleased, PLAYBACK)
    await rec.waitCount(6, TIMEOUT)
    assert.deepEqual(
      rec.events.map((e) => e.arg),
      [
        { key: 'Up', code: 0x01, pressed: true },
        { key: 'Up', code: 0x01, pressed: false },
        { key: 'Select', code: 0x00, pressed: true },
        { key: 'Select', code: 0x00, pressed: false },
        { key: 'RootMenu', code: 0x09, pressed: true },
        { key: 'RootMenu', code: 0x09, pressed: false },
      ],
    )
  })

  test('oneTouchPlay, then standbyTV without a standby event of our own', async () => {
    const { tv, device, rec } = await start()
    rec.clear()
    device.oneTouchPlay()
    await tv.expect(PLAYBACK, TV, Op.ImageViewOn)
    assert.deepEqual(await tv.expect(PLAYBACK, BROADCAST, Op.ActiveSource), [0x10, 0x00])
    await nextEvents(rec, ['activeSource'])
    assert.equal(device.active, true)

    rec.clear()
    device.standbyTV()
    await tv.expect(PLAYBACK, TV, Op.Standby)
    // The kernel reports the result of our own <Standby> on the receive
    // queue; it must not come back as a standby event.
    await tv.sync()
    assert.deepEqual(rec.names(), [], 'standbyTV produced events')
    assert.equal(device.active, true)
  })

  test('wakeTV: One Touch Play on connect', async () => {
    const tv = await Tv.open()
    cleanup.push(() => tv.close())
    const device = await Device.open({ path: playbackPath!, osdName: ADAPTER_OSD_NAME, wakeTV: true })
    cleanup.push(() => device.close())
    const rec = new Recorder(device)
    await tv.expect(PLAYBACK, TV, Op.ImageViewOn)
    assert.deepEqual(await tv.expect(PLAYBACK, BROADCAST, Op.ActiveSource), [0x10, 0x00])
    await rec.waitFor('activeSource', TIMEOUT)
    assert.deepEqual(rec.names(), ['connected', 'activeSource'])
  })

  /** Expects the pressed/released pair a volume method sends. */
  async function expectVolumeKey(tv: Tv, to: number, key: number) {
    assert.deepEqual(await tv.expect(PLAYBACK, to, Op.UserControlPressed), [key])
    assert.deepEqual(await tv.expect(PLAYBACK, to, Op.UserControlReleased), [])
  }

  test('volume keys reach the TV when there is no audio system', async () => {
    const { tv, device, rec } = await start()
    rec.clear()
    assert.equal(device.audioSystemPresent, false)
    device.volumeUp()
    await expectVolumeKey(tv, TV, KEY_CODES.VolumeUp)
    device.volumeDown()
    await expectVolumeKey(tv, TV, KEY_CODES.VolumeDown)
    device.mute()
    await expectVolumeKey(tv, TV, KEY_CODES.Mute)
    // The kernel echoes our own frames; they must not become key events.
    await tv.sync()
    assert.deepEqual(rec.names(), [], 'volume keys produced events')
  })

  test('volume keys reach an audio system that answers on connect', async () => {
    // The TV adapter also claims address 5 as an audio system.
    const tv = await Tv.open(true)
    cleanup.push(() => tv.close())
    const device = await Device.open({ path: playbackPath!, osdName: ADAPTER_OSD_NAME })
    cleanup.push(() => device.close())
    await new Recorder(device).waitFor('connected', TIMEOUT)
    await tv.expect(PLAYBACK, AUDIO_SYSTEM, Op.GiveSystemAudioModeStatus)
    await tv.sendFrom(AUDIO_SYSTEM, Op.SystemAudioModeStatus, PLAYBACK, 0x01)
    await tv.sync()
    assert.equal(device.audioSystemPresent, true)
    device.volumeUp()
    await expectVolumeKey(tv, AUDIO_SYSTEM, KEY_CODES.VolumeUp)
    device.mute()
    await expectVolumeKey(tv, AUDIO_SYSTEM, KEY_CODES.Mute)
  })

  test('standby from the TV, directed and broadcast', async () => {
    const { tv, rec } = await start()
    rec.clear()
    await tv.send(Op.Standby, PLAYBACK)
    await tv.send(Op.Standby, BROADCAST)
    await nextEvents(rec, ['standby', 'standby'])
  })

  test('active source tracking', async () => {
    const { tv, device, rec } = await start()
    rec.clear()
    await tv.send(Op.SetStreamPath, BROADCAST, 0x10, 0x00)
    await rec.waitFor('activeSource', TIMEOUT)
    assert.deepEqual(await tv.expect(PLAYBACK, BROADCAST, Op.ActiveSource), [0x10, 0x00])
    assert.equal(device.active, true)

    await tv.send(Op.ActiveSource, BROADCAST, 0x20, 0x00)
    await tv.send(Op.RoutingChange, BROADCAST, 0x20, 0x00, 0x10, 0x00)
    await tv.send(Op.RoutingChange, BROADCAST, 0x10, 0x00, 0x30, 0x00)
    await nextEvents(rec, ['activeSource', 'inactiveSource', 'activeSource', 'inactiveSource'])
    assert.equal(device.active, false)

    // <Request Active Source> is only answered while active.
    await tv.drain()
    await tv.send(Op.SetStreamPath, BROADCAST, 0x10, 0x00)
    await tv.expect(PLAYBACK, BROADCAST, Op.ActiveSource)
    await tv.send(Op.RequestActiveSource, BROADCAST)
    assert.deepEqual(await tv.expect(PLAYBACK, BROADCAST, Op.ActiveSource), [0x10, 0x00])
  })

  test('events() as an async iterator', async () => {
    const { tv, device } = await start()
    const it = device.events()
    await tv.send(Op.UserControlPressed, PLAYBACK, KEY_CODES.Play)
    await tv.send(Op.UserControlReleased, PLAYBACK)
    assert.deepEqual((await it.next()).value, { type: 'key', key: 'Play', code: 0x44, pressed: true })
    assert.deepEqual((await it.next()).value, { type: 'key', key: 'Play', code: 0x44, pressed: false })
    await it.return!()
  })

  test('close stops within ~250 ms and releases the adapter', async () => {
    const { device, rec } = await start()
    const t0 = performance.now()
    await device.close()
    const took = performance.now() - t0
    assert.ok(took < 600, `close took ${took.toFixed(0)} ms`)
    assert.ok(rec.names().includes('close'))
    // The fd is closed: the adapter can be opened and claimed again.
    const again = await Device.open({ path: playbackPath!, osdName: ADAPTER_OSD_NAME })
    cleanup.push(() => again.close())
    await new Recorder(again).waitFor('connected', TIMEOUT)
    assert.equal(again.logicalAddress, PLAYBACK)
  })

  test('hotplug: disconnected and connected', { skip: skipHotplug }, async () => {
    const { device, rec } = await start()
    rec.clear()
    setConnected(DISCONNECT)
    await rec.waitFor('disconnected', TIMEOUT)
    assert.equal(device.connected, false)
    assert.equal(device.physicalAddress, null)
    assert.equal(await readPhysAddr(playbackPath!), null, 'readPhysAddr while unplugged')
    setConnected(hotplug!.connect)
    await rec.waitFor('connected', TIMEOUT)
    assert.deepEqual(rec.names(), ['disconnected', 'connected'])
    assert.equal(device.physicalAddress, '1.0.0.0')
    assert.equal(device.logicalAddress, PLAYBACK)
    assert.equal(await readPhysAddr(playbackPath!), '1.0.0.0')
  })

  // The unplugged case is in the hotplug test, which waits for the link to
  // settle after replugging.
  test('readPhysAddr reads both sides without claiming anything', async () => {
    const tv = await Tv.open()
    cleanup.push(() => tv.close())
    // Earlier tests leave the playback adapter with an address claimed.
    testBinding.vividClearLogAddrs!(playbackPath!)
    assert.equal(testBinding.vividLogAddrMask!(playbackPath!), 0)
    assert.equal(await readPhysAddr(tvPath!), '0.0.0.0')
    assert.equal(await readPhysAddr(playbackPath!), '1.0.0.0')
    assert.equal(testBinding.vividLogAddrMask!(playbackPath!), 0, 'readPhysAddr claimed a logical address')
  })

  test('open while unplugged, connected once plugged in', { skip: skipHotplug }, async () => {
    setConnected(DISCONNECT)
    const device = await Device.open({ path: playbackPath!, osdName: ADAPTER_OSD_NAME })
    cleanup.push(() => device.close())
    const rec = new Recorder(device)
    assert.equal(device.physicalAddress, null)
    setConnected(hotplug!.connect)
    await rec.waitFor('connected', TIMEOUT)
    assert.equal(device.physicalAddress, '1.0.0.0')
  })

  describe('TV brands', () => {
    /** Claims the TV address again with no vendor ID once the test is done (after the TV is closed). */
    function restoreTv() {
      cleanup.push(async () => (await Tv.open()).close())
    }

    /** A TV that reports `vendorId`, and a connected device. */
    async function startVendor(vendorId: number, options: { matchTvVendor?: boolean } = {}): Promise<Bench> {
      restoreTv()
      const tv = await Tv.open(false, vendorId)
      cleanup.push(() => tv.close())
      const device = await Device.open({ path: playbackPath!, osdName: ADAPTER_OSD_NAME, ...options })
      cleanup.push(() => device.close())
      const rec = new Recorder(device)
      await rec.waitFor('connected', TIMEOUT)
      await tv.drain()
      return { tv, device, rec }
    }

    async function waitTvVendor(device: CecDevice, v: number) {
      await waitFor(() => device.tvVendorId === v, TIMEOUT, `TV vendor ${v.toString(16)} (have ${device.tvVendorId})`)
    }

    test('the device learns the TV vendor on connect', async () => {
      const { tv, device } = await startVendor(VENDOR_LG)
      await waitTvVendor(device, VENDOR_LG)
      await tv.sync()
    })

    test('a TV without a vendor ID: stays unknown', async () => {
      const { tv, device } = await start()
      // The query and the TV kernel's Feature Abort are both done by the
      // time a second round trip completes.
      await tv.sync()
      await tv.sync()
      assert.equal(device.tvVendorId, null)
    })

    test('Toshiba: Top Menu and DVD Menu', async () => {
      const { tv, rec } = await startVendor(VENDOR_TOSHIBA)
      rec.clear()
      for (const code of [0x10, 0x11]) {
        await tv.send(Op.VendorCommandWithId, PLAYBACK, 0x00, 0x00, 0x39, 0x44, code)
        await tv.send(Op.VendorCommandWithId, PLAYBACK, 0x00, 0x00, 0x39, 0x45)
      }
      await rec.waitCount(4, TIMEOUT)
      assert.deepEqual(
        rec.events.map((e) => e.arg),
        [
          { key: 'MediaTopMenu', code: 0x10, pressed: true },
          { key: 'MediaTopMenu', code: 0x10, pressed: false },
          { key: 'MediaContextMenu', code: 0x11, pressed: true },
          { key: 'MediaContextMenu', code: 0x11, pressed: false },
        ],
      )
    })

    test('LG: SimpLink init, connect and power on', async () => {
      const { tv, device, rec } = await startVendor(VENDOR_LG)
      await waitTvVendor(device, VENDOR_LG)
      rec.clear()
      await tv.send(Op.VendorCommand, PLAYBACK, 0x01)
      assert.deepEqual(await tv.expect(PLAYBACK, TV, Op.VendorCommand), [0x02, 0x05], 'SimpLink init ack')
      await tv.send(Op.VendorCommand, PLAYBACK, 0x04, 0x01)
      assert.deepEqual(await tv.expect(PLAYBACK, TV, Op.VendorCommand), [0x05, 0x01], 'SimpLink device mode')
      await tv.send(Op.VendorCommand, PLAYBACK, 0x03, 0x00)
      assert.deepEqual(await tv.expect(PLAYBACK, BROADCAST, Op.ActiveSource), [0x10, 0x00], 'Active Source after power on')
      await rec.waitFor('activeSource', TIMEOUT)
      assert.equal(device.active, true)
    })

    test('Panasonic: capabilities on request and on power-up', async () => {
      const { tv, device } = await startVendor(VENDOR_PANASONIC)
      await waitTvVendor(device, VENDOR_PANASONIC)
      const caps = [0x10, 0x02, 0xff, 0xff, 0x00, 0x05, 0x05, 0x45, 0x55, 0x5c, 0x58, 0x32]
      await tv.send(Op.VendorCommand, PLAYBACK, 0x10, 0x01, 0x05)
      assert.deepEqual(await tv.expect(PLAYBACK, TV, Op.VendorCommand), caps, 'Panasonic capabilities')
      await tv.send(Op.VendorCommandWithId, BROADCAST, 0x00, 0x80, 0x45, 0x20, 0x00)
      assert.deepEqual(await tv.expect(PLAYBACK, TV, Op.VendorCommand), caps, 'Panasonic capabilities after power-up')
    })

    test('a Samsung TV gets no answer to LG or Panasonic vendor commands', async () => {
      const { tv, device } = await startVendor(VENDOR_SAMSUNG)
      await waitTvVendor(device, VENDOR_SAMSUNG)
      await tv.drain()
      await tv.send(Op.VendorCommand, PLAYBACK, 0x01)
      await tv.send(Op.VendorCommand, PLAYBACK, 0x10, 0x01, 0x05)
      await tv.send(Op.GiveDevicePowerStatus, PLAYBACK)
      await tv.expectWhere('<Report Power Status> (sync)', (m) => {
        const fromUs = m[0]! >> 4 === PLAYBACK
        if (fromUs && (m[1] === Op.VendorCommand || m[1] === Op.FeatureAbort)) {
          throw new Error(`answered a vendor command for a Samsung TV: ${hex(m)}`)
        }
        return fromUs && m[1] === Op.ReportPowerStatus
      })
    })

    // The re-claim can move the device to logical address 8; the cleanup
    // puts the playback adapter back at 4 with no vendor ID (Go's
    // restorePlayback) after the device closes and before the TV drops
    // its vendor ID.
    test('matchTvVendor: re-claims with the LG vendor ID without a disconnect', async () => {
      restoreTv()
      cleanup.push(() => testBinding.vividRestorePlayback!(playbackPath!, ADAPTER_OSD_NAME))
      const tv = await Tv.open(false, VENDOR_LG)
      cleanup.push(() => tv.close())
      const device = await Device.open({ path: playbackPath!, osdName: ADAPTER_OSD_NAME, matchTvVendor: true })
      cleanup.push(() => device.close())
      const rec = new Recorder(device)

      // The kernel broadcasts <Device Vendor ID> once it has claimed the
      // address again.
      const m = await tv.expectWhere(
        '<Device Vendor ID> 00:e0:91 from the playback device',
        (m) => m[0]! >> 4 !== TV && (m[0]! & 0x0f) === BROADCAST && m[1] === Op.DeviceVendorId && hex(m.slice(2)) === '00:e0:91',
      )
      const at = m[0]! >> 4
      const la = testBinding.vividLogAddrs!(playbackPath!)
      assert.deepEqual(la, { vendorId: VENDOR_LG, numLogAddrs: 1, logAddr: at }, 'playback log addrs')

      // The device carries on at its (possibly new) address.
      await waitFor(() => device.logicalAddress === at, TIMEOUT, `logical address ${at} (have ${device.logicalAddress})`)
      await tv.sync(at)
      assert.deepEqual(
        rec.names().filter((n) => n === 'connected' || n === 'disconnected'),
        ['connected'],
        're-claim reported a connection change',
      )
      assert.equal(device.tvVendorId, VENDOR_LG)
      // And the LG handshake now reaches it.
      await tv.send(Op.VendorCommand, at, 0x01)
      assert.deepEqual(await tv.expect(at, TV, Op.VendorCommand), [0x02, 0x05], 'SimpLink init ack')
    })
  })
})
