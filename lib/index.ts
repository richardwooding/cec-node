/**
 * A small HDMI-CEC playback device for Linux, on the kernel CEC framework
 * (`/dev/cecN`): remote keys, One Touch Play, standby, volume keys, active
 * source and connection events. Node.js bindings for the Rust crate `cec-playback`.
 *
 * @example
 * ```ts
 * import { CecDevice } from 'cec-playback'
 *
 * const device = await CecDevice.open({ path: '/dev/cec0', osdName: 'Living room', wakeTV: true })
 * device.on('key', ({ key, pressed }) => { if (pressed) console.log('pressed', key) })
 * device.on('standby', () => console.log('the TV went to standby'))
 * ```
 *
 * @packageDocumentation
 */

import { EventEmitter } from 'node:events'
import { constants as osConstants } from 'node:os'

import type { NativeDevice, NativeError, NativeEvent } from '../native/index.js'
import { KEY_CODES, KEY_NAMES, type KeyName } from './keys.js'

export { KEY_CODES, KEY_NAMES, type KeyName }

/**
 * Where {@link CecDevice.volumeUp}, {@link CecDevice.volumeDown} and
 * {@link CecDevice.mute} send their keys:
 *
 * - `'auto'`: the audio system (logical address 5) if one has been seen on
 *   the bus ({@link CecDevice.audioSystemPresent}), otherwise the TV.
 * - `'tv'`: always the TV (logical address 0).
 * - `'audioSystem'`: always the audio system (logical address 5).
 */
export type VolumeTarget = 'auto' | 'tv' | 'audioSystem'

const VOLUME_TARGETS: readonly string[] = ['auto', 'tv', 'audioSystem']

// TV vendor IDs (24-bit IEEE OUIs), the values of
// CecDevice.tvVendorId for the brands with quirks (see "TV brands" in the
// README). Defined here, not loaded from the binding, so importing them
// never fails; the unit tests check them against cec-playback's.

/** Samsung's vendor ID, `0x0000f0`: a {@link CecDevice.tvVendorId} value. */
export const VENDOR_SAMSUNG = 0x0000f0
/** Toshiba's vendor ID, `0x000039`: a {@link CecDevice.tvVendorId} value. */
export const VENDOR_TOSHIBA = 0x000039
/** Philips' vendor ID, `0x00903e`: a {@link CecDevice.tvVendorId} value. */
export const VENDOR_PHILIPS = 0x00903e
/** LG's vendor ID, `0x00e091`: a {@link CecDevice.tvVendorId} value. */
export const VENDOR_LG = 0x00e091
/** Panasonic's vendor ID, `0x008045`: a {@link CecDevice.tvVendorId} value. */
export const VENDOR_PANASONIC = 0x008045

/** Options for {@link CecDevice.open}. */
export interface OpenOptions {
  /** The CEC device node. Default `/dev/cec0`. */
  path?: string
  /**
   * The name the TV shows for this device: at most 14 bytes (longer names
   * are cut on a character boundary); CEC expects ASCII. Default `Linux`.
   * The kernel answers the TV's `<Give OSD Name>` with it.
   */
  osdName?: string
  /**
   * Wake the TV and switch it to this input (One Touch Play) whenever the
   * TV is connected, including right after opening. Default `false`.
   */
  wakeTV?: boolean
  /**
   * Where the volume keys go (see {@link VolumeTarget}). Default `'auto'`:
   * the audio system if one has been seen, otherwise the TV.
   */
  volumeTarget?: VolumeTarget
  /**
   * Claim the TV's vendor ID when the TV reports LG, Panasonic, Toshiba or
   * Philips, as libcec does: some of these only start their handshakes
   * with a device of their own brand. The adapter drops and re-claims its
   * logical address to do so, which is not reported as a disconnect (the
   * address may change, e.g. from 4 to 8). Default `false`. See "TV
   * brands" in the README.
   */
  matchTvVendor?: boolean
}

/** A remote-control key press or release. Every press is followed by a release. */
export interface KeyEvent {
  /** The key's name, or `null` for a code without one (see `code`). */
  key: KeyName | null
  /** The UI command code (0–255). */
  code: number
  /** `true` for a press, `false` for a release. */
  pressed: boolean
}

/** The events a {@link CecDevice} emits, with their listener arguments. */
export interface CecDeviceEvents {
  /** A remote-control key went down or up. */
  key: [event: KeyEvent]
  /** This device became the active source (the TV switched to its input). */
  activeSource: []
  /** Another device became the active source. */
  inactiveSource: []
  /** The TV (or a broadcast) asked this device to go to standby. */
  standby: []
  /** A sink with a valid physical address is present and a logical address is claimed. */
  connected: []
  /** The sink went away or the logical address was lost. */
  disconnected: []
  /**
   * The adapter failed (for example a USB adapter was unplugged). The
   * device stops: `close` follows. As with any EventEmitter, an `error`
   * with no listener is thrown.
   */
  error: [error: CecError]
  /** The device has stopped and released the adapter. Emitted once. */
  close: []
}

/** A {@link CecDevice} event as a value, for `for await` loops. */
export type CecEvent =
  | ({ type: 'key' } & KeyEvent)
  | { type: 'activeSource' }
  | { type: 'inactiveSource' }
  | { type: 'standby' }
  | { type: 'connected' }
  | { type: 'disconnected' }

/** Error codes of {@link CecError}. */
export type CecErrorCode =
  /** Not Linux: the kernel CEC framework is unavailable. */
  | 'ERR_CEC_UNSUPPORTED'
  /** A system call failed; see `errno`, `systemCode` and `syscall`. */
  | 'ERR_CEC_IO'
  /** The adapter reported an error or hang-up (for example it was unplugged). */
  | 'ERR_CEC_DEVICE'
  /** The device is closed. */
  | 'ERR_CEC_CLOSED'
  /** The native binding for this platform could not be loaded. */
  | 'ERR_CEC_NATIVE_LOAD'
  /** Any other error from the native layer. */
  | 'ERR_CEC'

/** An error from this package. */
export class CecError extends Error {
  /** What kind of error this is. */
  readonly code: CecErrorCode
  /** For `ERR_CEC_IO`: the OS error number, e.g. 2. */
  readonly errno?: number
  /** For `ERR_CEC_IO`: the OS error name, e.g. `'ENOENT'` or `'EACCES'`. */
  readonly systemCode?: string
  /** For `ERR_CEC_IO`: what was being done, e.g. `'open'` or `'set log addrs'`. */
  readonly syscall?: string

  constructor(
    code: CecErrorCode,
    message: string,
    details: { errno?: number; syscall?: string; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'CecError'
    this.code = code
    if (details.errno !== undefined) {
      this.errno = details.errno
      const name = errnoName(details.errno)
      if (name !== undefined) this.systemCode = name
    }
    if (details.syscall !== undefined) this.syscall = details.syscall
  }
}

function errnoName(errno: number): string | undefined {
  for (const [name, value] of Object.entries(osConstants.errno)) {
    if (value === errno) return name
  }
  return undefined
}

// The native binding (native/index.d.ts, generated by napi-rs), loaded on
// first use so that importing this module never fails, on any platform.

type Binding = typeof import('../native/index.js')

let binding: Binding | undefined

function loadBinding(): Binding {
  if (binding) return binding
  try {
    binding = require('../native/index.js') as Binding
    return binding
  } catch (cause) {
    const where = `${process.platform}-${process.arch}`
    if (process.platform !== 'linux') {
      throw new CecError('ERR_CEC_UNSUPPORTED', `cec: only supported on Linux (this is ${where})`, { cause })
    }
    throw new CecError(
      'ERR_CEC_NATIVE_LOAD',
      `cec-playback: could not load the native binding for ${where}: ${(cause as Error)?.message ?? cause}`,
      { cause },
    )
  }
}

function toCecError(e: NativeError): CecError {
  const known: readonly string[] = ['ERR_CEC_UNSUPPORTED', 'ERR_CEC_IO', 'ERR_CEC_DEVICE']
  const code = (known.includes(e.code) ? e.code : 'ERR_CEC') as CecErrorCode
  return new CecError(code, e.message, {
    ...(e.errno != null && { errno: e.errno }),
    ...(e.syscall != null && { syscall: e.syscall }),
  })
}

const EVENT_TYPES = ['key', 'activeSource', 'inactiveSource', 'standby', 'connected', 'disconnected'] as const

/**
 * An HDMI-CEC playback device on a Linux CEC adapter.
 *
 * It claims a playback logical address, answers the TV's queries (OSD
 * name, power status, menu status), and emits the TV's remote keys and
 * state changes as events (see {@link CecDeviceEvents}). The protocol runs
 * on a native thread, never on the event loop.
 *
 * While open, the device keeps the Node.js process alive, like a listening
 * socket; {@link close} it to let the process exit.
 */
export class CecDevice extends EventEmitter<CecDeviceEvents> {
  #native: NativeDevice
  #closed = false
  #closing: Promise<void>
  #resolveClosing!: () => void

  private constructor(native: NativeDevice) {
    super()
    this.#native = native
    this.#closing = new Promise((resolve) => {
      this.#resolveClosing = resolve
    })
  }

  /**
   * Opens a CEC adapter and starts the playback device.
   *
   * Rejects with a {@link CecError}: `ERR_CEC_UNSUPPORTED` on platforms
   * other than Linux, `ERR_CEC_IO` if the node can't be opened or
   * configured (`systemCode` `'ENOENT'`, `'EACCES'`: add the user to the
   * `video` group…), `ERR_CEC_NATIVE_LOAD` if this Linux platform has no
   * prebuilt binary.
   *
   * A `volumeTarget` other than `'auto'`, `'tv'` or `'audioSystem'`
   * rejects with a `TypeError`.
   *
   * The address claim happens in the background: `connected` follows once
   * the TV is there. Attach listeners right after the `await`; events are
   * delivered on later turns of the event loop, so none are missed.
   */
  static async open(options: OpenOptions = {}): Promise<CecDevice> {
    const { path = '/dev/cec0', osdName = '', wakeTV = false, volumeTarget = 'auto', matchTvVendor = false } = options
    if (!VOLUME_TARGETS.includes(volumeTarget)) {
      throw new TypeError(`cec: volumeTarget must be 'auto', 'tv' or 'audioSystem', not ${JSON.stringify(volumeTarget)}`)
    }
    const { NativeDevice } = loadBinding()
    const native = new NativeDevice()
    const device = new CecDevice(native)
    const error = native.open(path, osdName, wakeTV, volumeTarget, matchTvVendor, (ev) => device.#dispatch(ev))
    if (error) throw toCecError(error)
    return device
  }

  #dispatch(ev: NativeEvent): void {
    switch (ev.kind) {
      case 'key': {
        const code = ev.code ?? 0
        const key = (ev.key ?? null) as KeyName | null
        this.emit('key', { key, code, pressed: ev.pressed ?? false })
        break
      }
      case 'activeSource':
      case 'inactiveSource':
      case 'standby':
      case 'connected':
      case 'disconnected':
        this.emit(ev.kind)
        break
      case 'error':
        if (ev.error) this.emit('error', toCecError(ev.error))
        break
      case 'closed':
        // The thread has stopped and dropped its reference to the
        // adapter; drop ours too (after an error, JS still holds it).
        this.#native.close()
        this.#closed = true
        this.#resolveClosing()
        this.emit('close')
        break
    }
  }

  /** Whether this device is the active source. */
  get active(): boolean {
    return this.#native.active
  }

  /**
   * Whether an audio system (logical address 5) has been seen on the bus:
   * any message from it, such as its answer to the `<Give System Audio
   * Mode Status>` the device sends each time it connects. Reset when the
   * HDMI link goes away; `false` once closed. With `volumeTarget: 'auto'`
   * this decides where the volume keys go.
   */
  get audioSystemPresent(): boolean {
    return this.#native.audioSystemPresent
  }

  /**
   * The TV's vendor ID (a 24-bit IEEE OUI, e.g. {@link VENDOR_LG}), from
   * its `<Device Vendor ID>`: the device asks for it each time it
   * connects. `null` until the TV answers (some never do), after a
   * disconnect, and once closed. It decides which brand's quirks apply
   * (see "TV brands" in the README).
   */
  get tvVendorId(): number | null {
    return this.#native.tvVendorId ?? null
  }

  /** The name the TV shows for this device (after truncation; `Linux` if none was given). */
  get osdName(): string {
    return this.#native.osdName
  }

  /** Whether a TV is connected and a logical address is claimed. */
  get connected(): boolean {
    return this.#native.state().connected
  }

  /** The physical address, e.g. `'1.0.0.0'`, or `null` while no TV is connected. */
  get physicalAddress(): string | null {
    return this.#native.state().physicalAddress ?? null
  }

  /** The logical address (4, 8, 9 or 11 for playback devices), or `null` while none is claimed. */
  get logicalAddress(): number | null {
    return this.#native.state().logicalAddress ?? null
  }

  /** Whether the device has stopped (after {@link close}, or after an `error`). */
  get closed(): boolean {
    return this.#closed
  }

  #check(ok: boolean): void {
    if (!ok) throw new CecError('ERR_CEC_CLOSED', 'cec: device is closed')
  }

  /**
   * One Touch Play: wakes the TV and makes this device the active source
   * (the TV switches to its input). Emits `activeSource`. Throws
   * `ERR_CEC_CLOSED` after {@link close}.
   */
  oneTouchPlay(): void {
    this.#check(this.#native.oneTouchPlay())
  }

  /** Asks the TV to go to standby. Throws `ERR_CEC_CLOSED` after {@link close}. */
  standbyTV(): void {
    this.#check(this.#native.standbyTv())
  }

  /**
   * Presses and releases Volume Up (`<User Control Pressed>` then
   * `<User Control Released>`) on the audio system, or on the TV when
   * there is none (see {@link OpenOptions.volumeTarget}). Like
   * {@link standbyTV}, it doesn't wait for an answer. Throws
   * `ERR_CEC_CLOSED` after {@link close}.
   */
  volumeUp(): void {
    this.#check(this.#native.volumeUp())
  }

  /** Presses and releases Volume Down; see {@link volumeUp}. */
  volumeDown(): void {
    this.#check(this.#native.volumeDown())
  }

  /** Presses and releases Mute, which toggles muting as on a remote; see {@link volumeUp}. */
  mute(): void {
    this.#check(this.#native.mute())
  }

  /**
   * Stops the device and closes the adapter. Resolves once the native
   * thread has stopped (within about 250 ms) and the file descriptor is
   * closed, after `close` is emitted. Safe to call more than once.
   */
  close(): Promise<void> {
    this.#native.close()
    return this.#closing
  }

  /** `await using device = await CecDevice.open()` closes it at the end of the scope. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  /**
   * The device's events as an async iterator, from now until the device
   * closes. An `error` event makes the loop throw it. Leaving the loop
   * early (`break`) stops listening but does not close the device.
   *
   * ```ts
   * for await (const ev of device.events()) {
   *   if (ev.type === 'key' && ev.pressed) console.log(ev.key)
   * }
   * ```
   */
  events(): AsyncIterableIterator<CecEvent> {
    const queue: CecEvent[] = []
    let failure: CecError | undefined
    let done = this.#closed
    let wake: (() => void) | undefined
    const notify = () => {
      wake?.()
      wake = undefined
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type Listener = (...args: any[]) => void
    const listeners = new Map<string, Listener>()
    for (const type of EVENT_TYPES) {
      listeners.set(type, (e?: KeyEvent) => {
        queue.push(type === 'key' && e ? { type: 'key', ...e } : ({ type } as CecEvent))
        notify()
      })
    }
    listeners.set('error', (e: CecError) => {
      failure = e
      notify()
    })
    listeners.set('close', () => {
      done = true
      notify()
    })
    const emitter = this as EventEmitter
    const stop = () => {
      done = true
      for (const [name, fn] of listeners) emitter.off(name, fn)
    }
    if (!done) for (const [name, fn] of listeners) emitter.on(name, fn)

    const iterator: AsyncIterableIterator<CecEvent> = {
      async next(): Promise<IteratorResult<CecEvent>> {
        for (;;) {
          const value = queue.shift()
          if (value) return { value, done: false }
          if (failure) {
            const e = failure
            failure = undefined
            stop()
            throw e
          }
          if (done) {
            stop()
            return { value: undefined, done: true }
          }
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        }
      },
      async return(): Promise<IteratorResult<CecEvent>> {
        stop()
        queue.length = 0
        return { value: undefined, done: true }
      },
      [Symbol.asyncIterator]() {
        return iterator
      },
    }
    return iterator
  }

  /** Same as {@link events}: `for await (const ev of device)`. */
  [Symbol.asyncIterator](): AsyncIterableIterator<CecEvent> {
    return this.events()
  }
}

/**
 * Reads the physical address of a CEC device node, e.g. `'1.0.0.0'`,
 * without opening a {@link CecDevice}: nothing is claimed and nothing is
 * sent on the bus. It resolves `null` when no TV is connected to that HDMI
 * port (the address is `f.f.f.f`), as {@link CecDevice.physicalAddress}
 * does, so on a board with several ports (a Raspberry Pi 4 has
 * `/dev/cec0` and `/dev/cec1`) it tells which one the TV is on:
 *
 * ```ts
 * import { readdirSync } from 'node:fs'
 * import { readPhysAddr } from 'cec-playback'
 *
 * for (const name of readdirSync('/dev').filter((n) => n.startsWith('cec'))) {
 *   const addr = await readPhysAddr(`/dev/${name}`).catch(() => null)
 *   if (addr) console.log(`the TV is on /dev/${name} at ${addr}`)
 * }
 * ```
 *
 * Rejects with a {@link CecError}: `ERR_CEC_IO` if the node can't be
 * opened (`syscall` `'open'`, `systemCode` `'ENOENT'`, `'EACCES'`…) or the
 * ioctl fails (`syscall` `'read physical address'`), `ERR_CEC_UNSUPPORTED`
 * on platforms other than Linux, `ERR_CEC_NATIVE_LOAD` if this Linux
 * platform has no prebuilt binary.
 */
export async function readPhysAddr(path: string): Promise<string | null> {
  const result = loadBinding().readPhysAddr(path)
  if (result.error) throw toCecError(result.error)
  return result.physicalAddress ?? null
}

/** The name of the key with this code, or `null` if it has none. */
export function keyName(code: number): KeyName | null {
  return KEY_NAMES.get(code) ?? null
}
