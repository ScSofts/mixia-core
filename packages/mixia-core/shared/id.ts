import { randomBytes } from 'node:crypto'

/** Generate a time-ordered UUIDv7 with random bits for uniqueness within a millisecond. */
export function uuid() {
    const bytes = randomBytes(16)
    bytes.writeUIntBE(Date.now(), 0, 6)
    bytes[6] = 0x70 | (bytes[6]! & 15)
    bytes[8] = 0x80 | (bytes[8]! & 63)
    const hex = bytes.toString('hex')
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
