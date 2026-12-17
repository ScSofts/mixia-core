import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { z } from 'zod'
import { createStream, jsonLines } from 'mixia-history'
import { createMessage, groupMessages, uuid, userMessage } from 'mixia-core'
import { temporaryDirectory } from './fixture.mjs'

test('generic streams page chronologically in either direction and reopen from a journal', (t) => {
    const path = join(temporaryDirectory(t), 'stream.jsonl')
    /** Open the test stream backed by the temporary JSON Lines journal. */
    const open = () =>
        createStream(
            'changes',
            z.string(),
            jsonLines(() => path),
        )
    const stream = open()
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
        stream.append({ id, type: 'change', data: 'change ' + id })
    }
    const reader = open().reader()
    /** Extract record IDs from a history page for order assertions. */
    const ids = (page) => page.records.map((record) => record.id)
    const last = reader.query({ limit: 2 })
    assert.deepEqual(ids(last), ['d', 'e'])
    assert.deepEqual(ids(reader.query({ cursor: last.next, limit: 2 })), ['b', 'c'])
    assert.deepEqual(ids(reader.query({ direction: 'forward', limit: 2 })), ['a', 'b'])
    assert.deepEqual(ids(reader.search({ text: 'Change C' })), ['c'])
    stream.remove()
    assert.equal(open().reader().read('a'), undefined)
})

test('immutable messages group results by call ID, including out-of-order results', () => {
    const calls = ['a', 'b'].map((name) => ({ type: 'tool_call', call_id: uuid(), name, arguments: {} }))
    const action = createMessage({
        role: 'assistant',
        sender: { type: 'agent', tid: uuid() },
        content: calls,
    })
    const results = calls.toReversed().map((c) =>
        createMessage({
            role: 'tool',
            sender: { type: 'tool', name: c.name },
            reply_to: action.id,
            content: [{ type: 'tool_result', success: true, call_id: c.call_id, result: 0 }],
        }),
    )
    assert.throws(() => {
        action.content[0].arguments.path = 'forged'
    })
    const groups = groupMessages([userMessage('start'), action, ...results])
    assert.deepEqual(
        groups.map((g) => g.length),
        [1, 3],
    )
    assert.throws(() => groupMessages(results))
})
