import process from 'node:process'

/** Build a structured deliverable recording this process's PID and any child trace. */
function submitTrace(child) {
    const summary = JSON.stringify([process.pid, ...JSON.parse(child?.deliverable?.summary ?? '[]')])
    return {
        accept: child?.status === 'submitted' ? [child.tid] : [],
        deliverable: { summary, artifacts: [], verification: [], remaining_issues: [] },
    }
}

/** Safely parse a JSON system header, returning undefined for prose instructions. */
function tryParseJson(text) {
    try {
        return JSON.parse(text)
    } catch {
        return undefined
    }
}

/** Extract the abilities header emitted by the child's own conversation assembler. */
function parseAbilitiesHeader(messages) {
    const found = messages
        .filter((message) => message.role === 'system')
        .map((message) => tryParseJson(message.content[0]?.text ?? ''))
        .find((parsed) => parsed && Array.isArray(parsed.abilities))
    return found ?? { abilities: [], ability_tools: [] }
}

/** Exercise local context-list inside the child process before submitting its summary. */
function decideContextCheck(results) {
    if (!results.length) {
        return { calls: [{ name: 'context-list', args: { limit: 10 } }] }
    }
    return {
        deliverable: {
            summary: JSON.stringify({ pid: process.pid, records: results[0].records.length }),
            artifacts: [],
            verification: [],
            remaining_issues: [],
        },
    }
}

/** Run two sequential workers on one shared slot to prove context and permission replacement. */
function decideReuseCheck(results) {
    if (results.length === 0) {
        return {
            calls: [
                {
                    name: 'spawn',
                    args: { preset: 'common', prompt: 'inspect-secret-A', abilities: ['fs.read.workspace'] },
                },
            ],
        }
    }
    if (results.length === 1) {
        return { calls: [{ name: 'wait', args: { tids: [results[0].tid], mode: 'all' } }] }
    }
    if (results.length === 2) {
        return {
            accept: [results[1][0].tid],
            calls: [{ name: 'spawn', args: { preset: 'common', prompt: 'inspect-clean-B', abilities: [] } }],
        }
    }
    if (results.length === 3) {
        return { calls: [{ name: 'wait', args: { tids: [results[2].tid], mode: 'all' } }] }
    }
    const first = JSON.parse(results[1][0].deliverable.summary)
    const second = JSON.parse(results[3][0].deliverable.summary)
    return {
        accept: [results[3][0].tid],
        deliverable: {
            summary: JSON.stringify({ kernelPid: process.pid, first, second }),
            artifacts: [],
            verification: [],
            remaining_issues: [],
        },
    }
}

/** Inspect this worker's live messages, abilities and tools, plus attempt an unauthorized read when ungranted. */
function decideInspectWorker(prompt, messages, results) {
    const auth = parseAbilitiesHeader(messages)
    const serialized = JSON.stringify(messages)
    if (prompt === 'inspect-clean-B' && !results.length) {
        return {
            calls: [
                { name: 'call', args: { name: 'fs.read', args: { workspace: 'current', path: 'x.txt' } } },
            ],
        }
    }
    const denied = results[0]?.error?.code ?? null
    return {
        deliverable: {
            summary: JSON.stringify({
                pid: process.pid,
                prompt,
                abilities: auth.abilities,
                abilityTools: auth.ability_tools.map((tool) => tool.name),
                leakedSecretA: serialized.includes('inspect-secret-A'),
                denied,
            }),
            artifacts: [],
            verification: [],
            remaining_issues: [],
        },
    }
}

/** Extract all tool results (including structured failures) from the child's own conversation. */
function collectResults(messages) {
    return messages
        .filter((message) => message.role === 'tool')
        .map((message) => {
            const block = message.content[0]
            return block.success ? block.result : { error: block.error }
        })
}

/** Handle special fault-injection prompts used to verify isolation, timeouts and protocol checks. */
function faultResponse(prompt) {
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
    return undefined
}

/** Emit a stderr diagnostic containing a secret token to test child stderr forwarding and redaction. */
function decideLogCheck(results) {
    if (!results.length) {
        process.stderr.write('child-stderr-marker Bearer leaked-secret-token\n')
        return { calls: [{ name: 'spawn', args: { preset: 'common', prompt: 'worker-stderr-check' } }] }
    }
    if (results.length === 1) {
        return { calls: [{ name: 'wait', args: { tids: [results[0].tid], mode: 'all' } }] }
    }
    return submitTrace(results[1][0])
}

/** Simulate autonomous kernel and worker decisions using only the child's own conversation state. */
export async function decide({ messages }) {
    const prompt = messages.find((message) => message.role === 'user').content[0].text
    const results = collectResults(messages)
    const fault = faultResponse(prompt)
    if (fault) {
        return fault
    }
    if (prompt === 'log-check') {
        return decideLogCheck(results)
    }
    if (prompt === 'worker-stderr-check') {
        process.stderr.write('worker-stderr-marker sk-secretkey1234567890\n')
        return submitTrace()
    }
    if (prompt === 'reuse-check') {
        return decideReuseCheck(results)
    }
    if (prompt === 'inspect-secret-A' || prompt === 'inspect-clean-B') {
        return decideInspectWorker(prompt, messages, results)
    }
    if (prompt === 'context-check') {
        return decideContextCheck(results)
    }
    if (prompt === '0') {
        return submitTrace()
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
    return submitTrace(results[1][0])
}
