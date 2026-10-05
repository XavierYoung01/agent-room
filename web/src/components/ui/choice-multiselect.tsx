import { useId, useRef, useState, type KeyboardEvent } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { CheckIcon, ChevronDownIcon } from '@/components/icons'
import type { ChoiceOption } from './choice-select'

export function ChoiceMultiSelect({label,values,options,onChange,disabled=false,placeholder='Everyone',className=''}:{label:string;values:string[];options:ChoiceOption[];onChange:(values:string[])=>void;disabled?:boolean;placeholder?:string;className?:string}) {
    const [open,setOpen]=useState(false),id=useId()
    const trigger=useRef<HTMLButtonElement>(null),list=useRef<HTMLDivElement>(null)
    const names=values.map(value=>options.find(option=>option.value===value)?.label??value)
    const summary=names.length>2?`${names.length} speakers`:names.join(', ')||placeholder
    const move=(event:KeyboardEvent<HTMLDivElement>)=>{
        const buttons=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')]
        const current=buttons.indexOf(document.activeElement as HTMLButtonElement)
        const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:event.key==='ArrowDown'?(current+1)%buttons.length:event.key==='ArrowUp'?(current-1+buttons.length)%buttons.length:undefined
        if(next!==undefined&&buttons.length){event.preventDefault();buttons[next]?.focus()}
    }
    return <Popover.Root open={open} onOpenChange={setOpen}><Popover.Trigger asChild>
        <button ref={trigger} type="button" role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={id} disabled={disabled||!options.length} className={`ui-field flex items-center gap-2 text-left ${className}`}
            onKeyDown={event=>{if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();setOpen(true)}}}>
            <span className="min-w-0 flex-1 truncate" title={names.join(', ')}>{summary}</span><ChevronDownIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--app-hint)]"/>
        </button></Popover.Trigger><Popover.Portal><Popover.Content align="start" sideOffset={4} className="ui-choice-menu z-[80]" onKeyDown={move}
            onOpenAutoFocus={event=>{event.preventDefault();(list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')??list.current?.querySelector<HTMLButtonElement>('[role="option"]'))?.focus()}}
            onCloseAutoFocus={event=>{event.preventDefault();trigger.current?.focus()}}>
            <div className="flex items-center justify-between border-b border-[var(--app-border)] px-2 pb-1 text-xs text-[var(--app-hint)]"><span>{values.length?`${values.length} selected`:'Everyone'}</span><button type="button" disabled={!values.length} className="ui-button ui-button-ghost" onClick={()=>onChange([])}>Clear</button></div>
            <div ref={list} id={id} role="listbox" aria-label={label} aria-multiselectable="true" className="app-scroll-y max-h-[min(50vh,18rem)] overflow-y-auto">
                {options.map(option=>{const selected=values.includes(option.value);return <button type="button" role="option" aria-selected={selected} tabIndex={-1} key={option.value} disabled={option.disabled||(!selected&&values.length>=50)}
                    className={`ui-menu-item gap-2 ${selected?'bg-[var(--app-subtle-bg)]':''}`} onClick={()=>onChange(selected?values.filter(value=>value!==option.value):[...values,option.value].sort())}>
                    <span aria-hidden="true" className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${selected?'border-[var(--app-link)] bg-[var(--app-link)] text-white':'border-[var(--app-border)]'}`}>{selected?<CheckIcon className="h-3 w-3"/>:null}</span><span className="min-w-0 flex-1 break-words">{option.label}</span>
                </button>})}
            </div>
        </Popover.Content></Popover.Portal></Popover.Root>
}
