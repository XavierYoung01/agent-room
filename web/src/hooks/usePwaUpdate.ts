import { useCallback, useEffect, useRef, useState } from 'react'

export const PWA_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000
export const PWA_UPDATE_RELOAD_FALLBACK_MS = 5_000
const PWA_ASSET_CHECK_TIMEOUT_MS = 800

export function requestPwaUpdateReload(
    registration: ServiceWorkerRegistration,
    container: ServiceWorkerContainer,
    reloadPage = () => window.location.reload(),
): Promise<boolean> {
    const waiting = registration.waiting
    if (!waiting) return Promise.resolve(false)

    return new Promise(resolve => {
        const finish = (activated: boolean) => {
            clearTimeout(timer)
            container.removeEventListener('controllerchange', onChange)
            if (activated) reloadPage()
            resolve(activated)
        }
        const onChange = () => {
            if (container.controller === waiting) finish(true)
        }
        const timer = setTimeout(() => {
            finish(registration.active === waiting && waiting.state === 'activated')
        }, PWA_UPDATE_RELOAD_FALLBACK_MS)
        container.addEventListener('controllerchange', onChange)
        try {
            waiting.postMessage({ type: 'SKIP_WAITING' })
        } catch {
            finish(false)
        }
    })
}

export function workerHasPageAssets(worker: ServiceWorker, assets: string[]): Promise<boolean> {
    if (!assets.length || typeof MessageChannel === 'undefined') return Promise.resolve(false)
    return new Promise(resolve => {
        const channel = new MessageChannel()
        const finish = (matches: boolean) => {
            clearTimeout(timer)
            channel.port1.close()
            resolve(matches)
        }
        const timer = setTimeout(() => finish(false), PWA_ASSET_CHECK_TIMEOUT_MS)
        channel.port1.onmessage = event => finish(event.data?.matches === true)
        try {
            worker.postMessage({ type: 'CHECK_PAGE_ASSETS', assets }, [channel.port2])
        } catch {
            channel.port2.close()
            finish(false)
        }
    })
}

export function setupRegistrationUpdateChecks(registration: ServiceWorkerRegistration): () => void {
    const check = () => { void registration.update().catch(() => {}) }
    const intervalId = window.setInterval(check, PWA_UPDATE_CHECK_INTERVAL_MS)
    const handleVisibilityChange = () => {
        if (document.visibilityState === 'visible') check()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('pageshow', check)
    return () => {
        window.clearInterval(intervalId)
        document.removeEventListener('visibilitychange', handleVisibilityChange)
        window.removeEventListener('pageshow', check)
    }
}

function currentPageAssets() {
    const scripts = [...document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')]
    const styles = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]')]
    return [...scripts.map(script => script.src), ...styles.map(style => style.href)]
        .filter(url => new URL(url).origin === window.location.origin)
}

export function usePwaUpdate() {
    const [needRefresh, setNeedRefresh] = useState(false)
    const registrationRef = useRef<ServiceWorkerRegistration | null>(null)
    const reloadPending = useRef(false)

    useEffect(() => {
        const container = navigator.serviceWorker
        if (!container) return
        let closed = false
        let cleanup = () => {}
        const base = new URL(import.meta.env.BASE_URL, window.location.origin)
        const dev = import.meta.env.DEV && import.meta.env.MODE !== 'test'
        const url = new URL(dev ? 'dev-sw.js?dev-sw' : 'sw.js', base)
        void container.register(url, { scope: base.pathname, updateViaCache: 'none', type: dev ? 'module' : 'classic' })
            .then(registration => {
                if (closed) return
                registrationRef.current = registration
                const stopChecks = setupRegistrationUpdateChecks(registration)
                let installing: ServiceWorker | null = null
                let revision = 0
                const reconcile = async () => {
                    const version = ++revision
                    const worker = registration.waiting
                    if (!worker || (!registration.active && !container.controller)) {
                        setNeedRefresh(false)
                        return
                    }
                    const matches = await workerHasPageAssets(worker, currentPageAssets())
                    if (closed || revision !== version || registration.waiting !== worker) return
                    setNeedRefresh(!matches)
                    // A fresh login can already have the updated page while
                    // Safari still has the earlier worker controlling it.
                    if (matches) {
                        try { worker.postMessage({ type: 'SKIP_WAITING' }) }
                        catch { setNeedRefresh(true) }
                    }
                }
                const onStateChange = () => { void reconcile() }
                const onUpdateFound = () => {
                    installing?.removeEventListener('statechange', onStateChange)
                    installing = registration.installing
                    installing?.addEventListener('statechange', onStateChange)
                    void reconcile()
                }
                registration.addEventListener('updatefound', onUpdateFound)
                container.addEventListener('controllerchange', onStateChange)
                onUpdateFound()
                cleanup = () => {
                    stopChecks()
                    installing?.removeEventListener('statechange', onStateChange)
                    registration.removeEventListener('updatefound', onUpdateFound)
                    container.removeEventListener('controllerchange', onStateChange)
                }
            }).catch(error => { if (!closed) console.error('SW registration error:', error) })
        return () => {
            closed = true
            registrationRef.current = null
            cleanup()
        }
    }, [])

    const reload = useCallback(() => {
        const registration = registrationRef.current
        if (!registration || reloadPending.current) return
        reloadPending.current = true
        void requestPwaUpdateReload(registration, navigator.serviceWorker).finally(() => {
            reloadPending.current = false
        })
    }, [])

    return { needRefresh, reload }
}
