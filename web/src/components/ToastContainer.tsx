import { useNavigate } from '@tanstack/react-router'
import { Toast } from '@/components/ui/Toast'
import { useToast } from '@/lib/toast-context'

export function ToastContainer() {
    const navigate = useNavigate()
    const { toasts, removeToast } = useToast()

    if (toasts.length === 0) {
        return null
    }

    return (
        <div
            className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+1rem)] z-50 flex flex-col items-center gap-2 px-3"
            aria-live="polite"
        >
            {toasts.map((toast) => (
                <Toast
                    key={toast.id}
                    title={toast.title}
                    body={toast.body}
                    className="cursor-pointer"
                    onClick={() => {
                        removeToast(toast.id)
                        // Generic HAPI notifications only carry a native
                        // session ID. Room identity is not derivable from it
                        // here, so open the Room list instead of a retired
                        // global Session workspace.
                        void navigate({ to: toast.url.startsWith('/rooms/') ? toast.url : '/rooms' })
                    }}
                    onClose={() => removeToast(toast.id)}
                />
            ))}
        </div>
    )
}
