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

const { CecDevice, CecError, KEY_CODES, KEY_NAMES, keyName, readPhysAddr } = cec
type Device = import('../helpers.mts').CecDevice

const open: Device[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((d) => d.close()))
})

const GIVE_AUDIO_STATUS = frame(PLAYBACK, AUDIO_SYSTEM, Op.GiveSystemAudioModeStatus)

/**
 * A mock bus and a device opened on it. Once connected, the device asks
 * the audio system for its status; `setup` waits for that and (without
 * `wakeTV`, whose frames come first) clears it.
 */
async function setup(
  options: { osdName?: string; wakeTV?: boolean; volumeTarget?: VolumeTarget; connect?: boolean } = {},
) {
  const bus = new testBinding.MockBus()
  const device = await CecDevice.open({ path: bus.path, ...options })
  open.push(device)
  const rec = new Recorder(device)
  if (options.connect !== false) {
    bus.setState(0x1000, PLAYBACK)
    await rec.waitFor('connected')
    await waitFor(() => bus.transmitted().some((f) => f[1] === Op.GiveSystemAudioModeStatus), 2000, 'audio status query')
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
    assert.deepEqual(await transmitted(bus, 3), [
      frame(PLAYBACK, TV, Op.ImageViewOn),
      frame(PLAYBACK, BROADCAST, Op.ActiveSource, 0x10, 0x00),
      GIVE_AUDIO_STATUS,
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
    assert.deepEqual(await transmitted(bus, 1), [GIVE_AUDIO_STATUS])
    bus.clearTransmitted()
    bus.setState(0xffff, 15)
    await rec.waitFor('disconnected')
    bus.setState(0x1000, PLAYBACK)
    await rec.waitCount(3)
    assert.deepEqual(await transmitted(bus, 1), [GIVE_AUDIO_STATUS])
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
