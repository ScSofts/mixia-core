import type { Readable } from 'node:stream'
import { redactLogData, redactLogText, type AgentRole, type LogSink } from '../contracts.js'
import type { ChildMessage } from './protocol.js'

/** Resolve the daemon log category directory for a kernel or worker child process. */
export function roleLogCategory(role: AgentRole) {
    return role === 'kernel' ? ('kernels' as const) : ('workers' as const)
}

/** Forward a validated child IPC log frame to the host LogSink with process metadata. */
export function forwardChildLog(
    message: Extract<ChildMessage, { type: 'log' }>,
    role: AgentRole,
    pid: number | undefined,
    slot: number | undefined,
    onLog?: LogSink,
) {
    if (!onLog) {
        return
    }
    onLog({
        time: Date.now(),
        level: message.level,
        category: roleLogCategory(role),
        source: message.source,
        message: redactLogText(message.message),
        ...(pid === undefined ? {} : { pid }),
        ...(slot === undefined ? {} : { slot }),
        ...(message.tid ? { tid: message.tid } : {}),
        ...(message.kernel_tid ? { kernel_tid: message.kernel_tid } : {}),
        ...(message.code ? { code: message.code } : {}),
        ...(message.data ? { data: redactLogData(message.data) } : {}),
    })
}

/** Emit a standardized pool spawn log for either a dedicated kernel or pooled worker process. */
export function logProcessSpawn(
    onLog: LogSink | undefined,
    role: AgentRole,
    pid: number | null,
    tid: string,
    kernel_tid: string,
    extra: { slot?: number; workspace_id?: string } = {},
) {
    onLog?.({
        time: Date.now(),
        level: 'info',
        category: roleLogCategory(role),
        source: 'pool',
        message: `Spawned ${role} process`,
        ...(pid === null ? {} : { pid }),
        ...(extra.slot === undefined ? {} : { slot: extra.slot }),
        ...(extra.workspace_id ? { workspace_id: extra.workspace_id } : {}),
        tid,
        kernel_tid,
    })
}

/** Stream bounded, redacted child stderr lines into the host LogSink by process category. */
export function attachChildStderrLog(
    stream: Readable | null,
    role: AgentRole,
    pid: number | undefined,
    slot: number | undefined,
    onLog?: LogSink,
) {
    if (!stream) {
        return
    }
    let remainder = ''

    /** Emit one non-empty sanitized stderr line into the host logger. */
    function emit(line: string) {
        const cleaned = redactLogText(line)
        if (!cleaned || !onLog) {
            return
        }
        onLog({
            time: Date.now(),
            level: 'warn',
            category: roleLogCategory(role),
            source: role + '.stderr',
            message: cleaned,
            ...(pid === undefined ? {} : { pid }),
            ...(slot === undefined ? {} : { slot }),
        })
    }

    stream.on('data', (chunk: Buffer | string) => {
        remainder += chunk.toString('utf8')
        if (remainder.length > 16_384) {
            emit(remainder.slice(0, 4096))
            remainder = ''
            return
        }
        const lines = remainder.split(/\r?\n/)
        remainder = lines.pop() ?? ''
        lines.forEach(emit)
    })

    stream.once('end', () => {
        if (remainder) {
            emit(remainder)
            remainder = ''
        }
    })
}
