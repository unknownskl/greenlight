/**
 * Presents Xbox controllers that the OS has no driver for as regular gamepads, by talking to
 * them over WebUSB and adding them to navigator.getGamepads().
 *
 * The main process only grants access to such devices on macOS, see main/helpers/usbgamepad.ts.
 */
import { BUTTON_COUNT, GIP_INTERFACE, GipInput, initPackets, parsePacket, rumblePacket } from './gip'

const SCAN_INTERVAL = 2000
const MAX_GAMEPADS = 4
const NO_RUMBLE = { strong: 0, weak: 0, leftTrigger: 0, rightTrigger: 0 }

// WebUSB is not part of the TypeScript DOM library. These are the parts used here.
interface UsbEndpoint {
    endpointNumber: number;
    direction: 'in' | 'out';
    packetSize: number;
}

interface UsbAlternate {
    alternateSetting: number;
    interfaceClass: number;
    interfaceSubclass: number;
    interfaceProtocol: number;
    endpoints: UsbEndpoint[];
}

interface UsbConfiguration {
    configurationValue: number;
    interfaces: { interfaceNumber: number, alternates: UsbAlternate[] }[];
}

interface UsbDevice {
    productName?: string;
    vendorId: number;
    productId: number;
    configuration: UsbConfiguration | null;
    configurations: UsbConfiguration[];
    open(): Promise<void>;
    close(): Promise<void>;
    selectConfiguration(configurationValue: number): Promise<void>;
    claimInterface(interfaceNumber: number): Promise<void>;
    selectAlternateInterface(interfaceNumber: number, alternateSetting: number): Promise<void>;
    clearHalt(direction: 'in' | 'out', endpointNumber: number): Promise<void>;
    transferIn(endpointNumber: number, length: number): Promise<{ data?: DataView, status: string }>;
    transferOut(endpointNumber: number, data: Uint8Array): Promise<unknown>;
}

function findGipInterface(device: UsbDevice) {
    for(const configuration of device.configurations) {
        // Interface 0 carries input. The others are audio and data, and use the same class
        const usbInterface = configuration.interfaces.find((item) => item.interfaceNumber === 0)
        const alternate = usbInterface?.alternates.find((item) =>
            item.interfaceClass === GIP_INTERFACE.classCode &&
            item.interfaceSubclass === GIP_INTERFACE.subclassCode &&
            item.interfaceProtocol === GIP_INTERFACE.protocolCode)
        const endpointIn = alternate?.endpoints.find((item) => item.direction === 'in')
        const endpointOut = alternate?.endpoints.find((item) => item.direction === 'out')

        if(endpointIn && endpointOut) {
            return { configuration, alternate, endpointIn, endpointOut }
        }
    }

    return undefined
}

class UsbGamepad {
    index = -1
    connected = false

    private _sequence = 0
    private _endpointOut = 0
    private _input: GipInput = { buttons: new Array(BUTTON_COUNT - 1).fill(0), axes: [0, 0, 0, 0] }
    private _nexus = false
    private _timestamp = 0
    private _rumbleTimeout: ReturnType<typeof setTimeout> | undefined

    constructor(private readonly _device: UsbDevice) {}

    // Resolves once the controller is initialized. onClosed is called when it goes away afterwards.
    async open(onClosed: () => void) {
        const target = findGipInterface(this._device)

        try {
            await this._device.open()
            if(this._device.configuration?.configurationValue !== target.configuration.configurationValue) {
                await this._device.selectConfiguration(target.configuration.configurationValue)
            }
            await this._device.claimInterface(0)
            if(target.alternate.alternateSetting !== 0) {
                await this._device.selectAlternateInterface(0, target.alternate.alternateSetting)
            }

            this._endpointOut = target.endpointOut.endpointNumber
            this.connected = true
            this.readLoop(target.endpointIn).catch((error) => {
                console.log('USB gamepad stopped:', error)
            }).finally(async () => {
                this.connected = false
                clearTimeout(this._rumbleTimeout)
                await this.close()
                onClosed()
            })

            for(const packet of initPackets(() => this.nextSequence())) {
                await this.write(packet)
            }
        } catch(error) {
            this.connected = false
            await this.close()
            throw error
        }
    }

    toGamepad() {
        const values = [...this._input.buttons, this._nexus ? 1 : 0]

        return {
            id: this._device.productName + ' (USB Vendor: ' + this._device.vendorId.toString(16).padStart(4, '0') + ' Product: ' + this._device.productId.toString(16).padStart(4, '0') + ')',
            index: this.index,
            connected: this.connected,
            mapping: 'standard',
            timestamp: this._timestamp,
            axes: this._input.axes,
            buttons: values.map((value) => ({ value, pressed: value > 0, touched: value > 0 })),
            vibrationActuator: {
                type: 'trigger-rumble',
                playEffect: (_type, params) => this.playEffect(params),
                reset: () => this.playEffect({ duration: 0 }),
            },
        }
    }

    private async readLoop(endpoint: UsbEndpoint) {
        while(this.connected) {
            const result = await this._device.transferIn(endpoint.endpointNumber, endpoint.packetSize)

            if(result.status === 'stall') {
                await this._device.clearHalt('in', endpoint.endpointNumber)
                continue
            }

            const packet = result.data ? parsePacket(result.data) : undefined
            if(packet === undefined) {
                continue
            }

            this._timestamp = performance.now()
            if(packet.type === 'input') {
                this._input = packet.input
            } else {
                this._nexus = packet.pressed
                if(packet.ack) {
                    await this.write(packet.ack)
                }
            }
        }
    }

    private async playEffect(params) {
        clearTimeout(this._rumbleTimeout)

        const magnitudes = {
            strong: params.strongMagnitude || 0,
            weak: params.weakMagnitude || 0,
            leftTrigger: params.leftTrigger || 0,
            rightTrigger: params.rightTrigger || 0,
        }

        // The player does not handle failures. A lost controller is reported by the read loop.
        try {
            if(params.duration > 0) {
                this._rumbleTimeout = setTimeout(() => {
                    this.write(rumblePacket(this.nextSequence(), NO_RUMBLE)).catch(() => undefined)
                }, params.duration)
                await this.write(rumblePacket(this.nextSequence(), magnitudes))
            } else {
                await this.write(rumblePacket(this.nextSequence(), NO_RUMBLE))
            }
        } catch(error) {
            console.log('USB gamepad rumble failed:', error)
        }

        return 'complete'
    }

    private async write(packet: Uint8Array) {
        await this._device.transferOut(this._endpointOut, packet)
    }

    private async close() {
        try {
            await this._device.close()
        } catch {
            // Already unplugged
        }
    }

    // Sequence number 0 is reserved
    private nextSequence() {
        this._sequence = (this._sequence % 255) + 1
        return this._sequence
    }
}

let started = false

export function startUsbGamepads() {
    const usb = (navigator as any).usb
    if(started || usb === undefined) {
        return
    }
    started = true

    const gamepads = new Map<UsbDevice, UsbGamepad>()
    const reportedFailures = new Set<UsbDevice>()
    const nativeGetGamepads = navigator.getGamepads.bind(navigator)

    navigator.getGamepads = () => {
        const result: any[] = Array.from(nativeGetGamepads())
        while(result.length < MAX_GAMEPADS) {
            result.push(null)
        }

        for(const gamepad of Array.from(gamepads.values())) {
            if(! gamepad.connected) {
                continue
            }

            // Keep the same slot for as long as no native gamepad takes it
            if(gamepad.index === -1 || result[gamepad.index] !== null) {
                gamepad.index = result.indexOf(null)
            }
            if(gamepad.index !== -1) {
                result[gamepad.index] = gamepad.toGamepad()
            }
        }

        return result
    }

    const scan = async () => {
        for(const device of await usb.getDevices()) {
            if(gamepads.has(device) || findGipInterface(device) === undefined) {
                continue
            }

            const gamepad = new UsbGamepad(device)
            gamepads.set(device, gamepad)
            try {
                await gamepad.open(() => gamepads.delete(device))
                reportedFailures.delete(device)
                console.log('USB gamepad connected:', device.productName)
            } catch(error) {
                gamepads.delete(device)
                // Retried on every scan, so only log the first failure
                if(! reportedFailures.has(device)) {
                    reportedFailures.add(device)
                    console.log('USB gamepad could not be opened:', device.productName, error)
                }
            }
        }
    }

    const scanLoop = () => {
        scan().catch((error) => {
            console.log('USB gamepad scan failed:', error)
        }).finally(() => setTimeout(scanLoop, SCAN_INTERVAL))
    }
    scanLoop()
}
