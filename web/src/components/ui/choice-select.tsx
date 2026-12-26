import { useId, useRef, useState, type KeyboardEvent } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { CheckIcon, ChevronDownIcon } from '@/components/icons'

export type ChoiceOption = { value:string; label:string; disabled?:boolean; description?:string }
/** A portaled list opened inside a modal Dialog needs its own scroll lock: the Dialog's lock cancels every wheel and touch move
 *  outside its content, so the list could not be scrolled (same rule as ChoiceMultiSelect). A Radix Popover's own
 *  role="dialog" content takes no scroll lock, so a list inside only a Popover stays non-modal. */
function insideModalDialog(element:Element|null):boolean {
    for(let dialog=element?.closest('[role="dialog"]')??null;dialog;dialog=dialog.parentElement?.closest('[role="dialog"]')??null)
        if(!dialog.parentElement?.hasAttribute('data-radix-popper-content-wrapper'))return true
    return false
}
export function ChoiceSelect({label,value,options,onChange,disabled=false,placeholder='Choose',className=''}:{label:string;value:string;options:ChoiceOption[];onChange:(value:string)=>void;disabled?:boolean;placeholder?:string;className?:string}) {
    const [open,setOpen]=useState(false),id=useId()
    const trigger=useRef<HTMLButtonElement>(null),list=useRef<HTMLDivElement>(null)
    const typed=useRef({text:'',at:0})
    const selected=options.find(option=>option.value===value)
    const move=(event:KeyboardEvent<HTMLDivElement>)=>{
        const buttons=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')]
        if(!buttons.length)return
        const current=buttons.indexOf(document.activeElement as HTMLButtonElement)
        let next:number|undefined
        if(event.key==='Home')next=0
        else if(event.key==='End')next=buttons.length-1
        else if(event.key==='ArrowDown')next=(current+1)%buttons.length
        else if(event.key==='ArrowUp')next=(current-1+buttons.length)%buttons.length
        else if(event.key.length===1&&!event.ctrlKey&&!event.metaKey&&event.key!==' '){
            const now=Date.now();typed.current={text:(now-typed.current.at<700?typed.current.text:'')+event.key.toLocaleLowerCase(),at:now}
            next=buttons.findIndex(button=>button.textContent?.trim().toLocaleLowerCase().startsWith(typed.current.text))
        }
        if(next!==undefined&&next>=0){event.preventDefault();buttons[next]?.focus()}
    }
    return <Popover.Root modal={insideModalDialog(trigger.current)} open={open} onOpenChange={setOpen}><Popover.Trigger asChild>
        <button ref={trigger} type="button" role="combobox" aria-label={label} aria-haspopup="listbox" aria-controls={id} aria-expanded={open} disabled={disabled||!options.length} className={`ui-field flex items-center gap-2 text-left ${className}`}
            onKeyDown={event=>{if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();setOpen(true)}}}>
            <span className="min-w-0 flex-1 truncate" title={selected?.label}>{selected?.label??placeholder}</span><ChevronDownIcon aria-hidden="true" className={`h-4 w-4 shrink-0 text-[var(--app-hint)] ${open?'rotate-180':''}`}/>
        </button></Popover.Trigger><Popover.Portal><Popover.Content align="start" sideOffset={4} className="ui-choice-menu z-[80]" onKeyDown={move}
            onOpenAutoFocus={event=>{event.preventDefault();typed.current={text:'',at:0};(list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]:not(:disabled)')??list.current?.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled)'))?.focus()}}
            onCloseAutoFocus={event=>{event.preventDefault();trigger.current?.focus()}}>
            <div ref={list} id={id} role="listbox" aria-label={label} className="app-scroll-y max-h-[min(50vh,18rem)] overflow-y-auto">
                {options.map(option=><button type="button" role="option" aria-selected={option.value===value} key={option.value} disabled={option.disabled} tabIndex={-1}
                    className={`ui-menu-item gap-2 ${option.value===value?'bg-[var(--app-subtle-bg)]':''}`} onClick={()=>{onChange(option.value);setOpen(false)}}>
                    <span className="min-w-0 flex-1 break-words">{option.label}</span>{option.value===value?<CheckIcon aria-hidden="true" className="h-4 w-4 shrink-0"/>:null}
                </button>)}
            </div>
        </Popover.Content></Popover.Portal></Popover.Root>
}
