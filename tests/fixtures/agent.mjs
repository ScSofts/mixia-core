import process from 'node:process'
import { serveAgent } from 'mixia-core'

/** Compose a private process trace from submitted results to verify real worker handoffs. */
function submit(child) {
    const summary = JSON.stringify([process.pid, ...JSON.parse(child?.deliverable?.summary ?? '[]')])
    return {
        accept: child?.status === 'submitted' ? [child.tid] : [],
        deliverable: { summary, artifacts: [], verification: [], remaining_issues: [] },
    }
}

/** Simulate nested delegation using only authorized messages, including after a process change. */
async function decide({ messages }) {
    const prompt = messages.find((message) => message.role === 'user').content[0].text
    const results = messages
        .filter((message) => message.role === 'tool')
        .map((message) => message.content[0].result)
    if (prompt === 'malformed') {
        process.send('invalid reply')
        return new Promise(() => undefined)
    }
    if (prompt === 'invalid-model') {
        return { content: 42 }
    }
    if (prompt === 'crash') {
        process.exit(17)
    }
    if (prompt === 'hang') {
        return new Promise(() => undefined)
    }
    if (prompt === '0') {
        return submit()
    }
    if (!results.length) {
        const next =
            prompt === 'delegate-crash'
                ? 'crash'
                : prompt === 'exit-waiting'
                  ? 'hang'
                  : String(Number(prompt) - 1)
        return { calls: [{ name: 'spawn', args: { preset: 'common', prompt: next } }] }
    }
    if (prompt === 'exit-waiting') {
        globalThis.setTimeout(() => process.exit(17), 100)
    }
    if (results.length === 1) {
        return { calls: [{ name: 'wait', args: { tids: [results[0].tid], mode: 'all' } }] }
    }
    return submit(results[1][0])
}

if (process.send) {
    serveAgent(() => decide)
}
