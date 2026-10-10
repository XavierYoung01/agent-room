import {useRef,useState,type FormEvent} from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {useAppContext} from '@/lib/app-context'
import {useRoomText} from '@/lib/room-ui'
import {queryKeys} from '@/lib/query-keys'
import {ChoiceSelect} from '@/components/ui/choice-select'
import {RoomDirectoryPicker} from './RoomDirectoryPicker'
const uuid=()=>crypto.randomUUID()

export function CreateRoomDialog(props: { onCreated: (roomId: string) => void; onClose: () => void }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const [name, setName] = useState('New room')
    const [directory, setDirectory] = useState('')
    const [managerProvider,setManagerProvider] = useState<'codex'|'claude'>('codex')
    const command=useRef(uuid())
    const machines=useQuery({queryKey:['room-native-create-machines'],queryFn:()=>api.getMachines()})
    const selectedMachine=machines.data?.machines.find(machine=>machine.id===machines.data?.localRoomRunnerId)
    const mutation = useMutation({
        mutationFn: () => api.createRoom({ commandId: command.current, name, directory, arrangement: '',
            managerProvider }),
        onSuccess: async ({ snapshot }) => {
            await Promise.all([queryClient.invalidateQueries({ queryKey: queryKeys.rooms }),
                queryClient.invalidateQueries({ queryKey: queryKeys.room(snapshot.room.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(snapshot.room.id) })])
            props.onCreated(snapshot.room.id)
        }
    })
    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (mutation.isPending||!name.trim()||!directory||!selectedMachine) return
        mutation.mutate()
    }
    return <Dialog.Root open onOpenChange={open=>{if(!open&&!mutation.isPending)props.onClose()}}><Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Content aria-describedby={undefined}
            onEscapeKeyDown={event=>{if(mutation.isPending)event.preventDefault()}}
            onInteractOutside={event=>{if(mutation.isPending)event.preventDefault()}}
            className="ui-dialog fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden">
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--app-border)] px-5 py-3">
                <Dialog.Title className="ui-dialog-title">{rt("New Room")}</Dialog.Title>
                <Dialog.Close asChild><button type="button" disabled={mutation.isPending} aria-label={rt("Close new Room")} className="ui-icon-button">
                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4"><path d="m6 6 12 12M18 6 6 18" strokeLinecap="round" /></svg>
                </button></Dialog.Close>
            </header>
            <form onSubmit={submit} className="ui-form flex min-h-0 flex-col">
                <fieldset disabled={mutation.isPending} className="app-scroll-y min-h-0 min-w-0 space-y-4 overflow-y-auto p-5">
                    <label className="block text-sm font-medium">{rt("Room name")}<input autoFocus value={name} onChange={e => {setName(e.target.value);command.current=uuid()}} disabled={mutation.isPending} className="ui-field" /></label>
                    <div><p className="mb-2 text-sm font-medium">{rt("Manager root")}</p>{selectedMachine?<RoomDirectoryPicker api={api} machineId={selectedMachine.id} home={selectedMachine.metadata?.homeDir} value={directory} onChange={path=>{setDirectory(path);command.current=uuid()}}/>:null}</div>
                    <label className="block text-sm">{rt("Manager provider")}<ChoiceSelect label={rt("Manager provider")} value={managerProvider} onChange={value=>{setManagerProvider(value as 'codex'|'claude');command.current=uuid()}} options={[{value:'codex',label:'Codex'},{value:'claude',label:'Claude'}]}/></label>
                    {!selectedMachine?<p role="status" className="text-sm text-[var(--app-hint)]">{machines.isPending?rt("Connecting to this computer…"):rt("The local Agent service is unavailable or ambiguous.")}</p>:null}
                    {mutation.error ? <p role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-sm text-red-600">{mutation.error.message}</p> : null}
                </fieldset>
                <footer className="flex shrink-0 justify-end gap-2 border-t border-[var(--app-border)] px-5 py-3">
                    <Dialog.Close asChild><button type="button" disabled={mutation.isPending} className="ui-button ui-button-ghost">{rt("Cancel")}</button></Dialog.Close>
                    <button disabled={mutation.isPending || !name.trim()||!directory||!selectedMachine} className="ui-button ui-button-primary">{mutation.isPending ? rt("Starting Manager…") : rt("Create Room and Manager")}</button>
                </footer>
            </form>
        </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
}
