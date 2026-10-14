import { useState, useEffect, useRef } from 'react'
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/use-translation'

type ConfirmDialogProps = {
    isOpen: boolean
    onClose: () => void
    title: string
    description: string
    confirmLabel: string
    confirmingLabel: string
    onConfirm: () => Promise<void>
    isPending: boolean
    destructive?: boolean
    centerTitle?: boolean
}

export function ConfirmDialog(props: ConfirmDialogProps) {
    const { t } = useTranslation()
    const {
        isOpen,
        onClose,
        title,
        description,
        confirmLabel,
        confirmingLabel,
        onConfirm,
        isPending,
        destructive = false,
        centerTitle = false
    } = props

    const [error, setError] = useState<string | null>(null)
    const confirming = useRef(false)

    // Clear error when dialog opens/closes
    useEffect(() => {
        if (isOpen) {
            setError(null)
        }
    }, [isOpen])

    const close = () => {
        if (!isPending && !confirming.current) onClose()
    }

    const handleConfirm = async () => {
        if (isPending || confirming.current) return
        confirming.current = true
        setError(null)
        try {
            await onConfirm()
            onClose()
        } catch (err) {
            const message =
                err instanceof Error && err.message
                    ? err.message
                    : t('dialog.error.default')
            setError(message)
        } finally {
            confirming.current = false
        }
    }

    return (
        <Dialog open={isOpen} onOpenChange={(open) => !open && close()}>
            <DialogContent className="z-[80] max-w-sm" overlayClassName="z-[70]" closeDisabled={isPending}>
                <DialogHeader className={centerTitle ? 'pr-0' : undefined}>
                    <DialogTitle
                        className={centerTitle
                            ? 'min-h-6 px-10 text-center leading-6'
                            : 'break-words text-left'}
                    >
                        {title}
                    </DialogTitle>
                    <DialogDescription className="mt-2 whitespace-pre-line text-left">
                        {description}
                    </DialogDescription>
                </DialogHeader>

                {error ? (
                    <div role="alert" className="mt-3 rounded-md bg-[var(--app-subtle-bg)] p-3 text-sm text-[var(--ui-danger)]">
                        {error}
                    </div>
                ) : null}

                <div className="mt-4 flex gap-2 justify-end">
                    <Button
                        type="button"
                        variant="secondary"
                        onClick={close}
                        disabled={isPending}
                    >
                        {t('button.cancel')}
                    </Button>
                    <Button
                        type="button"
                        variant={destructive ? 'destructive' : 'secondary'}
                        onClick={handleConfirm}
                        disabled={isPending}
                    >
                        {isPending ? confirmingLabel : confirmLabel}
                    </Button>
                </div>
            </DialogContent>
        </Dialog>
    )
}
