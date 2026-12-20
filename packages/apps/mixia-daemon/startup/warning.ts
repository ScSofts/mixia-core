import { isLoopbackHost } from '../security/auth.js'

/** Warn the launching terminal about exposed plaintext listeners, including detached launches. */
export function warnRemote(host: string, tls: boolean) {
    if (!isLoopbackHost(host) && !tls) {
        console.error('mixia-daemon: warning — listening on non-loopback host without TLS')
    }
}
