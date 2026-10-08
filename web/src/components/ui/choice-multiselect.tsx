import { useId, useRef, useState, type KeyboardEvent } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { CheckIcon, ChevronDownIcon } from '@/components/icons'
import type { ChoiceOption } from './choice-select'

export function ChoiceMultiSelect({label,values,options,onChange,disabled=false,placeholder='Everyone',className='',searchable=false,searchPlaceholder='Search',emptyText='No matches',selectionLabel,clearLabel='Clear'}:{label:string;values:string[];options:ChoiceOption[];onChange:(values:string[])=>void;disabled?:boolean;placeholder?:string;className?:string;searchable?:boolean;searchPlaceholder?:string;emptyText?:string;selectionLabel?:(count:number)=>string;clearLabel?:string}) {
    const [open,setOpen]=useState(false),[search,setSearch]=useState(''),id=useId()
    const trigger=useRef<HTMLButtonElement>(null),list=useRef<HTMLDivElement>(null)
    const names=values.map(value=>options.find(option=>option.value===value)?.label??value)
    const summary=names.length>2?(selectionLabel?.(names.length)??`${names.length} speakers`):names.join(', ')||placeholder
    const move=(event:KeyboardEvent<HTMLDivElement>)=>{
        if(event.target instanceof HTMLInputElement)return
        const buttons=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')]
        const current=buttons.indexOf(document.activeElement as HTMLButtonElement)
        const next=event.key==='Home'?0:event.key==='End'?buttons.length-1:event.key==='ArrowDown'?(current+1)%buttons.length:event.key==='ArrowUp'?(current-1+buttons.length)%buttons.length:undefined
        if(next!==undefined&&buttons.length){event.preventDefault();buttons[next]?.focus()}
    }
    // A portaled list needs its own scroll lock when opened inside a modal Dialog.
    // Otherwise the parent Dialog treats wheel events on the list as background scrolling.
    return <Popover.Root modal={Boolean(trigger.current?.closest('[role="dialog"]'))} open={open} onOpenChange={value=>{setOpen(value);if(value)setSearch('')}}><Popover.Trigger asChild>
        <button ref={trigger} type="button" role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={id} disabled={disabled||!options.length} className={`ui-field flex items-center gap-2 text-left ${className}`}
            onKeyDown={event=>{if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();setOpen(true)}}}>
            <span className="min-w-0 flex-1 truncate" title={names.join(', ')}>{summary}</span><ChevronDownIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--app-hint)]"/>
        </button></Popover.Trigger><Popover.Portal><Popover.Content align="start" sideOffset={4} className={`ui-choice-menu z-[80] ${searchable?'w-[min(88vw,24rem)]':''}`} onKeyDown={move}
            onOpenAutoFocus={event=>{event.preventDefault();(list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')??list.current?.querySelector<HTMLButtonElement>('[role="option"]'))?.focus()}}
            onCloseAutoFocus={event=>{event.preventDefault();trigger.current?.focus()}}>
            <div className="flex items-center justify-between border-b border-[var(--app-border)] px-2 pb-1 text-xs text-[var(--app-hint)]"><span>{selectionLabel?selectionLabel(values.length):values.length?`${values.length} selected`:'Everyone'}</span><button type="button" disabled={disabled||!values.length} className="ui-button ui-button-ghost" onClick={()=>onChange([])}>{clearLabel}</button></div>
            {searchable?<input aria-label={searchPlaceholder} placeholder={searchPlaceholder} disabled={disabled} value={search} onChange={event=>setSearch(event.target.value)} className="ui-field my-2"/>:null}
            <div ref={list} id={id} role="listbox" aria-label={label} aria-multiselectable="true" className="app-scroll-y max-h-[min(50vh,18rem)] overflow-y-auto">
                {options.filter(option=>!search||`${option.label} ${option.description??''}`.toLocaleLowerCase().includes(search.toLocaleLowerCase())).map(option=>{const selected=values.includes(option.value);return <button type="button" role="option" aria-selected={selected} tabIndex={-1} key={option.value} disabled={disabled||option.disabled&&!selected||(!selected&&values.length>=50)}
                    className={`ui-menu-item gap-2 ${selected?'bg-[var(--app-subtle-bg)]':''}`} onClick={()=>onChange(selected?values.filter(value=>value!==option.value):[...values,option.value].sort())}>
                    <span aria-hidden="true" className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${selected?'border-[var(--app-link)] bg-[var(--app-link)] text-white':'border-[var(--app-border)]'}`}>{selected?<CheckIcon className="h-3 w-3"/>:null}</span><span className="min-w-0 flex-1 break-words"><span className="block">{option.label}</span>{option.description?<span className="mt-0.5 line-clamp-2 text-xs font-normal text-[var(--app-hint)]" title={option.description}>{option.description}</span>:null}</span>
                </button>})}
                {options.every(option=>search&&!`${option.label} ${option.description??''}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()))?<p className="px-2 py-3 text-sm text-[var(--app-hint)]">{emptyText}</p>:null}
            </div>
        </Popover.Content></Popover.Portal></Popover.Root>
}
