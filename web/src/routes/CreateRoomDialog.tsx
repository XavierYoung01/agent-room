import {useRef,useState,type FormEvent} from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query'
import {useAppContext} from '@/lib/app-context'
import {useRoomText} from '@/lib/room-ui'
import {queryKeys} from '@/lib/query-keys'
import {CloseIcon} from '@/components/icons'
import {ChoiceSelect} from '@/components/ui/choice-select'
import {RoomDirectoryPicker} from './RoomDirectoryPicker'
import {RoomConversationPicker,emptyConversationChoice} from './RoomConversationPicker'
const uuid=()=>crypto.randomUUID()

export function CreateRoomDialog(props: { onCreated: (roomId: string) => void; onClose: () => void }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const [name, setName] = useState(()=>rt('New Room'))
    const [directory, setDirectory] = useState('')
    const [managerProvider,setManagerProvider] = useState<'codex'|'claude'|'agy'>('codex')
    const [choice,setChoice]=useState(emptyConversationChoice)
    const command=useRef(uuid())
    const machines=useQuery({queryKey:['room-native-create-machines'],queryFn:()=>api.getMachines()})
    const selectedMachine=machines.data?.machines.find(machine=>machine.id===machines.data?.localRoomRunnerId)
    const mutation = useMutation({
        mutationFn: () => api.createRoom({ commandId: command.current, name, directory, arrangement: '',
            managerProvider,...(choice.source==='resume'&&choice.selected?{managerResume:{nativeSessionId:choice.selected.nativeSessionId,providerStoreFingerprint:choice.selected.providerStoreFingerprint},confirmPreviousProcessEnded:true as const}:{}) }),
        onSuccess: async ({ snapshot }) => {
            await Promise.all([queryClient.invalidateQueries({ queryKey: queryKeys.rooms }),
                queryClient.invalidateQueries({ queryKey: queryKeys.room(snapshot.room.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(snapshot.room.id) })])
            props.onCreated(snapshot.room.id)
        }
    })
    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (mutation.isPending||!name.trim()||!directory||!selectedMachine||choice.source==='resume'&&(!choice.selected||!choice.confirmed||choice.selected.unavailable)) return
        mutation.mutate()
    }
    return <Dialog.Root open onOpenChange={open=>{if(!open&&!mutation.isPending)props.onClose()}}><Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Content aria-describedby={undefined}
            onEscapeKeyDown={event=>{if(mutation.isPending)event.preventDefault()}}
            onInteractOutside={event=>{if(mutation.isPending)event.preventDefault()}}
            className="ui-dialog ui-centered-dialog fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden">
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--app-border)] px-5 py-3">
                <Dialog.Title className="ui-dialog-title">{rt("New Room")}</Dialog.Title>
                <Dialog.Close asChild><button type="button" disabled={mutation.isPending} aria-label={rt("Close new Room")} className="ui-icon-button">
                    <CloseIcon className="h-4 w-4"/>
                </button></Dialog.Close>
            </header>
            <form onSubmit={submit} className="ui-form flex min-h-0 flex-1 flex-col">
                <div className="app-scroll-y min-h-0 overflow-y-auto p-5"><fieldset disabled={mutation.isPending} className="min-w-0 space-y-4">
                    <label className="block text-sm font-medium">{rt("Room name")}<input autoFocus value={name} onChange={e => {setName(e.target.value);command.current=uuid()}} disabled={mutation.isPending} className="ui-field" /></label>
                    <div><p className="mb-2 text-sm font-medium">{rt("Manager root")}</p>{selectedMachine?<RoomDirectoryPicker api={api} machineId={selectedMachine.id} home={selectedMachine.metadata?.homeDir} value={directory} onChange={path=>{setDirectory(path);setChoice(emptyConversationChoice(choice.source));command.current=uuid()}}/>:null}</div>
                    <label className="block text-sm">{rt("Manager provider")}<ChoiceSelect label={rt("Manager provider")} value={managerProvider} onChange={value=>{setManagerProvider(value as 'codex'|'claude'|'agy');setChoice(emptyConversationChoice(choice.source));command.current=uuid()}} options={[{value:'codex',label:'Codex'},{value:'claude',label:'Claude'},{value:'agy',label:'Antigravity'}]}/></label>
                    <RoomConversationPicker key={`${managerProvider}:${directory}:${selectedMachine?.id}`} api={api} machineId={selectedMachine?.id??''} provider={managerProvider} workspace={directory}
                        choice={choice} onChange={value=>{setChoice(value);command.current=uuid()}}/>
                    {!selectedMachine?<p role="status" className="text-sm text-[var(--app-hint)]">{machines.isPending?rt("Connecting to this computer…"):rt("The local Agent service is unavailable or ambiguous.")}</p>:null}
                    {mutation.error ? <p role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-sm text-red-600">{mutation.error.message}</p> : null}
                </fieldset></div>
                <footer className="flex shrink-0 justify-end gap-2 border-t border-[var(--app-border)] px-5 py-3">
                    <Dialog.Close asChild><button type="button" disabled={mutation.isPending} className="ui-button ui-button-ghost">{rt("Cancel")}</button></Dialog.Close>
                    <button disabled={mutation.isPending || !name.trim()||!directory||!selectedMachine||choice.source==='resume'&&(!choice.selected||!choice.confirmed||choice.selected.unavailable)} className="ui-button ui-button-primary">{mutation.isPending ? rt("Starting Manager…") : rt("Create Room and Manager")}</button>
                </footer>
            </form>
        </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
}
