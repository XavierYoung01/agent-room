import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import * as Dialog from '@radix-ui/react-dialog'
import * as Popover from '@radix-ui/react-popover'
import { ChoiceSelect } from './choice-select'

afterEach(cleanup)

const options = Array.from({ length: 40 }, (_, index) => ({ value: `model-${index}`, label: `Model ${index}` }))

function InsideDialog({ onChange = () => {} }: { onChange?: (value: string) => void }) {
    return <Dialog.Root open><Dialog.Portal>
        <Dialog.Overlay />
        <Dialog.Content aria-describedby={undefined}>
            <Dialog.Title>Agent settings</Dialog.Title>
            <ChoiceSelect label="Agent model" value="model-0" options={options} onChange={onChange} />
        </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
}

/** jsdom has no layout, so give the list the box the stylesheet (max-h + overflow-y-auto) gives it in a browser. */
function giveScrollableBox(list: HTMLElement) {
    list.style.overflowY = 'auto'
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 288 })
}

it('lets the mouse wheel scroll a long list opened inside a modal Dialog', async () => {
    render(<InsideDialog />)
    fireEvent.click(screen.getByRole('combobox', { name: 'Agent model' }))
    const list = await screen.findByRole('listbox', { name: 'Agent model' })
    giveScrollableBox(list)
    // fireEvent returns false when something cancelled the event. The Dialog's scroll lock cancels every wheel
    // event outside its own content unless the portaled list brings its own lock, which freezes the list.
    expect(fireEvent.wheel(screen.getByRole('option', { name: 'Model 3' }), { deltaY: 120 })).toBe(true)
    expect(fireEvent.wheel(list, { deltaY: 120 })).toBe(true)
})

it('still selects and closes by pointer inside a Dialog', async () => {
    const onChange = vi.fn()
    render(<InsideDialog onChange={onChange} />)
    fireEvent.click(screen.getByRole('combobox', { name: 'Agent model' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Model 7' }))
    expect(onChange).toHaveBeenCalledWith('model-7')
    expect(screen.queryByRole('listbox')).toBeNull()
})

it('stays non-modal inside a Popover, whose own dialog content holds no scroll lock (Room composer settings)', async () => {
    render(<Popover.Root open><Popover.Anchor /><Popover.Portal><Popover.Content>
        <ChoiceSelect label="Agent model" value="model-0" options={options} onChange={() => {}} />
    </Popover.Content></Popover.Portal></Popover.Root>)
    const trigger = screen.getByRole('combobox', { name: 'Agent model' })
    fireEvent.click(trigger)
    await screen.findByRole('listbox', { name: 'Agent model' })
    expect(screen.getByRole('combobox', { name: 'Agent model' })).toBe(trigger)
})

it('stays non-modal on an ordinary page so the rest of the page keeps its semantics', async () => {
    render(<ChoiceSelect label="Agent model" value="model-0" options={options} onChange={() => {}} />)
    const trigger = screen.getByRole('combobox', { name: 'Agent model' })
    fireEvent.click(trigger)
    await screen.findByRole('listbox', { name: 'Agent model' })
    // A modal popover would hide the trigger from the accessibility tree while it is open.
    expect(screen.getByRole('combobox', { name: 'Agent model' })).toBe(trigger)
})
