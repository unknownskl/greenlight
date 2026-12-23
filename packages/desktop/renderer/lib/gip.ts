/**
 * Encoding and decoding of the Xbox Game Input Protocol (GIP), as spoken over USB by
 * Xbox One and Xbox Series controllers. Packet layouts follow the Linux xpad driver.
 *
 * Every packet starts with: command, flags, sequence number, payload length.
 */

const CMD_ACK = 0x01
const CMD_POWER = 0x05
const CMD_AUTHENTICATE = 0x06
const CMD_VIRTUAL_KEY = 0x07
const CMD_RUMBLE = 0x09
const CMD_LED = 0x0a
const CMD_INPUT = 0x20

const FLAG_ACK = 0x10
const FLAG_INTERNAL = 0x20

const HEADER_SIZE = 4
const INPUT_PAYLOAD_SIZE = 14

const TRIGGER_MAX = 1023

// Interface class, subclass and protocol that identify a GIP controller
export const GIP_INTERFACE = { classCode: 0xff, subclassCode: 0x47, protocolCode: 0xd0 }

export const BUTTON_COUNT = 17
export const BUTTON_NEXUS = 16

export interface GipInput {
    // Ordered as the W3C "standard" gamepad mapping, without the Nexus button
    buttons: number[];
    axes: number[];
}

export type GipPacket =
    { type: 'input', input: GipInput } |
    { type: 'nexus', pressed: boolean, ack?: Uint8Array<ArrayBuffer> }

export interface RumbleMagnitudes {
    strong: number;
    weak: number;
    leftTrigger: number;
    rightTrigger: number;
}

export function initPackets(nextSequence: () => number): Uint8Array<ArrayBuffer>[] {
    return [
        new Uint8Array([CMD_POWER, FLAG_INTERNAL, nextSequence(), 1, 0x00]),
        new Uint8Array([CMD_LED, FLAG_INTERNAL, nextSequence(), 3, 0x00, 0x01, 0x14]),
        new Uint8Array([CMD_AUTHENTICATE, FLAG_INTERNAL, nextSequence(), 2, 0x01, 0x00]),
    ]
}

export function rumblePacket(sequence: number, magnitudes: RumbleMagnitudes): Uint8Array<ArrayBuffer> {
    const percent = (value: number) => Math.round(Math.min(1, Math.max(0, value || 0)) * 100)

    return new Uint8Array([
        CMD_RUMBLE, 0x00, sequence, 9,
        0x00,
        0x0f, // All four motors
        percent(magnitudes.leftTrigger),
        percent(magnitudes.rightTrigger),
        percent(magnitudes.strong),
        percent(magnitudes.weak),
        0xff, // On period. The caller stops the effect by sending zero magnitudes
        0x00, // Off period
        0xff, // Repeat count
    ])
}

export function parsePacket(data: DataView): GipPacket | undefined {
    if(data.byteLength < HEADER_SIZE) {
        return undefined
    }

    const command = data.getUint8(0)

    if(command === CMD_VIRTUAL_KEY && data.byteLength > HEADER_SIZE) {
        const flags = data.getUint8(1)

        return {
            type: 'nexus',
            pressed: (data.getUint8(4) & 0x03) !== 0,
            // Unacknowledged reports are repeated forever and block later ones
            ack: (flags & FLAG_ACK) ? nexusAckPacket(data.getUint8(2)) : undefined,
        }
    }

    if(command === CMD_INPUT && data.byteLength >= HEADER_SIZE + INPUT_PAYLOAD_SIZE) {
        return { type: 'input', input: parseInput(data) }
    }

    return undefined
}

function nexusAckPacket(sequence: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array([
        CMD_ACK, FLAG_INTERNAL, sequence, 9,
        0x00, CMD_VIRTUAL_KEY, FLAG_INTERNAL, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
    ])
}

function parseInput(data: DataView): GipInput {
    const face = data.getUint8(4)
    const pad = data.getUint8(5)
    const bit = (value: number, index: number) => (value >> index) & 1
    const trigger = (offset: number) => Math.min(1, data.getUint16(offset, true) / TRIGGER_MAX)
    const axis = (offset: number) => Math.max(-1, data.getInt16(offset, true) / 32767)
    // GIP reports up as positive, the Gamepad API reports up as negative
    const invertedAxis = (offset: number) => 0 - axis(offset)

    return {
        buttons: [
            bit(face, 4), // A
            bit(face, 5), // B
            bit(face, 6), // X
            bit(face, 7), // Y
            bit(pad, 4), // Left shoulder
            bit(pad, 5), // Right shoulder
            trigger(6),
            trigger(8),
            bit(face, 3), // View
            bit(face, 2), // Menu
            bit(pad, 6), // Left thumb
            bit(pad, 7), // Right thumb
            bit(pad, 0), // DPad up
            bit(pad, 1), // DPad down
            bit(pad, 2), // DPad left
            bit(pad, 3), // DPad right
        ],
        axes: [axis(10), invertedAxis(12), axis(14), invertedAxis(16)],
    }
}
