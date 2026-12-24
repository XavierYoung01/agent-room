import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ModelApiWriteSchema, type ModelApiPublic } from '@hapi/protocol/piConnection'
import { useAppContext } from '@/lib/app-context'
import { useRoomText } from '@/lib/room-ui'
import { SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'

type Draft = { id: string | null; name: string; baseUrl: string; apiKey: string; keySaved: boolean }
export default function SettingsModelApisPage() {
    const { api } = useAppContext(), rt = useRoomText(), cache = useQueryClient()
    const [draft, setDraft] = useState<Draft | null>(null), [removeKey, setRemoveKey] = useState(false)
    const [deleting, setDeleting] = useState<ModelApiPublic | null>(null)
    const query = useQuery({ queryKey: ['model-apis'], queryFn: () => api.getModelApis(), staleTime: 0, retry: false })
    const close = () => { setDraft(null); setRemoveKey(false); save.reset() }
    const save = useMutation({ mutationFn: async () => {
        if (!draft) return
        const input = ModelApiWriteSchema.parse({ name: draft.name, baseUrl: draft.baseUrl,
            ...(removeKey ? { apiKey: '' } : draft.apiKey ? { apiKey: draft.apiKey } : {}) })
        await api.saveModelApi(draft.id, input)
    }, onSuccess: async () => { close(); await cache.invalidateQueries({ queryKey: ['model-apis'] }) } })
    const remove = useMutation({ mutationFn: async () => {
        if (deleting) await api.deleteModelApi(deleting.id)
        await cache.invalidateQueries({ queryKey: ['model-apis'] })
    } })
    const edit = (entry?: ModelApiPublic) => {
        setRemoveKey(false); save.reset()
        setDraft({ id: entry?.id ?? null, name: entry?.name ?? '', baseUrl: entry?.baseUrl ?? '', apiKey: '', keySaved: entry?.keySaved ?? false })
    }
    const valid = draft && ModelApiWriteSchema.safeParse({ name: draft.name, baseUrl: draft.baseUrl, apiKey: draft.apiKey }).success
    return <SettingsPageContent>
        <div className="flex items-center justify-between gap-3"><h2 className="ui-dialog-title">{rt('Model APIs')}</h2>
            <button type="button" className="ui-button ui-button-ghost" onClick={() => edit()}>+ {rt('Add')}</button></div>
        <SettingsSection>
            {query.isPending || query.isError || !query.data?.apis.length ? <p role="status" className="px-3 py-4 text-sm text-[var(--app-hint)]">{rt(query.isPending ? 'Loading…' : query.isError ? 'Could not load model APIs.' : 'No saved APIs')}</p> : null}
            {query.data?.apis.map(entry => <div key={entry.id} className="flex items-center gap-3 px-3 py-3">
                <button className="min-w-0 flex-1 text-left" onClick={() => edit(entry)}>
                    <span className="block truncate text-sm font-medium">{entry.name}</span>
                    <span className="block truncate text-xs text-[var(--app-hint)]" title={entry.baseUrl}>{entry.baseUrl}</span>
                    <span className="block text-xs text-[var(--app-hint)]">{rt(entry.keySaved ? 'Token saved' : 'No key saved')}</span>
                </button>
                <button type="button" className="ui-icon-button shrink-0 text-[var(--ui-danger)]" aria-label={`${rt('Delete')} ${entry.name}`} onClick={() => setDeleting(entry)}>
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" className="h-4 w-4"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
                </button>
            </div>)}
        </SettingsSection>
        <Dialog open={Boolean(draft)} onOpenChange={open => { if (!open && !save.isPending) close() }}>
            <DialogContent className="z-[80] max-w-md" overlayClassName="z-[70]" closeDisabled={save.isPending} aria-describedby={undefined}>
                <DialogHeader><DialogTitle>{rt(draft?.id ? 'Edit API' : 'Add API')}</DialogTitle></DialogHeader>
                {draft ? <form className="mt-4 space-y-3" onSubmit={event => { event.preventDefault(); if (!save.isPending && valid) save.mutate() }}>
                    <fieldset className="min-w-0 space-y-3" disabled={save.isPending}>
                        <label className="block space-y-1 text-xs"><span>{rt('Name')}</span><input className="ui-field w-full" autoFocus maxLength={80} required value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })}/></label>
                        <label className="block space-y-1 text-xs"><span>Base URL</span><input className="ui-field w-full" type="url" required autoCapitalize="none" spellCheck={false} value={draft.baseUrl} onChange={event => setDraft({ ...draft, baseUrl: event.target.value })} placeholder="https://…/v1"/></label>
                        <label className="block space-y-1 text-xs"><span>API Token</span><input className="ui-field w-full" type="password" autoComplete="new-password" spellCheck={false} value={draft.apiKey} onChange={event => { setRemoveKey(false); setDraft({ ...draft, apiKey: event.target.value }) }} placeholder={rt(draft.keySaved && !removeKey ? 'Saved · leave blank to keep' : 'Optional')}/></label>
                        <div className="flex items-center justify-between gap-3 text-xs text-[var(--app-hint)]">
                            <span>{rt(draft.keySaved && !removeKey ? 'Token saved' : 'No key saved')}</span>
                            {draft.keySaved ? <button type="button" className="ui-button ui-button-ghost" onClick={() => { setRemoveKey(value => !value); setDraft({ ...draft, apiKey: '' }) }}>{rt(removeKey ? 'Keep Token' : 'Remove Token')}</button> : null}
                        </div>
                    </fieldset>
                    {save.error ? <p role="alert" className="text-sm text-[var(--ui-warning)]">{rt('Could not save the API.')}</p> : null}
                    <div className="flex justify-end gap-2 pt-2"><button type="button" className="ui-button" disabled={save.isPending} onClick={close}>{rt('Cancel')}</button><button className="ui-button ui-button-primary" disabled={save.isPending || !valid}>{rt(save.isPending ? 'Saving…' : 'Save')}</button></div>
                </form> : null}
            </DialogContent>
        </Dialog>
        <ConfirmDialog isOpen={Boolean(deleting)} onClose={() => setDeleting(null)} title={rt('Delete API')} description={`${deleting?.name ?? ''}\n${rt('Existing Agents keep their connection.')}`} confirmLabel={rt('Delete')} confirmingLabel={rt('Deleting…')} onConfirm={() => remove.mutateAsync()} isPending={remove.isPending} destructive/>
    </SettingsPageContent>
}
