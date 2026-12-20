/** Run operations in submission order, returning failures only to the caller that submitted them. */
export function createSerializer() {
    let queue = Promise.resolve()
    /** Reserve a place before running any asynchronous validation or I/O. */
    return function serialize<T>(work: () => Promise<T>): Promise<T> {
        const next = queue.then(work)
        queue = next.then(
            () => undefined,
            () => undefined,
        )
        return next
    }
}
