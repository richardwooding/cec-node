// Unit tests: the whole stack (TypeScript wrapper, napi binding, device
// thread, cec-playback's Device) against a scripted MockBus transport.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { afterEach, describe, test } from 'node:test'

import { BROADCAST, cec, frame, nativePath, Op, PLAYBACK, Recorder, sleep, testBinding, TV, waitFor } from '../helpers.mts'

const { CecDevice, CecError, KEY_CODES, KEY_NAMES, keyName } = cec
type Device = import('../helpers.mts').CecDevice

const open: Device[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((d) => d.close()))
})

/** A mock bus and a device opened on it. */
async function setup(options: { osdName?: string; wakeTV?: boolean; connect?: boolean } = {}) {
  const bus = new testBinding.MockBus()
  const device = await CecDevice.open({ path: bus.path, ...options })
  open.push(device)
  const rec = new Recorder(device)
  if (options.connect !== false) {
    bus.setState(0x1000, PLAYBACK)
    await rec.waitFor('connected')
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

  test('the native key names match KEY_CODES for every code', async () => {
    const { bus, rec } = await setup()
    rec.clear()
    for (let code = 0; code < 256; code++) {
      bus.deliver(frame(TV, PLAYBACK, Op.UserControlPressed, code))
      bus.deliver(frame(TV, PLAYBACK, Op.UserControlReleased))
    }
    await rec.waitCount(512, 10_000)
    const presses = rec.events.filter((e) => (e.arg as { pressed: boolean }).pressed)
    assert.equal(presses.length, 256)
    for (const e of presses) {
      const { key, code } = e.arg as { key: string | null; code: number }
      assert.equal(key, KEY_NAMES.get(code) ?? null, `code 0x${code.toString(16)}`)
    }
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
    assert.deepEqual(await transmitted(bus, 2), [
      frame(PLAYBACK, TV, Op.ImageViewOn),
      frame(PLAYBACK, BROADCAST, Op.ActiveSource, 0x10, 0x00),
    ])
    await rec.waitFor('activeSource')
    assert.deepEqual(rec.names(), ['connected', 'activeSource'])
    assert.equal(device.active, true)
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
