import { knowledge, protectedSetting } from './paths.js'
type Tree = ReadonlyMap<string, string>

/** Pairs the two exact knowledge revisions reviewed before a merge. */
export type Review = { source: string; destination: string }

// Compare snapshots without touching the destination. Deleting a directory
/**
 * Compare source, destination and baseline without changing either directory.
 * A conflicting path suppresses all proposed changes. Directory removal also
 * conflicts with edits below the removed directory.
 */
export function planMerge(from: Tree, to: Tree, base: Tree, review?: Review) {
    const paths = [...new Set([...base.keys(), ...from.keys(), ...to.keys()])].filter(
        (p) => !protectedSetting(p),
    )

    /** Detect descendants added, removed or modified since the common baseline. */
    const differsBelow = (tree: Tree, dir: string) =>
        paths.some((p) => p.startsWith(dir + '/') && tree.get(p) !== base.get(p))

    /** Decide whether the destination can safely accept one source path. */
    function classify(path: string) {
        const a = base.get(path),
            b = from.get(path),
            c = to.get(path)
        if (b === c) {
            return 'same'
        }
        if (a === 'dir' && ((b !== a && differsBelow(to, path)) || (c !== a && differsBelow(from, path)))) {
            return 'conflict'
        }
        if (a === b) {
            return 'same'
        }
        if (c !== a) {
            return 'conflict'
        }
        if (path === knowledge && (!b || !c || review?.source !== b || review.destination !== c)) {
            return 'conflict'
        }
        return 'change'
    }
    const decisions = paths.map((path) => ({ path, kind: classify(path) }))

    /** Extract paths with the requested decision while preserving traversal order. */
    const select = (kind: 'conflict' | 'change') =>
        decisions.filter((item) => item.kind === kind).map((item) => item.path)
    const conflicts = select('conflict')
    return { conflicts, changes: conflicts.length ? [] : select('change') }
}
