#!/usr/bin/env node
// Prints the remote keys the TV forwards, and the device's other events.
//
//   node examples/remote.mjs [--wake] [--name "Living room"] [/dev/cec0]
//
// --wake turns the TV on and switches it to this input when connected.
// Ctrl-C closes the device and exits.
import { parseArgs } from 'node:util'

import { CecDevice } from 'cec-playback'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    wake: { type: 'boolean', default: false },
    name: { type: 'string', default: 'Node.js' },
  },
})

const device = await CecDevice.open({ path: positionals[0] ?? '/dev/cec0', osdName: values.name, wakeTV: values.wake })
console.log(`opened as "${device.osdName}"; press keys on the TV remote (Ctrl-C to quit)`)

device.on('key', ({ key, code, pressed }) => {
  if (pressed) console.log(`key ${key ?? `0x${code.toString(16)}`}`)
})
for (const name of ['activeSource', 'inactiveSource', 'standby', 'disconnected']) {
  device.on(name, () => console.log(name))
}
device.on('connected', () => console.log(`connected: ${device.physicalAddress}, logical address ${device.logicalAddress}`))
device.on('error', (err) => console.error(`error: ${err.message}`))

process.once('SIGINT', () => {
  void device.close()
})
